#!/usr/bin/env node
/**
 * UI 验收 v2（SPEC 7 + 9）：chromium headless + CDP，真实服务 http://127.0.0.1:8973。
 *
 * 覆盖：
 *   1. 五页 x 1440x900 / 390x844 截图到 --out（默认 /tmp/qa-v2）；
 *   2. console error / 未捕获异常 / 失败请求 / 外链资源；
 *   3. documentElement.scrollWidth <= innerWidth（无横向溢出）；
 *   4. 导航定身：window.scrollY 恒 0、masthead 位置不变、滚动只发生在 .scroll-area；
 *   5. 图片直连 upload-bbs.miyoushe.com（img.currentSrc）、可解码（naturalWidth>0）；
 *   6. 灯箱：打开/原图/→ 切换/Esc 关闭；390 抽屉：开/关/跳转；筛选行可横向滚动；
 *   7. 数量「全部」请求不带 count，页面张数与 feed 一致；
 *   8. 各页空状态 / 表单 / 进度条、设置页统计。
 *
 * 需要真实数据：脚本自己创建一个单图下载任务（用于下载页进度条 + 归档网格），
 * 结束时删除该记录（同时删除磁盘文件），不触碰既有收藏/定时任务。
 *
 * 用法：node tests/ui_check.mjs --base http://127.0.0.1:8973 --out /tmp/qa-v2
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
const BASE = (args.get('base') || 'http://127.0.0.1:8973').replace(/\/$/, '');
const OUT = args.get('out') || '/tmp/qa-v2';
const PORT = Number(args.get('port') || 9334);
const CHROME = args.get('chrome') || '/usr/bin/chromium';
const ROUTES = ['gallery', 'favorites', 'downloads', 'schedules', 'settings'];
const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 }
];
const BASE_HOST = new URL(BASE).host;
const ALLOWED_IMAGE_HOSTS = ['upload-bbs.miyoushe.com', 'upload-bbs.mihoyo.com'];

fs.mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------------ */
/* 最小 CDP 客户端                                                      */
/* ------------------------------------------------------------------ */
class CDP {
  constructor(ws) {
    this.ws = ws;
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

  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error('CDP timeout: ' + method));
        }
      }, 30000);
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

async function launchChrome() {
  const profile = fs.mkdtempSync('/tmp/qa-v2-chrome-');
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
  return new CDP(ws);
}

/* ------------------------------------------------------------------ */
/* 事件采集                                                             */
/* ------------------------------------------------------------------ */
const bucket = { errors: [], warnings: [], failed: [], requests: [], feeds: [] };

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
  if (ALLOWED_IMAGE_HOSTS.indexOf(name) >= 0) return true;
  return name.endsWith('.miyoushe.com') || name.endsWith('.mihoyo.com');
}

