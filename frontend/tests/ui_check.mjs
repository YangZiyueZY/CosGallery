#!/usr/bin/env node
/**
 * UI 验收 v3（前端迁移到 Vue 3 后）：chromium headless + CDP，真实页面 + 真实 API。
 *
 * 覆盖（原 38 项里保留下来的部分，删掉 downloads / schedules 与 /api/config 相关断言）：
 *   1. 三个页面 x 1440x900 / 390x844 截图（含灯箱、抽屉、筛选行滚动）；
 *   2. console error / 未捕获异常 / 失败请求 / 外链资源；
 *   3. documentElement.scrollWidth <= innerWidth（无横向溢出）；
 *   4. 导航定身：window.scrollY 恒 0、masthead 位置不变、滚动只发生在 .scroll-area；
 *   5. 画廊图片可解码；数量「全部」请求不带 count，卡片数 = feed images 数；
 *   6. 灯箱：打开 / 原图 / → 切换 / Esc 关闭 + 滚动锁；
 *   7. 390 抽屉：开关 / 3 个导航项 / 跳转自动关闭；筛选行可横向滚动；
 *   8. 设置项持久化（localStorage）与图片来源 direct/proxy 生效；
 *   9. 收藏（IndexedDB）：收藏一张 → 收藏页出现 → 移除 → 空状态。
 *
 * 用法：
 *   node tests/ui_check.mjs --base http://127.0.0.1:4173
 *   node tests/ui_check.mjs --base http://127.0.0.1:4173 --api http://127.0.0.1:8974
 *   node tests/ui_check.mjs --base http://127.0.0.1:4173 --out tests/screenshots
 * 退出码 0 = 全部通过。
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const args = new Map();
for (let i = 2; i < process.argv.length; i += 2) {
  const key = process.argv[i].replace(/^--/, '');
  args.set(key, process.argv[i + 1]);
}
const BASE = (args.get('base') || 'http://127.0.0.1:4173').replace(/\/$/, '');
/** 直连 API（默认走整站同源代理；给了 --api 就绕过站点，从后端取对照数据） */
const API = (args.get('api') || BASE).replace(/\/$/, '');
const OUT = path.resolve(args.get('out') || path.join(process.cwd(), 'tests', 'screenshots'));
const PORT = Number(args.get('port') || 9334);
const CHROME = args.get('chrome') || '/usr/bin/chromium';
/** 单步 CDP 超时：大图解码会短时压住渲染主线程，给足时间但不让整轮静默卡死 */
const STEP_TIMEOUT = Number(args.get('step-timeout') || 120000);
/** 单步失败（超时）重试次数 */
const STEP_RETRIES = Number(args.get('step-retries') || 2);
const ROUTES = ['gallery', 'favorites', 'settings'];
const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 }
];
const BASE_HOST = new URL(BASE).host;
const IMAGE_HOST_SUFFIXES = ['miyoushe.com', 'mihoyo.com', 'hycdn.cn', 'kurobbs.com', 'hdslb.com'];
const STORAGE_KEY = 'cosgallery:settings';
/** 各数据源图片直链的特征主机片段：用来确认「点 tab 后真的切到了该源」（米游社与 Bilibili 首款分区同为原神，只比 eyebrow 会误判） */
const PROVIDER_IMAGE_HINTS = {
  miyoushe: 'miyoushe.com',
  skland: 'hycdn.cn',
  kuro: 'kurobbs.com',
  bilibili: 'hdslb.com'
};

fs.mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------------ */
/* 最小 CDP 客户端                                                      */
/* ------------------------------------------------------------------ */
class CDP {
  constructor(ws, stepTimeout = 120000) {
    this.ws = ws;
    this.stepTimeout = stepTimeout;
    this.id = 0;
    this.pending = new Map();
    this.events = new Map();
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(JSON.stringify(msg.error)));
        else entry.resolve(msg.result);
        return;
      }
      if (msg.method) {
        const handlers = this.events.get(msg.method) || [];
        for (const handler of handlers) handler(msg.params);
      }
    });
  }

  send(method, params = {}, timeoutMs = 0) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    const budget = timeoutMs > 0 ? timeoutMs : this.stepTimeout;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error('CDP timeout: ' + method));
        }
      }, budget);
    });
  }

  on(method, handler) {
    if (!this.events.has(method)) this.events.set(method, []);
    this.events.get(method).push(handler);
  }
}

async function fetchJson(url, init) {
  const response = await fetch(url, init);
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: response.status, body };
}

async function launchChrome(profileDir) {
  const profile = profileDir || fs.mkdtempSync('/tmp/ui-check-chrome-');
  const child = spawn(
    CHROME,
    [
      '--headless',
      '--remote-debugging-port=' + PORT,
      '--user-data-dir=' + profile,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--hide-scrollbars',
      '--force-device-scale-factor=1',
      '--window-size=1440,900',
      'about:blank'
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );
  child.stderr.on('data', () => {});
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    try {
      const version = await fetchJson('http://127.0.0.1:' + PORT + '/json/version');
      return { child, version: version.body };
    } catch {
      await sleep(200);
    }
  }
  throw new Error('chromium 未能在 20s 内启动调试端口');
}

async function openPage() {
  const target = await fetchJson('http://127.0.0.1:' + PORT + '/json/new?about:blank', {
    method: 'PUT'
  });
  const ws = new WebSocket(target.body.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  return new CDP(ws, STEP_TIMEOUT);
}

/** 统一开启 CDP 域与事件采集 */
async function preparePage(cdp) {
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  await cdp.send('Network.enable');
  await cdp.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }]
  });
  attachHandlers(cdp);
}

async function closeBrowser(cdp, child) {
  try {
    await cdp.send('Browser.close', {}, 15000);
  } catch {
    /* 浏览器已退出 */
  }
  child.kill('SIGKILL');
}

/** 换到 about:blank，尽快释放上一页已解码的 4K 原图（本机可用内存只有 ~1 GB） */
async function releasePage(cdp) {
  try {
    await cdp.send('Page.navigate', { url: 'about:blank' }, 15000);
    await sleep(300);
  } catch {
    /* 释放失败不影响断言 */
  }
}

/** 交互阶段把「每页张数」偏好设为固定值，避免几十张 4K 原图同屏解码 */
async function setPreferredPageSize(cdp, size) {
  const saved = await evaluate(
    cdp,
    function setSize(value) {
      let raw = {};
      try {
        raw = JSON.parse(localStorage.getItem('cosgallery:settings') || '{}') || {};
      } catch {
        raw = {};
      }
      raw.pageSize = value;
      localStorage.setItem('cosgallery:settings', JSON.stringify(raw));
      return raw;
    },
    size
  );
  console.log('[info] 交互阶段每页张数偏好设为 ' + size + '：' + JSON.stringify(saved));
}

/* ------------------------------------------------------------------ */
/* 事件采集                                                             */
/* ------------------------------------------------------------------ */
const bucket = { errors: [], warnings: [], failed: [], requests: [], feeds: [] };
/** 超时诊断记录（抓「页面是否还活着 / 内存多大」），写进 report.json */
const diagnostics = [];
/** 当前阶段名：出问题能直接看出挂在哪一段 */
const STARTED = Date.now();
let stage = 'init';
function memAvailableMB() {
  try {
    const match = /MemAvailable:\s+(\d+) kB/.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
    return match ? Math.round(Number(match[1]) / 1024) : null;
  } catch {
    return null;
  }
}
function setStage(name) {
  stage = name;
  const chrome = chromiumRss ? chromiumRss() : null;
  console.log(
    '[stage] ' + name +
      ' (+' + Math.round((Date.now() - STARTED) / 1000) + 's, available=' + memAvailableMB() +
      'MB, chromium=' + (chrome ? chrome.rssMB + 'MB/' + chrome.processes + 'proc' : 'n/a') + ')'
  );
}
/** 图片是否被 CDP 屏蔽：纯 DOM 断言阶段屏蔽，省内存也避免主线程被 4K 解码拖死 */
let imagesBlocked = false;

function resetBucket() {
  bucket.errors = [];
  bucket.warnings = [];
  bucket.failed = [];
  bucket.requests = [];
  bucket.feeds = [];
}

function describeArg(arg) {
  if (!arg) return '';
  if (arg.value !== undefined) return String(arg.value);
  if (arg.description) return arg.description;
  if (arg.preview && arg.preview.description) return arg.preview.description;
  return arg.type || '';
}

function hostOf(url) {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return '';
  }
}

function isAllowedHost(host) {
  if (!host) return true;
  if (host === BASE_HOST.toLowerCase()) return true;
  const name = host.split(':')[0];
  if (name === '127.0.0.1' || name === 'localhost') return true;
  return IMAGE_HOST_SUFFIXES.some((suffix) => name === suffix || name.endsWith('.' + suffix));
}

function isImageHost(host) {
  const name = host.split(':')[0];
  return IMAGE_HOST_SUFFIXES.some((suffix) => name === suffix || name.endsWith('.' + suffix));
}

function externalViolations() {
  const out = [];
  for (const request of bucket.requests) {
    const host = hostOf(request.url);
    if (!host || isAllowedHost(host)) continue;
    out.push((request.type || '?') + ' ' + request.url);
  }
  return out;
}

function attachHandlers(cdp) {
  cdp.on('Runtime.exceptionThrown', (params) => {
    const detail =
      (params.exception && (params.exception.description || params.exception.value)) ||
      params.text ||
      'unknown';
    bucket.errors.push('exception: ' + String(detail).split('\n')[0]);
  });
  cdp.on('Runtime.consoleAPICalled', (params) => {
    const text = (params.args || []).map(describeArg).join(' ');
    if (params.type === 'error') bucket.errors.push('console.error: ' + text);
    else if (params.type === 'warning') bucket.warnings.push('console.warn: ' + text);
  });
  cdp.on('Log.entryAdded', (params) => {
    const entry = params.entry || {};
    const line = (entry.source || 'log') + ': ' + String(entry.text || '');
    if (entry.level === 'error') bucket.errors.push('log: ' + line);
    else if (entry.level === 'warning') bucket.warnings.push('log: ' + line);
  });
  cdp.on('Network.loadingFailed', (params) => {
    if (params.canceled) return;
    const text = String(params.errorText || 'failed');
    if (text.indexOf('ERR_ABORTED') >= 0) return;
    if (imagesBlocked && text.indexOf('ERR_BLOCKED_BY_CLIENT') >= 0) return;
    bucket.failed.push(text + ' [' + (params.type || '?') + ']');
  });
  cdp.on('Network.requestWillBeSent', (params) => {
    const url = (params.request && params.request.url) || '';
    if (!url || url.indexOf('data:') === 0) return;
    if (url.indexOf('blob:') === 0) return;
    bucket.requests.push({ url, type: params.type || '' });
    if (url.indexOf('/api/feed') >= 0) bucket.feeds.push(url);
  });
}

/* ------------------------------------------------------------------ */
/* 页面内执行的函数（序列化后注入，不能引用 Node 变量）                  */
/* ------------------------------------------------------------------ */
function pageMetrics() {
  const de = document.documentElement;
  const area = document.querySelector('.scroll-area');
  const mast = document.querySelector('.masthead');
  const rect = (el) => {
    if (!el) return null;
    const box = el.getBoundingClientRect();
    return {
      x: Math.round(box.x),
      y: Math.round(box.y),
      w: Math.round(box.width),
      h: Math.round(box.height)
    };
  };
  const scrollBox = (el) => {
    if (!el) return null;
    return {
      scrollTop: el.scrollTop,
      scrollLeft: el.scrollLeft,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      overflowX: getComputedStyle(el).overflowX
    };
  };
  const imgs = Array.prototype.slice.call(document.images).map((img) => ({
    src: img.currentSrc || img.src || '',
    complete: img.complete,
    w: img.naturalWidth,
    h: img.naturalHeight,
    cls: img.className || ''
  }));
  const activeCounts = Array.prototype.slice
    .call(document.querySelectorAll('.counts__btn.is-active'))
    .map((el) => (el.textContent || '').trim());
  const drawer = document.querySelector('#drawer');
  const lightbox = document.querySelector('#lightbox');
  const lbImg = document.querySelector('#lbImg');
  const text = (sel) => {
    const el = document.querySelector(sel);
    return el ? (el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 200) : '';
  };
  return {
    hash: location.hash,
    title: document.title,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    scrollWidth: de.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
    scrollY: window.scrollY,
    docScrollTop: de.scrollTop,
    bodyScrollTop: document.body.scrollTop,
    htmlOverflow: getComputedStyle(de).overflow,
    bodyOverflow: getComputedStyle(document.body).overflow,
    masthead: rect(mast),
    scrollArea: scrollBox(area),
    page: rect(document.querySelector('#page')),
    pageText: text('#page'),
    h1: text('#page h1'),
    eyebrow: text('.page-head__eyebrow'),
    cards: document.querySelectorAll('.photo-card').length,
    postCards: document.querySelectorAll('.post-card').length,
    images: imgs,
    imagesLoaded: imgs.filter((i) => i.complete && i.w > 0).length,
    imagesFailed: imgs
      .filter((i) => i.complete && i.w === 0 && i.src)
      .map((i) => i.src)
      .slice(0, 5),
    emptyStates: document.querySelectorAll('.state').length,
    emptyText: text('.state__title'),
    forms: document.querySelectorAll('form').length,
    inputs: document.querySelectorAll('input, select, textarea').length,
    selects: document.querySelectorAll('select').length,
    radios: document.querySelectorAll('input[type=radio]').length,
    buttons: document.querySelectorAll('button').length,
    stats: Array.prototype.slice
      .call(document.querySelectorAll('.stat__num'))
      .map((el) => (el.textContent || '').trim()),
    countsActive: activeCounts,
    gameRow: scrollBox(document.querySelector('#gameTabs')),
    kindRow: scrollBox(document.querySelector('#kindTabs')),
    providerRow: scrollBox(document.querySelector('#providerTabs')),
    boot: !!document.querySelector('.boot'),
    skeletons: document.querySelectorAll('.sk-card').length,
    loadingText: /载入/.test((document.querySelector('#page') || document.body).innerText || ''),
    settings: (function () {
      try {
        return JSON.parse(localStorage.getItem('cosgallery:settings') || 'null');
      } catch {
        return null;
      }
    })(),
    activeGameTab: (function () {
      const el = document.querySelector('#gameTabs .tab.is-active');
      return el ? (el.textContent || '').trim() : '';
    })(),
    activeSourceTab: (function () {
      const el = document.querySelector('#kindTabs .tab.is-active');
      return el ? (el.textContent || '').trim() : '';
    })(),
    drawer: drawer
      ? {
          open: drawer.classList.contains('is-open'),
          aria: drawer.getAttribute('aria-hidden'),
          rect: rect(drawer),
          items: drawer.querySelectorAll('.dnav').length
        }
      : null,
    lightbox: lightbox
      ? {
          open: lightbox.classList.contains('is-open'),
          aria: lightbox.getAttribute('aria-hidden'),
          img: lbImg
            ? { src: lbImg.currentSrc || lbImg.src || '', w: lbImg.naturalWidth }
            : null,
          title: text('#lbTitle'),
          counter: text('#lbCounter'),
          openHref: (document.querySelector('#lbOpen') || {}).href || ''
        }
      : null,
    scrollLocked: !!document.querySelector('.scroll-area.is-locked')
  };
}

function navHoldProbe() {
  const area = document.querySelector('.scroll-area');
  const mast = document.querySelector('.masthead');
  if (!area || !mast) return { ok: false, reason: 'missing .scroll-area / .masthead' };
  const before = {
    y: window.scrollY,
    mastTop: Math.round(mast.getBoundingClientRect().top),
    scrollTop: area.scrollTop
  };
  const maxScroll = area.scrollHeight - area.clientHeight;
  const delta = Math.min(600, Math.max(0, maxScroll));
  area.scrollTop = before.scrollTop + delta;
  const after = {
    y: window.scrollY,
    mastTop: Math.round(mast.getBoundingClientRect().top),
    scrollTop: area.scrollTop,
    docTop: document.documentElement.scrollTop,
    bodyTop: document.body.scrollTop
  };
  area.scrollTop = 0;
  return { canScroll: maxScroll > 10, maxScroll, delta, before, after };
}