function isImageHost(host) {
  const name = host.split(':')[0];
  return ALLOWED_IMAGE_HOSTS.indexOf(name) >= 0 ||
    name.endsWith('.miyoushe.com') ||
    name.endsWith('.mihoyo.com');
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
    bucket.failed.push(text + ' [' + (params.type || '?') + ']');
  });
  cdp.on('Network.requestWillBeSent', (params) => {
    const url = (params.request && params.request.url) || '';
    if (!url || url.indexOf('data:') === 0 || url.indexOf('blob:') === 0) return;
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
    cards: document.querySelectorAll('.photo-card').length,
    images: imgs,
    imagesLoaded: imgs.filter((i) => i.complete && i.w > 0).length,
    imagesFailed: imgs
      .filter((i) => i.complete && i.w === 0 && i.src)
      .map((i) => i.src)
      .slice(0, 5),
    emptyStates: document.querySelectorAll('.state').length,
    emptyText: text('.state__title'),
    taskEmpty: text('.task-empty'),
    forms: document.querySelectorAll('form').length,
    inputs: document.querySelectorAll('input, select, textarea').length,
    selects: document.querySelectorAll('select').length,
    timeInputs: document.querySelectorAll('input[type=time]').length,
    radios: document.querySelectorAll('input[type=radio]').length,
    buttons: document.querySelectorAll('button').length,
    taskRows: document.querySelectorAll('.task').length,
    progressBars: document.querySelectorAll('.task__bar').length,
    archiveCards: document.querySelectorAll('.archive-card').length,
    scheduleRows: document.querySelectorAll('.sch-row').length,
    stats: Array.prototype.slice
      .call(document.querySelectorAll('.stat__num'))
      .map((el) => (el.textContent || '').trim()),
    countsActive: activeCounts,
    gameRow: scrollBox(document.querySelector('#gameTabs')),
    kindRow: scrollBox(document.querySelector('#kindTabs')),
    filterScroll: scrollBox(document.querySelector('.filter-scroll')),
    boot: !!document.querySelector('.boot'),
    skeletons: document.querySelectorAll('.sk-card').length,
    loadingText: /载入/.test((document.querySelector('#page') || document.body).innerText || ''),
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

async function evaluate(cdp, fn, ...params) {
  evalSeq += 1;
  const expression = '(' + fn.toString() + ')(' + params.map((p) => JSON.stringify(p)).join(',') + ')';
  const raw = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true
  });
  if (raw.exceptionDetails) {
    throw new Error('页面执行异常: ' + JSON.stringify(raw.exceptionDetails).slice(0, 300));
  }
  return raw.result.value;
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
  await cdp.send('Page.navigate', { url });
  await loaded;
  await sleep(500);
}