/* ------------------------------------------------------------------ */
/* 页面工具                                                             */
/* ------------------------------------------------------------------ */
let evalSeq = 0;

function withTimeout(promise, ms, label) {
  let timer = 0;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout ' + label)), ms);
  });
  promise.catch(() => {});
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** chromium 进程树常驻内存（判断是不是内存被 4K 解码吃满） */
function chromiumRss() {
  try {
    let total = 0;
    let processes = 0;
    for (const pid of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue;
      try {
        const cmd = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8');
        if (!cmd.includes('chromium')) continue;
        const status = fs.readFileSync('/proc/' + pid + '/status', 'utf8');
        const match = /VmRSS:\s+(\d+) kB/.exec(status);
        if (match) {
          total += Number(match[1]);
          processes += 1;
        }
      } catch {
        /* 进程退出，忽略 */
      }
    }
    return { processes, rssMB: Math.round(total / 1024) };
  } catch {
    return null;
  }
}

/**
 * 超时诊断：分别试「一句话 evaluate」「截图」「堆用量」。
 * - evaluate 不通但截图能通 → 主线程被 JS/布局卡住（应用侧）
 * - 两者都不通 → 渲染进程已崩/被 OOM 杀掉（资源侧）
 */
async function diagnose(cdp, label) {
  const record = {
    label,
    stage,
    imagesBlocked,
    at: new Date().toISOString(),
    nodeRssMB: Math.round(process.memoryUsage().rss / 1048576),
    chromium: chromiumRss()
  };
  try {
    const out = await withTimeout(
      cdp.send('Runtime.evaluate', {
        expression:
          'JSON.stringify({now:Math.round(performance.now()),nodes:document.querySelectorAll("*").length,imgs:document.images.length,cards:document.querySelectorAll(".photo-card").length})',
        returnByValue: true
      }),
      9000,
      'diag-eval'
    );
    record.pageAlive = out.result ? out.result.value : '(no value)';
  } catch (error) {
    record.pageAlive = 'FAIL: ' + error.message;
  }
  try {
    const shot = await withTimeout(
      cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 25 }),
      16000,
      'diag-shot'
    );
    record.screenshot = 'ok (' + Math.round(String(shot.data || '').length / 1024) + ' kB b64)';
  } catch (error) {
    record.screenshot = 'FAIL: ' + error.message;
  }
  try {
    const heap = await withTimeout(cdp.send('Runtime.getHeapUsage', {}), 9000, 'diag-heap');
    record.jsHeapMB = Math.round((heap.usedSize || 0) / 1048576);
  } catch (error) {
    record.jsHeap = 'FAIL: ' + error.message;
  }
  console.log('[diag] ' + JSON.stringify(record));
  diagnostics.push(record);
  return record;
}

/** 图片开关：纯 DOM 断言时屏蔽（浏览器不发请求、不解码），截图/解码断言前放开 */
const IMAGE_URL_PATTERNS = [
  '*upload-bbs.miyoushe.com*',
  '*upload-bbs.mihoyo.com*',
  '*hycdn.cn*',
  '*kurobbs.com*',
  '*hdslb.com*',
  '*/api/image?*'
];

async function setImagesBlocked(cdp, blocked) {
  if (imagesBlocked === blocked) return;
  imagesBlocked = blocked;
  await cdp.send('Network.setBlockedURLs', { urls: blocked ? IMAGE_URL_PATTERNS : [] });
  console.log('[info] 图片请求 ' + (blocked ? '已屏蔽（纯 DOM 断言）' : '已放开（截图/解码断言）'));
}

/** 等卡片数变成期望值（切数量/切源时旧 DOM 还在，必须等新数据替换完） */
async function waitForCardsExact(cdp, expected, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  let metrics = null;
  while (Date.now() < deadline) {
    metrics = await evaluate(cdp, pageMetrics);
    if (!metrics.boot && metrics.skeletons === 0 && metrics.cards === expected) {
      await sleep(250);
      const again = await evaluate(cdp, pageMetrics);
      if (again.cards === expected) return again;
      metrics = again;
      continue;
    }
    await sleep(300);
  }
  return metrics;
}

/** 等卡片渲染完成（不要求图片解码，用于屏蔽图片的阶段） */
async function waitForCards(cdp, minCards = 1, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  let metrics = null;
  while (Date.now() < deadline) {
    metrics = await evaluate(cdp, pageMetrics);
    if (!metrics.boot && metrics.skeletons === 0 && metrics.cards >= minCards) return metrics;
    await sleep(300);
  }
  return metrics;
}

async function evaluate(cdp, fn, ...params) {
  evalSeq += 1;
  const expression = '(' + fn.toString() + ')(' + params.map((p) => JSON.stringify(p)).join(',') + ')';
  let lastError = null;
  for (let attempt = 0; attempt <= STEP_RETRIES; attempt += 1) {
    try {
      const raw = await cdp.send('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true
      });
      if (raw.exceptionDetails) {
        throw new Error('页面执行异常: ' + JSON.stringify(raw.exceptionDetails).slice(0, 300));
      }
      return raw.result.value;
    } catch (error) {
      lastError = error;
      const isTimeout = String(error.message).includes('timeout');
      if (!isTimeout) throw error;
      if (attempt >= STEP_RETRIES) break;
      console.log(
        '[warn] Runtime.evaluate 超时（stage=' + stage + '，' + (attempt + 1) + '/' + STEP_RETRIES + ' 次重试）'
      );
      await diagnose(cdp, 'evaluate-timeout');
      await sleep(2000 * (attempt + 1));
    }
  }
  throw lastError;
}

async function setViewport(cdp, width, height) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: width < 700
  });
}

async function navigate(cdp, route, tag) {
  const url = BASE + '/?_qa=' + Date.now() + '-' + tag + '#/' + route;
  const loaded = new Promise((resolve) => {
    let done = false;
    cdp.on('Page.loadEventFired', () => {
      if (!done) {
        done = true;
        resolve();
      }
    });
    setTimeout(() => {
      if (!done) {
        done = true;
        resolve();
      }
    }, 20000);
  });
  try {
    await cdp.send('Page.navigate', { url }, Math.min(STEP_TIMEOUT, 60000));
  } catch (error) {
    if (!String(error.message).includes('timeout')) throw error;
    // 主线程被大图解码长时间占住时导航会卡：抓一次诊断，停掉加载再重试一次
    console.log('[warn] Page.navigate 超时（' + route + '），诊断后重试');
    await diagnose(cdp, 'navigate-timeout');
    await cdp.send('Page.stopLoading', {}, 15000).catch(() => {});
    await sleep(1500);
    await cdp.send('Page.navigate', { url: url + '&retry=1' }, 60000);
  }
  await loaded;
  await sleep(500);
}

async function waitForReady(cdp, route) {
  const deadline = Date.now() + 25000;
  let metrics = null;
  while (Date.now() < deadline) {
    try {
      metrics = await evaluate(cdp, pageMetrics);
    } catch {
      await sleep(500);
      continue;
    }
    const shellReady =
      !metrics.boot &&
      metrics.page &&
      metrics.page.h > 0 &&
      metrics.skeletons === 0 &&
      metrics.loadingText === false;
    if (shellReady) {
      if (route === 'gallery') {
        const decoded = imagesBlocked ? true : metrics.imagesLoaded > 0;
        if (metrics.cards > 0 && decoded) return metrics;
      } else if (route === 'settings') {
        if (metrics.stats.length >= 4 && metrics.stats.every((value) => value !== '—')) return metrics;
      } else if (route === 'favorites') {
        if (metrics.cards > 0 || metrics.emptyStates > 0) return metrics;
      }
    }
    await sleep(300);
  }
  return metrics || (await evaluate(cdp, pageMetrics));
}