async function waitForReady(cdp, route) {
  const deadline = Date.now() + 20000;
  let metrics = null;
  while (Date.now() < deadline) {
    metrics = await evaluate(cdp, pageMetrics);
    const shellReady =
      !metrics.boot &&
      metrics.page &&
      metrics.page.h > 0 &&
      metrics.skeletons === 0 &&
      metrics.loadingText === false;
    if (shellReady) {
      if (route === 'gallery') {
        // 等首屏图片：至少 1 张解码成功
        if (metrics.cards > 0 && metrics.imagesLoaded > 0) return metrics;
      } else if (route === 'settings') {
        // 等配置/统计回填（stat 数字不再是占位破折号）
        if (metrics.stats.length >= 4 && metrics.stats.every((value) => value !== '—')) return metrics;
      } else if (route === 'favorites') {
        if (metrics.cards > 0 || metrics.emptyStates > 0) return metrics;
      } else if (route === 'downloads') {
        if (metrics.taskRows > 0 || metrics.taskEmpty !== '载入任务…') return metrics;
      } else if (route === 'schedules') {
        if (metrics.scheduleRows > 0 || metrics.emptyStates > 0) return metrics;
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
  console.log('[' + flag + '] ' + name + (detail ? ' :: ' + String(detail).slice(0, 220) : ''));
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
      problems.push('图片不是直连源站: ' + foreign.slice(0, 3).map((i) => i.src).join(', '));
    }
    const direct = loaded.filter((i) => ALLOWED_IMAGE_HOSTS.indexOf(hostOf(i.src).split(':')[0]) >= 0);
    if (!direct.length) problems.push('没有直接来自 upload-bbs.miyoushe.com 的图片');
    if ((metrics.countsActive || []).join('') !== '全部') {
      problems.push('数量选择默认不是「全部」: ' + (metrics.countsActive || []).join(','));
    }
  }
  if (route === 'favorites' && metrics.cards < 1 && metrics.emptyStates < 1) {
    problems.push('收藏页既无卡片也无空状态');
  }
  if (route === 'downloads') {
    if (metrics.selects < 2) problems.push('下载页缺少游戏/来源下拉');
    if (metrics.forms < 1 && metrics.buttons < 1) problems.push('下载页缺少表单');
    if (metrics.taskRows < 1) problems.push('下载页没有任务行');
    if (metrics.progressBars < 1) problems.push('下载页没有进度条');
    if (metrics.archiveCards < 1) problems.push('下载页归档网格为空');
  }
  if (route === 'schedules') {
    if (metrics.forms < 1) problems.push('定时任务页缺少新增表单');
    if (metrics.timeInputs < 1) problems.push('定时任务页缺少时间输入');
    if (metrics.scheduleRows < 1 && metrics.emptyStates < 1) {
      problems.push('定时任务页既无列表行也无空状态');
    }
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
  return { route, viewport, file, metrics, hold, errors, warnings, failed, external, problems: judged.problems };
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

async function interactionChecks(cdp) {
  // ---- 1) 数量「全部」：请求不带 count，张数与 feed 一致 ----
  resetBucket();
  await setViewport(cdp, 1440, 900);
  await navigate(cdp, 'gallery', 'count');
  await waitForReady(cdp, 'gallery');
  const baseFeed = await fetchJson(
    BASE + '/api/feed?game=' + encodeURIComponent('原神') + '&kind=' + encodeURIComponent('热门')
  );
  const allImages = ((baseFeed.body && baseFeed.body.images) || []).length;
  const before = bucket.feeds.length;
  await evaluate(cdp, function clickAll() {
    const btn = document.querySelector('.counts__btn[data-count="all"]');
    if (btn) btn.click();
    return !!btn;
  });
  const feedUrl = await waitFeedRequest(cdp, before, 12000);
  await sleep(1800);
  const metrics = await evaluate(cdp, pageMetrics);
  const parsed = feedUrl ? new URL(feedUrl) : null;
  check(
    '「全部」时 /api/feed 请求不带 count 参数',
    !!parsed && !parsed.searchParams.has('count'),
    feedUrl || '(未捕获到 feed 请求)'
  );
  check(
    '「全部」时页面张数与 feed images 数一致（' + metrics.cards + ' / ' + allImages + '）',
    metrics.cards === allImages && allImages > 24,
    'cards=' + metrics.cards + ' feed.images=' + allImages
  );

  // ---- 2) 灯箱（1440）----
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
  check('灯箱图片为原图（直连源站，与卡片 URL 一致）', lbSrc && lbSrc === cardSrc, lbSrc.slice(0, 120));
  check('灯箱图片已解码（naturalWidth>0）', !!(lb.img && lb.img.w > 0), 'naturalWidth=' + (lb.img ? lb.img.w : 0));
  check('灯箱含标题 / 计数 / 原图链接', !!lb.title && /\d+\s*\/\s*\d+/.test(lb.counter || '') && !!lb.openHref, JSON.stringify({ title: lb.title, counter: lb.counter }));
  check('灯箱打开时锁住 .scroll-area', lbState.scrollLocked === true, String(lbState.scrollLocked));
  const lbFile = await screenshot(cdp, 'lightbox-1440x900');

  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
  await sleep(1200);
  const afterNext = await evaluate(cdp, pageMetrics);
  check(
    '按 → 切换到下一张',
    !!afterNext.lightbox && afterNext.lightbox.img && afterNext.lightbox.img.src !== lbSrc,
    (afterNext.lightbox && afterNext.lightbox.img && afterNext.lightbox.img.src || '').slice(0, 100)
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

  // ---- 3) 390 抽屉 + 筛选行横向滚动 ----
  await setViewport(cdp, 390, 844);
  await navigate(cdp, 'gallery', 'drawer');
  await waitForReady(cdp, 'gallery');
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
    openDrawer.drawer.items === 5;
  const drawerFile = await screenshot(cdp, 'drawer-open-390x844');
  check('390 菜单按钮打开抽屉（全屏 + 5 个导航项）', drawerOpenOk, JSON.stringify(openDrawer.drawer));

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

  // 抽屉内导航跳转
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

  // 筛选行横向滚动（内容区可滚，页面不溢出）；用 360px 最小手机宽度施压
  await setViewport(cdp, 360, 800);
  await navigate(cdp, 'gallery', 'filterrow');
  await waitForReady(cdp, 'gallery');
  const filterScroll = await evaluate(cdp, function scrollRows() {
    const before = {
      game: (function () { const el = document.querySelector('#gameTabs'); return el ? { scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, scrollLeft: el.scrollLeft } : null; })(),
      kind: (function () { const el = document.querySelector('#kindTabs'); return el ? { scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, scrollLeft: el.scrollLeft } : null; })()
    };
    const kind = document.querySelector('#kindTabs');
    if (kind) kind.scrollLeft = 9999;
    const game = document.querySelector('#gameTabs');
    if (game) game.scrollLeft = 9999;
    return {
      before,
      after: {
        game: game ? game.scrollLeft : null,
        kind: kind ? kind.scrollLeft : null
      },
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

  // ---- 4) 设置页切换 image_mode：proxy 模式图片走 /api/image 流式 ----
  await setViewport(cdp, 1440, 900);
  await navigate(cdp, 'settings', 'mode');
  await waitForReady(cdp, 'settings');
  const configBefore = (await fetchJson(BASE + '/api/config')).body;
  await evaluate(cdp, function pickProxy() {
    const radio = document.querySelector('input[name="imageMode"][value="proxy"]');
    if (radio) radio.click();
    const save = document.getElementById('cfgSave');
    if (save) save.click();
    return !!radio && !!save;
  });
  await sleep(1500);
  const configProxy = (await fetchJson(BASE + '/api/config')).body;
  check(
    '设置页切到 Proxy 后 /api/config.image_mode=proxy',
    configProxy && configProxy.image_mode === 'proxy',
    JSON.stringify({ image_mode: configProxy && configProxy.image_mode })
  );
  await navigate(cdp, 'gallery', 'proxymode');
  await waitForReady(cdp, 'gallery');
  const proxyMetrics = await evaluate(cdp, pageMetrics);
  const proxyImages = (proxyMetrics.images || []).filter(
    (image) => image.complete && image.w > 0 && image.src
  );
  const viaProxy = proxyImages.filter((image) => image.src.indexOf('/api/image?url=') >= 0);
  check(
    'Proxy 模式下列表图片走 /api/image 且能解码',
    proxyMetrics.cards > 0 && viaProxy.length > 0 && viaProxy.length === proxyImages.length,
    'proxy=' + viaProxy.length + ' loaded=' + proxyImages.length + ' first=' + (viaProxy[0] ? viaProxy[0].src.slice(0, 120) : '')
  );
  await screenshot(cdp, 'gallery-proxy-1440x900');

  await navigate(cdp, 'settings', 'modeback');
  await waitForReady(cdp, 'settings');
  await evaluate(cdp, function pickDirect() {
    const radio = document.querySelector('input[name="imageMode"][value="direct"]');
    if (radio) radio.click();
    const save = document.getElementById('cfgSave');
    if (save) save.click();
    return !!radio && !!save;
  });
  await sleep(1500);
  const configRestored = (await fetchJson(BASE + '/api/config')).body;
  const sameConfig =
    configBefore &&
    configRestored &&
    ['proxy', 'timeout', 'cache_ttl', 'concurrency', 'image_mode'].every(
      (key) => String(configBefore[key]) === String(configRestored[key])
    );
  check(
    '设置页切回 Direct 后配置与验收前一致',
    sameConfig,
    JSON.stringify({ before: configBefore, after: configRestored })
  );

  return { lightboxFile: lbFile, drawerFile };
}

/* ------------------------------------------------------------------ */
/* 真实数据准备（下载页进度条/归档）                                     */
/* ------------------------------------------------------------------ */
async function prepareDownload() {
  const feed = await fetchJson(
    BASE + '/api/feed?game=' + encodeURIComponent('原神') + '&kind=' + encodeURIComponent('热门') + '&count=1'
  );
  const images = (feed.body && feed.body.images) || [];
  if (!images.length) return { ok: false, detail: 'feed 没有图片' };
  const image = images[0];
  const created = await fetchJson(BASE + '/api/download', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      image_url: image.url,
      game: '原神',
      kind: '热门',
      post_id: image.post_id,
      title: 'QA UI 验收样张',
      author: image.author
    })
  });
  if (created.status !== 202) return { ok: false, detail: 'POST /api/download -> ' + created.status };
  const taskId = created.body.task_id;
  const deadline = Date.now() + 90000;
  let task = null;
  while (Date.now() < deadline) {
    const current = await fetchJson(BASE + '/api/tasks/' + taskId);
    task = current.body;
    if (task && (task.status === 'done' || task.status === 'error')) break;
    await sleep(400);
  }
  if (!task || task.status !== 'done') return { ok: false, detail: '下载任务未完成: ' + JSON.stringify(task) };
  const listing = await fetchJson(BASE + '/api/downloads?limit=50');
  const items = (listing.body && listing.body.items) || [];
  const record = items.find((item) => item.image_url === image.url);
  return {
    ok: !!record,
    detail: 'task=' + taskId + ' status=' + task.status,
    downloadId: record ? record.id : null,
    imageUrl: image.url
  };
}

async function restoreImageMode(original) {
  if (!original || !original.image_mode) return;
  const current = (await fetchJson(BASE + '/api/config')).body;
  if (current && current.image_mode === original.image_mode) return;
  const restored = await fetchJson(BASE + '/api/config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ image_mode: original.image_mode })
  });
  console.log('恢复 image_mode=' + original.image_mode + ' -> HTTP ' + restored.status);
}

async function cleanupDownload(downloadId) {
  if (!downloadId) return;
  const deleted = await fetchJson(BASE + '/api/downloads/' + downloadId, { method: 'DELETE' });
  console.log('清理下载记录 #' + downloadId + ' -> HTTP ' + deleted.status);
}

/* ------------------------------------------------------------------ */
/* main                                                                */
/* ------------------------------------------------------------------ */
async function main() {
  const prepared = await prepareDownload();
  check('准备下载页真实数据（单图任务到 done）', prepared.ok, prepared.detail);
  const configBeforeRun = (await fetchJson(BASE + '/api/config')).body;

  const { child } = await launchChrome();
  const cdp = await openPage();
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  await cdp.send('Network.enable');
  await cdp.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }]
  });
  attachHandlers(cdp);

  const pages = [];
  let interactions = null;
  try {
    for (const viewport of VIEWPORTS) {
      for (const route of ROUTES) {
        pages.push(await capturePage(cdp, route, viewport));
      }
    }
    interactions = await interactionChecks(cdp);
  } finally {
    // 兜底：任何异常都不能把线上服务留在 proxy 模式 / 留下测试下载记录
    try {
      await restoreImageMode(configBeforeRun);
    } catch (error) {
      console.error('恢复 image_mode 失败：', error.message);
    }
    try {
      await cdp.send('Browser.close');
    } catch {
      /* ignore */
    }
    child.kill('SIGKILL');
    await cleanupDownload(prepared.downloadId);
  }

  const failed = CHECKS.filter((item) => !item.ok);
  const report = {
    base: BASE,
    out: OUT,
    generatedAt: new Date().toISOString(),
    total: CHECKS.length,
    failed: failed.length,
    checks: CHECKS,
    pages: pages.map((page) => ({
      route: page.route,
      viewport: page.viewport.width + 'x' + page.viewport.height,
      file: page.file,
      problems: page.problems,
      errors: page.errors,
      warnings: page.warnings,
      failedRequests: page.failed,
      external: page.external,
      metrics: {
        scrollWidth: page.metrics.scrollWidth,
        innerWidth: page.metrics.innerWidth,
        scrollY: page.metrics.scrollY,
        cards: page.metrics.cards,
        imagesLoaded: page.metrics.imagesLoaded,
        images: page.metrics.images.length,
        emptyStates: page.metrics.emptyStates,
        taskRows: page.metrics.taskRows,
        progressBars: page.metrics.progressBars,
        archiveCards: page.metrics.archiveCards,
        scheduleRows: page.metrics.scheduleRows,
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
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('ui_check 失败：', error);
  process.exit(2);
});