async function screenshot(cdp, name) {
  const data = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: false
  });
  const file = path.join(OUT, name + '.png');
  fs.writeFileSync(file, Buffer.from(data.data, 'base64'));
  return file;
}

/* ------------------------------------------------------------------ */
/* 单页验收                                                             */
/* ------------------------------------------------------------------ */
const CHECKS = [];
function check(name, ok, detail) {
  CHECKS.push({ name, ok: !!ok, detail: detail === undefined ? '' : String(detail) });
  const flag = ok ? 'PASS' : 'FAIL';
  console.log('[' + flag + '] ' + name + (detail ? ' :: ' + String(detail).slice(0, 240) : ''));
  return !!ok;
}

function judgeMetrics(route, viewport, metrics, extra) {
  const label = route + ' ' + viewport.width + 'x' + viewport.height;
  const problems = [];

  if (metrics.scrollWidth - metrics.innerWidth > 1) {
    problems.push('横向溢出 scrollWidth=' + metrics.scrollWidth + ' > innerWidth=' + metrics.innerWidth);
  }
  if (metrics.scrollY !== 0 || metrics.docScrollTop !== 0) {
    problems.push('页面整体在滚动（scrollY=' + metrics.scrollY + '）');
  }
  if (metrics.htmlOverflow !== 'hidden' || metrics.bodyOverflow !== 'hidden') {
    problems.push('html/body overflow 不是 hidden（' + metrics.htmlOverflow + '/' + metrics.bodyOverflow + '）');
  }
  if (!metrics.masthead || metrics.masthead.h <= 0) problems.push('masthead 缺失');
  if (!metrics.scrollArea || metrics.scrollArea.clientHeight <= 0) problems.push('.scroll-area 缺失');
  if (!metrics.page || metrics.page.h <= 0) problems.push('#page 未渲染');
  if (metrics.boot) problems.push('启动骨架屏未消失');

  const failedImages = metrics.imagesFailed || [];
  if (failedImages.length) problems.push('图片解码失败: ' + failedImages.join(', '));

  if (route === 'gallery') {
    if (metrics.cards < 1) problems.push('画廊没有卡片');
    if (metrics.imagesLoaded < 1) problems.push('画廊没有成功解码的图片');
    const loaded = (metrics.images || []).filter((i) => i.complete && i.w > 0 && i.src);
    const foreign = loaded.filter((i) => !isImageHost(hostOf(i.src)));
    if (foreign.length) {
      problems.push('图片不是源站直连: ' + foreign.slice(0, 3).map((i) => i.src).join(', '));
    }
    if ((metrics.countsActive || []).join('') !== '全部') {
      problems.push('数量选择默认不是「全部」: ' + (metrics.countsActive || []).join(','));
    }
  }
  if (route === 'favorites' && metrics.cards < 1 && metrics.emptyStates < 1) {
    problems.push('收藏页既无卡片也无空状态');
  }
  if (route === 'settings') {
    if (metrics.inputs < 4) problems.push('设置页输入项少于 4 个');
    if (metrics.radios < 2) problems.push('设置页缺少 direct/proxy 单选');
    if (metrics.stats.length < 4 || metrics.stats.some((value) => value === '—')) {
      problems.push('设置页统计未填充: ' + metrics.stats.join(','));
    }
  }
  if (extra.errors.length) problems.push('JS 错误: ' + extra.errors.slice(0, 3).join(' | '));
  if (extra.failed.length) problems.push('请求失败: ' + extra.failed.slice(0, 3).join(' | '));
  if (extra.external.length) problems.push('外部资源: ' + extra.external.slice(0, 3).join(' | '));

  check(label + ' 无缺陷', problems.length === 0, problems.join(' || '));
  if (extra.warnings.length) {
    console.log('        warn: ' + extra.warnings.slice(0, 2).join(' | '));
  }
  return { problems, label };
}

async function capturePage(cdp, route, viewport) {
  resetBucket();
  await setViewport(cdp, viewport.width, viewport.height);
  await navigate(cdp, route, route + viewport.width);
  const metrics = await waitForReady(cdp, route);

  // 导航定身：滚动 .scroll-area，window 与 masthead 必须不动
  await cdp.send('Runtime.evaluate', {
    expression: '(' + navHoldProbe.toString() + ')()',
    returnByValue: true
  });
  await sleep(150);
  const hold = await evaluate(cdp, navHoldProbe);

  const file = await screenshot(cdp, route + '-' + viewport.width + 'x' + viewport.height);
  const errors = bucket.errors.slice();
  const warnings = bucket.warnings.slice();
  const failed = bucket.failed.slice();
  const external = externalViolations();

  const label = route + ' ' + viewport.width + 'x' + viewport.height;
  if (hold.ok === false) {
    check(label + ' 壳层结构', false, hold.reason);
  } else if (!hold.canScroll) {
    check(label + ' 导航定身（内容不足一屏，无需滚动）', hold.before.y === 0, 'maxScroll=' + hold.maxScroll);
  } else {
    const ok =
      hold.after.scrollTop > hold.before.scrollTop &&
      hold.after.y === 0 &&
      hold.after.docTop === 0 &&
      hold.after.bodyTop === 0 &&
      hold.after.mastTop === hold.before.mastTop;
    check(
      label + ' 导航定身（window.scrollY=0 / masthead 不动 / 只滚 .scroll-area）',
      ok,
      JSON.stringify(hold.after) + ' maxScroll=' + hold.maxScroll
    );
  }

  const judged = judgeMetrics(route, viewport, metrics, { errors, warnings, failed, external });
  const result = { route, viewport, file, metrics, hold, errors, warnings, failed, external, problems: judged.problems };
  await releasePage(cdp);
  return result;
}

/* ------------------------------------------------------------------ */
/* 交互验收                                                             */
/* ------------------------------------------------------------------ */
async function waitFeedRequest(cdp, previousCount, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 10000);
  while (Date.now() < deadline) {
    if (bucket.feeds.length > previousCount) return bucket.feeds[bucket.feeds.length - 1];
    await sleep(120);
  }
  return null;
}

async function defaultQuery() {
  const meta = (await fetchJson(API + '/api/meta')).body || {};
  const provider = (meta.providers || [])[0] || { id: 'miyoushe', games: [] };
  const game = (provider.games || [])[0] || { id: '', sources: [] };
  const source = (game.sources || [])[0] || { id: 'hot' };
  return { provider: provider.id, game: game.id, source: source.id };
}

async function feedImages(query) {
  const url =
    API +
    '/api/feed?provider=' +
    encodeURIComponent(query.provider) +
    '&game=' +
    encodeURIComponent(query.game) +
    '&source=' +
    encodeURIComponent(query.source);
  const response = await fetchJson(url);
  return ((response.body && response.body.images) || []).length;
}

async function waitDownloadFile(dir, before, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const files = fs.readdirSync(dir).filter((name) => !name.endsWith('.crdownload'));
    const fresh = files.filter((name) => !before.has(name));
    if (fresh.length) {
      const name = fresh[0];
      const full = path.join(dir, name);
      const size = fs.existsSync(full) ? fs.statSync(full).size : 0;
      // 等文件落盘稳定
      await sleep(400);
      const size2 = fs.existsSync(full) ? fs.statSync(full).size : 0;
      if (size > 0 && size === size2) return { name, size };
      continue;
    }
    await sleep(250);
  }
  return null;
}

async function downloadChecks(cdp) {
  setStage('download');
  await setImagesBlocked(cdp, false);
  const dir = fs.mkdtempSync('/tmp/ui-check-dl-');
  try {
    await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: dir });
  } catch {
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dir }).catch(() => {});
  }

  /* ---- 米游社：fetch → blob → a[download] ---- */
  await setViewport(cdp, 1440, 900);
  await navigate(cdp, 'gallery', 'download');
  await waitForReady(cdp, 'gallery');
  let before = new Set(fs.readdirSync(dir));
  const clickedDl = await evaluate(cdp, function clickDownload() {
    const btn = document.querySelector('.photo-card__actions button[aria-label="下载"]');
    if (btn) btn.click();
    return !!btn;
  });
  const miyousheFile = await waitDownloadFile(dir, before, 25000);
  check(
    '米游社单图下载（fetch→blob→a[download]）产出图片文件',
    clickedDl && !!miyousheFile && miyousheFile.size > 10240 && /\.(jpe?g|png|webp)$/i.test(miyousheFile.name),
    miyousheFile ? miyousheFile.name + ' · ' + miyousheFile.size + ' B' : '(没有落盘文件)'
  );

  /* ---- 森空岛：走 ${API_BASE}/api/download 中转 ---- */
  const providers = await evaluate(cdp, function readProviderTabs() {
    return Array.prototype.map.call(document.querySelectorAll('#providerTabs .tab'), (el) => el.getAttribute('data-provider'));
  });
  if (providers.includes('skland')) {
    await evaluate(cdp, function pickSkland() {
      const btn = document.querySelector('#providerTabs .tab[data-provider="skland"]');
      if (btn) btn.click();
      return !!btn;
    });
    let state = null;
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      state = await evaluate(cdp, pageMetrics);
      // 必须等到真的切到森空岛（eyebrow 显示其首款游戏）且卡片已渲染，避免点到旧源卡片
      if (state.cards > 0 && String(state.eyebrow || '').includes('明日方舟')) break;
      await sleep(400);
    }
    before = new Set(fs.readdirSync(dir));
    const clickedRelay = await evaluate(cdp, function clickDownload() {
      const btn = document.querySelector('.photo-card__actions button[aria-label="下载"]');
      if (btn) btn.click();
      return !!btn;
    });
    const sklandFile = await waitDownloadFile(dir, before, 30000);
    check(
      '森空岛单图下载（/api/download 中转 attachment）产出图片文件',
      clickedRelay && !!sklandFile && sklandFile.size > 10240,
      sklandFile ? sklandFile.name + ' · ' + sklandFile.size + ' B' : '(没有落盘文件)'
    );
    // 切回第一个数据源
    await evaluate(cdp, function back() {
      const btn = document.querySelector('#providerTabs .tab');
      if (btn) btn.click();
    });
    await waitForReady(cdp, 'gallery');
  } else {
    check('森空岛单图下载（/api/download 中转）', false, '#providerTabs 没有 skland');
  }

  /* ---- Bilibili：网格 @640w.webp 缩略图 / 灯箱原图 / fetch→blob 下载（hdslb 带 ACAO）---- */
  if (providers.includes('bilibili')) {
    await evaluate(cdp, function pickBilibili() {
      const btn = document.querySelector('#providerTabs .tab[data-provider="bilibili"]');
      if (btn) btn.click();
      return !!btn;
    });
    let state = null;
    const biliDeadline = Date.now() + 30000;
    while (Date.now() < biliDeadline) {
      state = await evaluate(cdp, pageMetrics);
      const srcs = (state.images || []).map((img) => String(img.src || ''));
      // 切源生效：卡片里出现 hdslb 直链，且网格缩略图带 @640w.webp 后缀
      if (state.cards > 0 && srcs.some((s) => s.indexOf('hdslb.com') >= 0 && s.indexOf('@640w.webp') >= 0)) break;
      await sleep(400);
    }
    const gridSrcs = ((state && state.images) || []).map((img) => String(img.src || ''));
    const biliThumb = gridSrcs.find((s) => /hdslb\.com\/.+@640w\.webp$/.test(s)) || '';
    check(
      'Bilibili 网格缩略图走 hdslb @640w.webp 后缀',
      !!biliThumb,
      biliThumb || gridSrcs.slice(0, 2).join(' | ')
    );
    // 灯箱取原图：hdslb 直链且不带 @ 缩放后缀
    const openBili = await evaluate(cdp, function openBiliCard() {
      const card = document.querySelector('.photo-card');
      if (card) card.click();
      return !!card;
    });
    await sleep(1500);
    const biliLb = (await evaluate(cdp, pageMetrics)).lightbox || {};
    const biliLbSrc = String((biliLb.img && biliLb.img.src) || '');
    check(
      'Bilibili 灯箱取原图（hdslb 直链，不带 @ 缩放后缀）',
      openBili && biliLb.open === true && biliLbSrc.indexOf('hdslb.com') >= 0 && biliLbSrc.indexOf('@') < 0,
      'lightbox=' + biliLbSrc.slice(0, 100)
    );
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sleep(700);
    before = new Set(fs.readdirSync(dir));
    const clickedBiliDl = await evaluate(cdp, function clickDownload() {
      const btn = document.querySelector('.photo-card__actions button[aria-label="下载"]');
      if (btn) btn.click();
      return !!btn;
    });
    const biliFile = await waitDownloadFile(dir, before, 30000);
    check(
      'Bilibili 单图下载（fetch→blob，hdslb 带 ACAO）产出图片文件',
      clickedBiliDl && !!biliFile && biliFile.size > 10240 && /\.(jpe?g|png|webp)$/i.test(biliFile.name),
      biliFile ? biliFile.name + ' · ' + biliFile.size + ' B' : '(没有落盘文件)'
    );
    // 切回第一个数据源
    await evaluate(cdp, function back() {
      const btn = document.querySelector('#providerTabs .tab');
      if (btn) btn.click();
    });
    await waitForReady(cdp, 'gallery');
  } else {
    check('Bilibili 网格缩略图走 hdslb @640w.webp 后缀', false, '#providerTabs 没有 bilibili');
  }
}


async function interactionChecks(cdp) {
  /* ---- 1) 数量「全部」：请求不带 count，张数与 feed 一致 ---- */
  // 纯 DOM 断言阶段：屏蔽图片下载，避免几十张 4K 原图同时解码拖垮渲染主线程
  setStage('count');
  await setImagesBlocked(cdp, true);
  resetBucket();
  await setViewport(cdp, 1440, 900);
  const query = await defaultQuery();
  await navigate(cdp, 'gallery', 'count');
  await waitForCards(cdp, 1);
  const allImages = await feedImages(query);

  // 再切到另一个固定张数（默认来自偏好 pageSize=20），验证 count 参数真的带上
  const activeCount = await evaluate(cdp, function readActiveCount() {
    const el = document.querySelector('.counts__btn.is-active');
    return el ? el.getAttribute('data-count') : '';
  });
  const fixedTarget = activeCount === '20' ? 40 : 20;
  let before = bucket.feeds.length;
  const clickedFixed = await evaluate(
    cdp,
    function clickFixed(value) {
      const btn = document.querySelector('.counts__btn[data-count="' + value + '"]');
      if (btn) btn.click();
      return !!btn;
    },
    fixedTarget
  );
  const feedFixed = await waitFeedRequest(cdp, before, 12000);
  const metricsFixed = await waitForCardsExact(cdp, fixedTarget, 25000);
  const parsedFixed = feedFixed ? new URL(feedFixed) : null;
  check(
    '选 ' + fixedTarget + ' 张时 /api/feed 带 count=' + fixedTarget + '（默认来自偏好 ' + activeCount + '）',
    clickedFixed && !!parsedFixed && parsedFixed.searchParams.get('count') === String(fixedTarget),
    feedFixed || '(未捕获到 feed 请求)'
  );
  check(
    '选 ' + fixedTarget + ' 张时卡片数被截断为 ' + fixedTarget,
    metricsFixed.cards === fixedTarget,
    'cards=' + metricsFixed.cards
  );

  // 再切回「全部」：请求必须不带 count，卡片数 = feed images 数
  before = bucket.feeds.length;
  const clickedAll = await evaluate(cdp, function clickAll() {
    const btn = document.querySelector('.counts__btn[data-count="all"]');
    if (btn) btn.click();
    return !!btn;
  });
  const feedUrl = await waitFeedRequest(cdp, before, 12000);
  const metrics = await waitForCardsExact(cdp, allImages, 30000);
  const parsed = feedUrl ? new URL(feedUrl) : null;
  check(
    '「全部」时 /api/feed 请求不带 count 参数',
    clickedAll && !!parsed && !parsed.searchParams.has('count'),
    feedUrl || '(未捕获到 feed 请求)'
  );
  check(
    '「全部」时卡片数与 feed images 数一致（' + metrics.cards + ' / ' + allImages + '）',
    metrics.cards === allImages && allImages > 0,
    'cards=' + metrics.cards + ' feed.images=' + allImages + ' query=' + JSON.stringify(query)
  );

  /* ---- 2b) 排版：相邻帖子必须左右并排（行优先），不能上下堆叠 ---- */
  const rowLayout = await evaluate(cdp, function readRowLayout() {
    const cards = [...document.querySelectorAll('#feedGrid > .post-card')].slice(0, 2);
    if (cards.length < 2) return { ok: false, reason: '帖子不足 2 个' };
    const first = cards[0].getBoundingClientRect();
    const second = cards[1].getBoundingClientRect();
    return {
      ok: Math.abs(first.y - second.y) < 4 && second.x > first.x + 10,
      first: [Math.round(first.x), Math.round(first.y)],
      second: [Math.round(second.x), Math.round(second.y)]
    };
  });
  check(
    '相邻帖子（Post 01 / Post 02）左右并排而非上下堆叠',
    rowLayout.ok === true,
    JSON.stringify(rowLayout)
  );

  /* ---- 3) 灯箱（1440）：需要真实解码，放开图片 ---- */
  setStage('lightbox');
  await setImagesBlocked(cdp, false);
  await navigate(cdp, 'gallery', 'lightbox');
  await waitForReady(cdp, 'gallery');
  const cardSrc = await evaluate(cdp, function firstSrc() {
    const img = document.querySelector('.photo-card img');
    return img ? img.currentSrc || img.src : '';
  });
  const opened = await evaluate(cdp, function openCard() {
    const card = document.querySelector('.photo-card');
    if (!card) return false;
    card.click();
    return true;
  });
  await sleep(1500);
  const lbState = await evaluate(cdp, pageMetrics);
  const lb = lbState.lightbox || {};
  const lbSrc = (lb.img && lb.img.src) || '';
  check('画廊点击卡片打开灯箱', opened && lb.open === true && lb.aria === 'false', JSON.stringify({ open: lb.open, aria: lb.aria }));
  /* 卡片用 CDN 缩略图（带 x-oss-process），灯箱必须回原图：
     去掉缩放参数后二者应指向同一张，且灯箱 URL 不得带缩放参数 */
  const stripThumb = (u) => {
    try {
      const parsed = new URL(u);
      parsed.searchParams.delete('x-oss-process');
      return parsed.toString();
    } catch {
      return u;
    }
  };
  check(
    '灯箱取原图（卡片为缩略图，去缩放参数后同一张）',
    !!lbSrc && !/x-oss-process/.test(lbSrc) && stripThumb(lbSrc) === stripThumb(cardSrc),
    'lightbox=' + lbSrc.slice(0, 90) + ' card=' + cardSrc.slice(0, 90)
  );
  check('灯箱图片已解码（naturalWidth>0）', !!(lb.img && lb.img.w > 0), 'naturalWidth=' + (lb.img ? lb.img.w : 0));
  check('灯箱含标题 / 计数 / 原图链接', !!lb.title && /\d+\s*\/\s*\d+/.test(lb.counter || '') && !!lb.openHref, JSON.stringify({ title: lb.title, counter: lb.counter }));
  check('灯箱打开时锁住 .scroll-area', lbState.scrollLocked === true, String(lbState.scrollLocked));
  await screenshot(cdp, 'lightbox-1440x900');

  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
  await sleep(1200);
  const afterNext = await evaluate(cdp, pageMetrics);
  check(
    '按 → 切换到下一张',
    !!afterNext.lightbox && afterNext.lightbox.img && afterNext.lightbox.img.src !== lbSrc,
    (afterNext.lightbox && afterNext.lightbox.img && afterNext.lightbox.img.src) || ''
  );

  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await sleep(600);
  const closed = await evaluate(cdp, pageMetrics);
  check(
    '按 Esc 关闭灯箱并解锁滚动',
    closed.lightbox && closed.lightbox.open === false && closed.lightbox.aria === 'true' && closed.scrollLocked === false,
    JSON.stringify({ open: closed.lightbox && closed.lightbox.open, locked: closed.scrollLocked })
  );

  /* ---- 4) 390 抽屉 + 筛选行横向滚动（纯 DOM，屏蔽图片）---- */
  setStage('drawer');
  await setImagesBlocked(cdp, true);
  await setViewport(cdp, 390, 844);
  await navigate(cdp, 'gallery', 'drawer');
  await waitForCards(cdp, 1);
  const beforeDrawer = await evaluate(cdp, pageMetrics);
  check(
    '390 抽屉初始关闭',
    beforeDrawer.drawer && beforeDrawer.drawer.open === false && beforeDrawer.drawer.aria === 'true',
    JSON.stringify(beforeDrawer.drawer)
  );
  await evaluate(cdp, function openMenu() {
    const btn = document.getElementById('menuBtn');
    if (btn) btn.click();
    return !!btn;
  });
  await sleep(700);
  const openDrawer = await evaluate(cdp, pageMetrics);
  const drawerOpenOk =
    openDrawer.drawer &&
    openDrawer.drawer.open === true &&
    openDrawer.drawer.aria === 'false' &&
    openDrawer.drawer.rect.x === 0 &&
    Math.abs(openDrawer.drawer.rect.w - 390) <= 2 &&
    openDrawer.drawer.items === 3;
  await screenshot(cdp, 'drawer-open-390x844');
  check('390 菜单按钮打开抽屉（全屏 + 3 个导航项）', drawerOpenOk, JSON.stringify(openDrawer.drawer));

  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await sleep(600);
  const closedDrawer = await evaluate(cdp, pageMetrics);
  check(
    '按 Esc 关闭抽屉',
    closedDrawer.drawer && closedDrawer.drawer.open === false && closedDrawer.drawer.aria === 'true',
    JSON.stringify(closedDrawer.drawer)
  );
  await screenshot(cdp, 'drawer-closed-390x844');

  await evaluate(cdp, function openMenuAgain() {
    const btn = document.getElementById('menuBtn');
    if (btn) btn.click();
    return !!btn;
  });
  await sleep(500);
  await evaluate(cdp, function goFavorites() {
    const link = document.querySelector('.dnav[data-route="favorites"]');
    if (link) link.click();
    return !!link;
  });
  await sleep(1200);
  const afterNav = await evaluate(cdp, pageMetrics);
  check(
    '抽屉导航跳转到收藏页并自动关闭',
    afterNav.hash === '#/favorites' &&
      afterNav.drawer &&
      afterNav.drawer.open === false &&
      afterNav.h1.indexOf('收藏') >= 0,
    'hash=' + afterNav.hash + ' h1=' + afterNav.h1
  );

  // 筛选行横向滚动（内容区可滚，页面不溢出）；360px 最小手机宽度施压
  setStage('filterrow');
  await setViewport(cdp, 360, 800);
  await navigate(cdp, 'gallery', 'filterrow');
  await waitForCards(cdp, 1);
  const filterScroll = await evaluate(cdp, function scrollRows() {
    const read = (el) =>
      el ? { scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, scrollLeft: el.scrollLeft } : null;
    const before = {
      game: read(document.querySelector('#gameTabs')),
      kind: read(document.querySelector('#kindTabs')),
      provider: read(document.querySelector('#providerTabs'))
    };
    const kind = document.querySelector('#kindTabs');
    if (kind) kind.scrollLeft = 9999;
    const game = document.querySelector('#gameTabs');
    if (game) game.scrollLeft = 9999;
    return {
      before,
      after: { game: game ? game.scrollLeft : null, kind: kind ? kind.scrollLeft : null },
      innerWidth: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth
    };
  });
  const kindOverflows =
    filterScroll.before.kind &&
    filterScroll.before.kind.scrollWidth > filterScroll.before.kind.clientWidth + 4;
  const pageFits = filterScroll.scrollWidth - filterScroll.innerWidth <= 1;
  check(
    '360 筛选行横向滚动（内容溢出则可在行内滚动，页面始终不横向溢出）',
    pageFits && (!kindOverflows || filterScroll.after.kind > 0),
    JSON.stringify(filterScroll)
  );
  await screenshot(cdp, 'filter-row-scrolled-360x800');

  /* ---- 5) 设置项持久化（localStorage）---- */
  setStage('settings');
  await setViewport(cdp, 1440, 900);
  await navigate(cdp, 'settings', 'persist');
  await waitForReady(cdp, 'settings');
  const gameOptions = await evaluate(cdp, function readGames() {
    const select = document.getElementById('cfgGame');
    if (!select) return [];
    return Array.prototype.map.call(select.options, (option) => ({ value: option.value, label: option.textContent.trim() }));
  });
  const targetGame = gameOptions.length > 1 ? gameOptions[1] : gameOptions[0];
  const savedGame = await evaluate(
    cdp,
    function pickGame(game) {
      const select = document.getElementById('cfgGame');
      if (!select) return null;
      select.value = game;
      select.dispatchEvent(new Event('change', { bubbles: true }));
      const save = document.getElementById('cfgSave');
      if (save) save.click();
      return select.value;
    },
    targetGame ? targetGame.value : ''
  );
  await sleep(800);
  const storedAfterSave = await evaluate(cdp, pageMetrics);
  check(
    '设置页保存后写入 localStorage（' + STORAGE_KEY + '）',
    !!storedAfterSave.settings && storedAfterSave.settings.defaultGame === savedGame,
    JSON.stringify(storedAfterSave.settings)
  );

  await navigate(cdp, 'gallery', 'after-setting');
  await waitForCards(cdp, 1);
  const galleryAfterSetting = await evaluate(cdp, pageMetrics);
  check(
    '默认游戏持久化后画廊进入该游戏（' + (targetGame ? targetGame.label : '-') + '）',
    galleryAfterSetting.activeGameTab === (targetGame ? targetGame.label : ''),
    'activeTab=' + galleryAfterSetting.activeGameTab
  );

  await navigate(cdp, 'settings', 'reload');
  await waitForReady(cdp, 'settings');
  const persisted = await evaluate(cdp, function readPersisted() {
    const select = document.getElementById('cfgGame');
    return select ? select.value : '';
  });
  check('刷新设置页后默认游戏仍是保存值', persisted === savedGame, 'select=' + persisted + ' expect=' + savedGame);

  /* ---- 6) 图片来源 direct / proxy：需要 /api/image 解码，放开图片 ---- */
  setStage('proxy');
  await setImagesBlocked(cdp, false);
  await evaluate(cdp, function pickProxy() {
    const radio = document.querySelector('input[name="imageMode"][value="proxy"]');
    if (!radio) return false;
    radio.click();
    const save = document.getElementById('cfgSave');
    if (save) save.click();
    return true;
  });
  await sleep(600);
  await navigate(cdp, 'gallery', 'proxymode');
  await waitForReady(cdp, 'gallery');
  const proxyMetrics = await evaluate(cdp, pageMetrics);
  const proxyImages = (proxyMetrics.images || []).filter((image) => image.complete && image.w > 0 && image.src);
  const viaProxy = proxyImages.filter((image) => image.src.indexOf('/api/image?url=') >= 0);
  check(
    'Proxy 模式下列表图片走 /api/image 且能解码',
    proxyMetrics.cards > 0 && viaProxy.length > 0 && viaProxy.length === proxyImages.length,
    'proxy=' + viaProxy.length + ' loaded=' + proxyImages.length
  );
  await screenshot(cdp, 'gallery-proxy-1440x900');

  await navigate(cdp, 'settings', 'modeback');
  await waitForReady(cdp, 'settings');
  await evaluate(cdp, function pickDirect() {
    const radio = document.querySelector('input[name="imageMode"][value="direct"]');
    if (!radio) return false;
    radio.click();
    const save = document.getElementById('cfgSave');
    if (save) save.click();
    return true;
  });
  await sleep(700);
  const backToDirect = await evaluate(cdp, pageMetrics);
  check(
    '设置页切回 Direct 并保存',
    !!backToDirect.settings && backToDirect.settings.imageMode === 'direct',
    JSON.stringify(backToDirect.settings)
  );

  // 还原默认游戏，避免污染下一次运行
  await evaluate(cdp, function restoreGame() {
    const select = document.getElementById('cfgGame');
    if (select && select.options.length) {
      select.value = select.options[0].value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
    const save = document.getElementById('cfgSave');
    if (save) save.click();
  });
  await sleep(600);

  /* ---- 6b) 设置页 API 参考（04） ---- */
  const apiDoc = await evaluate(cdp, function readApiDoc() {
    const body = document.querySelector('.api-doc__body');
    const titles = [...document.querySelectorAll('.section__title')].map(function (el) {
      return el.textContent.trim();
    });
    return {
      hasSection: titles.indexOf('API 参考') >= 0,
      toc: document.querySelectorAll('.api-doc__toc-item').length,
      tables: body ? body.querySelectorAll('table').length : 0,
      scripts: body ? body.querySelectorAll('script').length : -1,
      textLen: body ? body.textContent.length : 0
    };
  });
  check(
    '设置页展示 API 参考（目录 + 表格 + 无脚本残留）',
    apiDoc.hasSection && apiDoc.toc > 10 && apiDoc.tables > 5 && apiDoc.scripts === 0 && apiDoc.textLen > 3000,
    JSON.stringify(apiDoc)
  );

  /* ---- 7) 收藏（IndexedDB）流程 ---- */
  setStage('favorites');
  await navigate(cdp, 'gallery', 'fav');
  await waitForReady(cdp, 'gallery');
  const favClicked = await evaluate(cdp, function clickFav() {
    const btn = document.querySelector('.photo-card__actions button[aria-label="收藏"]');
    if (!btn) return false;
    btn.click();
    return true;
  });
  await sleep(1500);
  const favState = await evaluate(cdp, pageMetrics);
  check('画廊卡片可收藏（点击收藏按钮）', favClicked === true, 'clicked=' + favClicked);
  const pressed = await evaluate(cdp, function readPressed() {
    const btn = document.querySelector('.photo-card__actions button[aria-label="取消收藏"]');
    return !!btn;
  });
  check('收藏后按钮进入 is-on / aria-pressed=true 状态', pressed === true, String(pressed));

  await navigate(cdp, 'favorites', 'has-fav');
  await sleep(1200);
  const favPage = await evaluate(cdp, pageMetrics);
  check(
    '收藏页显示刚收藏的作品（IndexedDB 读回）',
    favPage.cards >= 1,
    'cards=' + favPage.cards + ' empty=' + favPage.emptyStates
  );
  const favSrc = await evaluate(cdp, function favImg() {
    const img = document.querySelector('.photo-card img');
    return img ? img.currentSrc || img.src : '';
  });
  check('收藏页图片来源可用（blob 缓存或远程 URL）', !!favSrc && /^(blob:|https?:)/.test(favSrc), favSrc.slice(0, 100));
  await screenshot(cdp, 'favorites-with-item-1440x900');

  await evaluate(cdp, function removeFav() {
    const btn = document.querySelector('.photo-card__remove button');
    if (btn) btn.click();
    return !!btn;
  });
  await sleep(1200);
  const afterRemove = await evaluate(cdp, pageMetrics);
  check(
    '收藏页移除后回到空状态',
    afterRemove.cards === 0 && afterRemove.emptyStates >= 1 && afterRemove.emptyText.indexOf('还没有收藏') >= 0,
    'cards=' + afterRemove.cards + ' empty=' + afterRemove.emptyText
  );
  await screenshot(cdp, 'favorites-empty-1440x900');

  /* ---- 8) 多源切换（含 Bilibili）：每个 provider 都要能出图（截图需要真实图片）---- */
  setStage('providers');
  await setImagesBlocked(cdp, false);
  await setViewport(cdp, 1440, 900);
  await navigate(cdp, 'gallery', 'providers');
  await waitForReady(cdp, 'gallery');
  const metaBody = (await fetchJson(API + '/api/meta')).body || {};
  // 前端当前隐藏 X (Twitter) 源（代码保留），UI 验收只检查可见数据源
  const providers = (metaBody.providers || [])
    .filter((provider) => provider.id !== 'x')
    .map((provider) => ({
    id: provider.id,
    label: provider.name,
    game: (provider.games || [])[0]?.id || '',
    source: (provider.games || [])[0]?.sources?.[0]?.id || 'hot'
  }));
  for (const provider of providers) {
    const probe = await fetchJson(
      API +
        '/api/feed?provider=' +
        encodeURIComponent(provider.id) +
        '&game=' +
        encodeURIComponent(provider.game) +
        '&source=' +
        encodeURIComponent(provider.source)
    ).catch(() => ({ status: 0, body: null }));
    const upstreamImages = ((probe.body && probe.body.images) || []).length;
    const clicked = await evaluate(
      cdp,
      function pickProvider(id) {
        const btn = document.querySelector('#providerTabs .tab[data-provider="' + id + '"]');
        if (btn) btn.click();
        return !!btn;
      },
      provider.id
    );
    let state = null;
    const deadline = Date.now() + 30000;
    const hint = PROVIDER_IMAGE_HINTS[provider.id] || '';
    while (Date.now() < deadline) {
      state = await evaluate(cdp, pageMetrics);
      // 切源生效 = eyebrow 显示该源首款分区 + 卡片里出现该源图床直链
      const switched =
        state.eyebrow.indexOf(provider.game) >= 0 &&
        (!hint || (state.images || []).some((img) => String(img.src || '').indexOf(hint) >= 0));
      const bodyReady = state.cards > 0 || state.emptyStates > 0;
      // 切源已生效 + 首屏图片解码完成，截图才是完整画面
      if (!state.boot && state.skeletons === 0 && switched && bodyReady) {
        if (state.cards === 0 || state.imagesLoaded > 0) break;
      }
      await sleep(400);
    }
    if (!clicked) {
      check('数据源 tab 存在：「' + provider.label + '」', false, 'no #providerTabs tab');
      continue;
    }
    if (upstreamImages === 0) {
      check(
        '数据源「' + provider.label + '」上游暂无数据（跳过 UI 断言）',
        true,
        'HTTP ' + probe.status + ' images=0'
      );
      continue;
    }
    check(
      '切换数据源「' + provider.label + '」后画廊有图（' + (state ? state.cards : 0) + ' 张）',
      !!state && state.cards > 0,
      'cards=' + (state ? state.cards : 0) + ' upstream.images=' + upstreamImages
    );
    await screenshot(cdp, 'gallery-provider-' + provider.id + '-1440x900');
  }
  // 切回第一个数据源，避免污染后续断言
  if (providers.length) {
    await evaluate(
      cdp,
      function backToFirst(id) {
        const btn = document.querySelector('#providerTabs .tab[data-provider="' + id + '"]');
        if (btn) btn.click();
      },
      providers[0].id
    );
    await waitForReady(cdp, 'gallery');
  }

  /* ---- 9) 无限加载：纯 DOM 断言，屏蔽图片（100+ 张 4K 同时解码会拖垮渲染）---- */
  setStage('loadmore');
  await setImagesBlocked(cdp, true);
  await setViewport(cdp, 1440, 900);
  await navigate(cdp, 'gallery', 'loadmore');
  const beforeMore = await waitForCards(cdp, 1);
  const hasMoreBtn = await evaluate(cdp, function findMore() {
    const btn = document.querySelector('.feed-more__btn');
    return !!btn;
  });
  if (hasMoreBtn) {
    await evaluate(cdp, function clickMore() {
      const btn = document.querySelector('.feed-more__btn');
      if (btn) btn.click();
    });
    let afterMore = beforeMore;
    const moreDeadline = Date.now() + 30000;
    while (Date.now() < moreDeadline) {
      afterMore = await evaluate(cdp, pageMetrics);
      if (afterMore.cards > beforeMore.cards) break;
      await sleep(400);
    }
    check('点击「继续加载」追加卡片', afterMore.cards > beforeMore.cards, beforeMore.cards + ' -> ' + afterMore.cards);
  } else {
    check('点击「继续加载」追加卡片（本数据源只有一页，跳过）', true, 'no next page');
  }

  return { screenshots: OUT };
}

/* ------------------------------------------------------------------ */
/* main                                                                */
/* ------------------------------------------------------------------ */
async function main() {
  const health = await fetchJson(API + '/api/health').catch(() => ({ status: 0 }));
  check('API 可用（' + API + '/api/health）', health.status === 200, 'HTTP ' + health.status);

  // 本机可用内存只有 ~1 GB（总 3.8 GB）：把「页面截图」和「交互断言」拆成两个浏览器会话，
  // 每轮结束直接退掉整个浏览器进程，避免上一轮解码的 4K 原图把渲染进程撑到被 OOM 杀掉。
  const profile = fs.mkdtempSync('/tmp/ui-check-profile-');
  const pages = [];
  let interactions = null;

  const sessionA = await launchChrome(profile);
  const cdpA = await openPage();
  await preparePage(cdpA);
  try {
    for (const viewport of VIEWPORTS) {
      for (const route of ROUTES) {
        pages.push(await capturePage(cdpA, route, viewport));
      }
    }
  } finally {
    await closeBrowser(cdpA, sessionA.child);
    await sleep(1500);
  }

  const sessionB = await launchChrome(profile);
  const cdp = await openPage();
  await preparePage(cdp);
  try {
    // 交互阶段先把「每页张数」偏好设为 20（真实设置项），避免几十张 4K 原图同屏解码；
    // 「全部」的语义仍单独断言（那一阶段屏蔽图片，只做 DOM 计数）。
    await navigate(cdp, 'settings', 'boot');
    await setPreferredPageSize(cdp, 20);
    interactions = await interactionChecks(cdp);
    await downloadChecks(cdp);
  } finally {
    await closeBrowser(cdp, sessionB.child);
  }

  const failed = CHECKS.filter((item) => !item.ok);
  const report = {
    base: BASE,
    api: API,
    out: OUT,
    generatedAt: new Date().toISOString(),
    total: CHECKS.length,
    failed: failed.length,
    diagnostics,
    checks: CHECKS,
    pages: pages.map((page) => ({
      route: page.route,
      viewport: page.viewport.width + 'x' + page.viewport.height,
      file: page.file,
      problems: page.problems,
      errors: page.errors,
      failedRequests: page.failed,
      external: page.external,
      metrics: {
        scrollWidth: page.metrics.scrollWidth,
        innerWidth: page.metrics.innerWidth,
        scrollY: page.metrics.scrollY,
        cards: page.metrics.cards,
        postCards: page.metrics.postCards,
        imagesLoaded: page.metrics.imagesLoaded,
        images: page.metrics.images.length,
        emptyStates: page.metrics.emptyStates,
        stats: page.metrics.stats,
        countsActive: page.metrics.countsActive
      },
      navHold: page.hold
    })),
    interactions
  };
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));

  console.log('\n截图目录：' + OUT + '（report.json 含完整指标）');
  console.log('结果：' + (CHECKS.length - failed.length) + '/' + CHECKS.length + ' 通过');
  if (failed.length) {
    console.log('失败项：');
    for (const item of failed) console.log('  - ' + item.name + ' :: ' + item.detail);
  }
  if (diagnostics.length) {
    console.log('超时诊断：' + JSON.stringify(diagnostics));
  }
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('ui_check 失败：', error);
  if (diagnostics.length) console.error('超时诊断：', JSON.stringify(diagnostics, null, 2));
  process.exit(2);
});
