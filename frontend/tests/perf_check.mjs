#!/usr/bin/env node
/**
 * 性能验收脚本（perf_check）—— 按 _plan/sections/20-smoothness.md §1 的预算表实测，
 * 对应 §5.1 的 P1–P8 断言组；所有阈值集中在下面的 BUDGETS 常量里，便于一处调整。
 *
 * 采集项（编号与预算表一致）：
 *   B1  滚动帧率：页内 rAF 采样（默认 5s，驱动 .scroll-area 滚动）→ mean / p95 / 慢帧数
 *   B2  长任务：首屏后观察窗口（默认 10s）内 >200ms 条数、>50ms 条数
 *   B4  CLS：首屏窗口 + 交互后窗口（用页内 performance.mark 分段累加 layout-shift）
 *   B5  LCP：本地 mock 阈值（1200ms；4G 的 2500ms 留给手工 Lighthouse）
 *   B6  DOM 节点数：首屏 / 加载更多一次之后 + 单屏已挂载 PostCard 数 + backdrop-filter 元素数诊断
 *   B7  首屏图片字节：前 12 张合计 / 单张缩略图字节 / 缩略策略命中 / 灯箱原图字节
 *   B12 泄漏探针：连开连关灯箱 20 次 → ghost 元素、getAnimations()（轮询等待归零，最多 2000ms，
 *       超时仍未归零才算残留）、window.__cosCleanupProbe 计数增长
 *   B13 reduced-motion：Emulation.setEmulatedMedia 切 reduce 后 → 无 transform/opacity 运行动画 + 功能可用
 *
 * 用法：
 *   node tests/perf_check.mjs --base http://127.0.0.1:4173 --out tests/perf-out
 *   node tests/perf_check.mjs --base http://127.0.0.1:4173 --perf --budget loose
 *   node tests/perf_check.mjs --help
 *
 * 退出码：0 = 全部达标（skipped 不算失败）；1 = 有指标不达标；2 = 脚本 / 环境异常。
 *
 * 与 tests/ui_check.mjs 的关系：CDP 客户端、参数解析、evaluate 超时重试、日志与退出码风格
 * 都沿用 ui_check.mjs 的写法（此处复制一份：ui_check.mjs 是顶层脚本、无法被 import，
 * 且本任务不允许改它）。本脚本不截图、不写 ui_check 的 report.json / 截图基线。
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/* ------------------------------------------------------------------ */
/* 阈值（20-smoothness §1 目标值；strict 为验收档，loose 为放宽档）      */
/* ------------------------------------------------------------------ */
const BUDGETS = {
  strict: {
    // B1 滚动帧率：连续滚动 5s，均值 ≥ 55fps，慢帧（<50fps）≤ 2 帧
    rafMeanFpsMin: 55,
    rafSlowFps: 50,
    rafSlowFramesMax: 2,
    // B2 长任务：首屏后 10s 内无 > 200ms 的任务；> 50ms 的任务 ≤ 3 个
    longTaskMaxMs: 200,
    longTaskOver50Max: 3,
    // B4 CLS：首屏 < 0.1；切源 / 加载更多等交互后 < 0.05
    clsFirstScreenMax: 0.1,
    clsInteractionMax: 0.05,
    // B5 LCP：本地 mock（无 RTT）< 1200ms
    lcpLocalMaxMs: 1200,
    // B6 DOM 节点数：< 6000（窗口化后应 < 2000）；单屏已挂载 PostCard ≤ 24
    domNodesMax: 6000,
    domNodesWindowedMax: 2000,
    postCardsPerScreenMax: 24,
    // B7 单图体积：首屏 12 张合计 ≤ 1MB；640w 缩略 ≤ 80KB；400w 缩略 ≤ 45KB；灯箱原图 ≤ 2.5MB
    firstScreenImageBytesMax: 1024 * 1024,
    thumbBytesMax640: 80 * 1024,
    thumbBytesMax400: 45 * 1024,
    lightboxImageBytesMax: 2.5 * 1024 * 1024,
    // B12 泄漏：连开连关 20 次，ghost = 0、动画数 = 0、清理探针计数不增长
    leakCycles: 20,
    ghostMax: 0,
    leakAnimationsMax: 0,
    runningTransformAnimsMax: 0,
    probeGrowthMax: 0,
    // B13 reduced-motion：无 transform / opacity 运行动画
    reducedMotionAnimsMax: 0
  },
  loose: {
    rafMeanFpsMin: 45,
    rafSlowFps: 50,
    rafSlowFramesMax: 6,
    longTaskMaxMs: 320,
    longTaskOver50Max: 8,
    clsFirstScreenMax: 0.2,
    clsInteractionMax: 0.1,
    lcpLocalMaxMs: 2000,
    domNodesMax: 9000,
    domNodesWindowedMax: 3000,
    postCardsPerScreenMax: 36,
    firstScreenImageBytesMax: 2 * 1024 * 1024,
    thumbBytesMax640: 160 * 1024,
    thumbBytesMax400: 90 * 1024,
    lightboxImageBytesMax: 4 * 1024 * 1024,
    leakCycles: 20,
    ghostMax: 0,
    leakAnimationsMax: 2,
    runningTransformAnimsMax: 2,
    probeGrowthMax: 2,
    reducedMotionAnimsMax: 2
  }
};

/* ------------------------------------------------------------------ */
/* 参数解析（支持 --key value 与布尔 --flag 两种写法；ui_check 只支持前者）*/
/* ------------------------------------------------------------------ */
function parseArgs(argv) {
  const map = new Map();
  for (let i = 2; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      map.set(key, 'true');
    } else {
      map.set(key, next);
      i += 1;
    }
  }
  return map;
}

function helpText() {
  return [
    '性能验收 perf_check —— chromium headless + CDP，按 20-smoothness §1 预算实测',
    '',
    '用法：',
    '  node tests/perf_check.mjs --base http://127.0.0.1:4173 --out tests/perf-out',
    '  node tests/perf_check.mjs --base http://127.0.0.1:4173 --perf --budget loose',
    '',
    '参数：',
    '  --base <url>              被测站点（默认 http://127.0.0.1:4173；须是能出图的 preview 或 dev 服务）',
    '  --out <dir>               输出目录（默认 tests/perf-out），写入 perf-<时间戳>.json',
    '  --budget strict|loose     阈值档位（默认 strict = 20-smoothness §1 目标值；loose = 放宽档）',
    '  --perf                    显式声明「按性能预算断言」（本脚本默认即开启；保留以兼容 ui_check --perf 的调用习惯）',
    '  --report-only             只采集与报告，不做阈值判定（退出码恒 0）',
    '  --port <n>                chromium 远程调试端口（默认 9337，与 ui_check 的 9334 错开）',
    '  --chrome <path>           chromium 可执行文件（默认 /usr/bin/chromium）',
    '  --longtask-window <ms>    B2 长任务观察窗口（默认 10000）',
    '  --raf-ms <ms>             B1 帧率采样时长（默认 5000）',
    '  --leak-cycles <n>         B12 连开连关灯箱次数（默认 20）',
    '  --anim-settle <ms>        B12 等待 getAnimations() 归零的最长时间（默认 2000，超时才算残留）',
    '  --step-timeout <ms>       单步 CDP 超时（默认 120000）',
    '  --skip-mobile             跳过 390x844 与 reduced-motion 会话（调试用，会少若干断言）',
    '  --help                    打印本帮助',
    '',
    '前置（本地联调示例）：',
    '  node tests/mock-api.mjs --port 8974',
    '  API_TARGET=http://127.0.0.1:8974 pnpm preview --port 4173',
    '',
    '退出码：0 全部达标（skipped 不算失败）/ 1 有指标不达标 / 2 脚本或环境异常'
  ].join(String.fromCharCode(10));
}

const args = parseArgs(process.argv);
if (args.has('help') || process.argv.includes('-h')) {
  console.log(helpText());
  process.exit(0);
}

const BASE = (args.get('base') || 'http://127.0.0.1:4173').replace(/\/$/, '');
const OUT = path.resolve(args.get('out') || path.join(process.cwd(), 'tests', 'perf-out'));
const PORT = Number(args.get('port') || 9337);
const CHROME = args.get('chrome') || '/usr/bin/chromium';
const BUDGET_NAME = String(args.get('budget') || 'strict');
const BUDGET = BUDGETS[BUDGET_NAME];
const REPORT_ONLY = args.has('report-only');
const SKIP_MOBILE = args.has('skip-mobile');
const LONG_TASK_WINDOW = Number(args.get('longtask-window') || 10000);
const RAF_SAMPLE_MS = Number(args.get('raf-ms') || 5000);
const STEP_TIMEOUT = Number(args.get('step-timeout') || 120000);
const LEAK_CYCLES = Number(args.get('leak-cycles') || BUDGET.leakCycles);
// B12 动画归零等待：连开连关结束后，灯箱关闭过渡（.lightbox opacity 180ms + visibility delay、
// .lb__shell transform 260ms）还在跑，低帧率机器上需要 1.2–2.0s 才自然归零；
// 固定 350ms 静置会把这段尾巴误判成残留，故改成轮询等待，最多等 ANIM_SETTLE_MAX_MS。
const ANIM_SETTLE_MAX_MS = Number(args.get('anim-settle') || 2000);
/** 轮询间隔：100ms 一次 getAnimations()，避免给页面本身增加负担 */
const ANIM_SETTLE_POLL_MS = 100;
const VIEWPORT_DESKTOP = { width: 1440, height: 900 };
const VIEWPORT_MOBILE = { width: 390, height: 844 };
const BASE_ORIGIN = new URL(BASE).origin;
const BASE_HOST = new URL(BASE).hostname.toLowerCase();
/** 首屏图片字节记账的张数（B7「首屏 12 张合计 ≤ 1MB」） */
const FIRST_SCREEN_IMAGE_COUNT = 12;

if (!BUDGET) {
  console.error('[错误] 未知 --budget：' + BUDGET_NAME + '（只支持 strict | loose）');
  process.exit(2);
}

fs.mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------------ */
/* 最小 CDP 客户端（沿用 ui_check.mjs:63-107 的写法）                    */
/* ------------------------------------------------------------------ */
class CDP {
  constructor(ws, stepTimeout) {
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

async function fetchJson(url) {
  const response = await fetch(url);
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: response.status, body };
}

async function launchChrome(profileDir, port) {
  const child = spawn(
    CHROME,
    [
      '--headless',
      '--remote-debugging-port=' + port,
      '--user-data-dir=' + profileDir,
      '--no-first-run',
      '--no-default-browser-check',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--hide-scrollbars',
      '--force-device-scale-factor=1',
      '--window-size=1440,900',
      'about:blank'
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );
  // 保留 stderr 尾部：target 创建失败时把浏览器日志一起报出来（否则只有一句 Invalid URL）
  child.stderr.on('data', (chunk) => {
    chromeStderrTail = (chromeStderrTail + String(chunk)).slice(-4000);
  });
  // 本机内存紧张（约 1GB 可用）+ 并行跑别的 chromium 时，启动可能慢到 20s 以上，放宽到 30s
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try {
      const version = await fetchJson('http://127.0.0.1:' + port + '/json/version');
      return { child, port, version: version.body };
    } catch {
      await sleep(250);
    }
  }
  child.kill('SIGKILL');
  throw new Error(
    'chromium 未能在 30s 内启动调试端口 ' + port + '；stderr 尾部：' + String(chromeStderrTail).slice(-400)
  );
}

/** 等调试端口彻底释放（上一个会话的 chromium 退出后端口可能还占着） */
async function waitPortFree(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fetchJson('http://127.0.0.1:' + port + '/json/version');
    } catch {
      return true;
    }
    await sleep(300);
  }
  return false;
}

/** 起一个会话（chromium + page target），失败重试 3 次 */
async function launchSession(profileDir, port) {
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await waitPortFree(port, 12000);
    try {
      const session = await launchChrome(profileDir, port);
      const cdp = await openPage(port);
      return { session, cdp };
    } catch (error) {
      lastError = error;
      console.log('[warn] 会话启动失败（第 ' + (attempt + 1) + '/3 次）：' + error.message);
      await sleep(2000);
    }
  }
  throw lastError;
}

async function openPage(port) {
  // 机器负载高时 /json/new 偶发返回无 webSocketDebuggerUrl 的 body（或直接报错），
  // 重试 5 次，仍失败再从 /json/list 里挑一个 about:blank 的 page target 兜底
  let wsUrl = '';
  let lastRaw = '';
  for (let attempt = 0; attempt < 5 && !wsUrl; attempt += 1) {
    try {
      const response = await fetchJson('http://127.0.0.1:' + port + '/json/new?about:blank', {
        method: 'PUT'
      });
      lastRaw = typeof response.body === 'string' ? response.body : JSON.stringify(response.body);
      const url =
        response.body && typeof response.body === 'object' ? response.body.webSocketDebuggerUrl : '';
      if (url && url.indexOf('ws://') === 0) wsUrl = url;
    } catch (error) {
      lastRaw = String(error && error.message);
    }
    if (!wsUrl) await sleep(400);
  }
  if (!wsUrl) {
    try {
      const list = await fetchJson('http://127.0.0.1:' + port + '/json/list');
      const pages = (Array.isArray(list.body) ? list.body : []).filter(
        (item) => item.type === 'page' && item.webSocketDebuggerUrl
      );
      if (pages.length) wsUrl = pages[pages.length - 1].webSocketDebuggerUrl;
    } catch (error) {
      /* 兜底也失败，走下面的报错 */
    }
  }
  if (!wsUrl) {
    throw new Error(
      '无法创建 page target：' + String(lastRaw).slice(0, 300) +
        '；chromium stderr 尾部：' + String(chromeStderrTail).slice(-500)
    );
  }
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  return new CDP(ws, STEP_TIMEOUT);
}

/** 采集桶：JS 错误 / 失败请求（性能脚本只做诊断，不判失败） */
const bucket = { errors: [], failed: [] };
/** chromium 的 stderr 尾部（失败时拼进报错） */
let chromeStderrTail = '';
const diagnostics = [];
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

function setStage(name) {
  stage = name;
  const chrome = chromiumRss();
  console.log(
    '[stage] ' + name +
      ' (+' + Math.round((Date.now() - STARTED) / 1000) + 's, available=' + memAvailableMB() +
      'MB, chromium=' + (chrome ? chrome.rssMB + 'MB/' + chrome.processes + 'proc' : 'n/a') + ')'
  );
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
    if (params.type !== 'error') return;
    const text = (params.args || []).map((arg) => (arg && (arg.value !== undefined ? String(arg.value) : arg.description || '')) || '').join(' ');
    bucket.errors.push('console.error: ' + text);
  });
  cdp.on('Network.loadingFailed', (params) => {
    if (params.canceled) return;
    const text = String(params.errorText || 'failed');
    if (text.indexOf('ERR_ABORTED') >= 0) return;
    bucket.failed.push(text + ' [' + (params.type || '?') + ']');
  });
}

/** 图片 / 资源响应记账：requestId → { url, type, bytes } */
const responses = new Map();
function attachNetworkAccounting(cdp) {
  cdp.on('Network.responseReceived', (params) => {
    const response = params.response || {};
    responses.set(params.requestId, {
      url: response.url || '',
      type: params.type || '',
      status: response.status || 0,
      mimeType: response.mimeType || '',
      fromDiskCache: !!response.fromDiskCache,
      fromServiceWorker: !!response.fromServiceWorker,
      bytes: 0
    });
  });
  cdp.on('Network.loadingFinished', (params) => {
    const entry = responses.get(params.requestId);
    if (!entry) return;
    entry.bytes = Number(params.encodedDataLength) || 0;
    entry.decodedBytes = Number(params.decodedBodyLength) || 0;
  });
}

/** 某 URL 的一次网络字节数（取不到返回 null：来自缓存 / 未走网络） */
function bytesForUrl(url) {
  if (!url) return null;
  let found = null;
  for (const entry of responses.values()) {
    if (entry.url !== url) continue;
    if (!entry.bytes) continue;
    if (found === null || entry.bytes > found) found = entry.bytes;
  }
  return found;
}

/* ------------------------------------------------------------------ */
/* 页面工具（沿用 ui_check.mjs:481-724 的 evaluate / navigate 风格）     */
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

/** 超时诊断：pageAlive / 截图 / 堆用量（同 ui_check.locate 的 diagnose 精简版） */
async function diagnose(cdp, label) {
  const record = {
    label,
    stage,
    at: new Date().toISOString(),
    nodeRssMB: Math.round(process.memoryUsage().rss / 1048576),
    chromium: chromiumRss()
  };
  try {
    const out = await withTimeout(
      cdp.send('Runtime.evaluate', {
        expression: 'JSON.stringify({now:Math.round(performance.now()),nodes:document.querySelectorAll(\'*\').length,imgs:document.images.length})',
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
    const heap = await withTimeout(
      cdp.send('Runtime.getHeapUsage', {}), 9000, 'diag-heap');
    record.jsHeapMB = Math.round((heap.usedSize || 0) / 1048576);
  } catch (error) {
    record.jsHeap = 'FAIL: ' + error.message;
  }
  console.log('[diag] ' + JSON.stringify(record));
  diagnostics.push(record);
  return record;
}

async function evaluate(cdp, fn, ...params) {
  evalSeq += 1;
  const expression = '(' + fn.toString() + ')(' + params.map((p) => JSON.stringify(p)).join(',') + ')';
  let lastError = null;
  for (let attempt = 0; attempt <= 2; attempt += 1) {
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
      if (attempt >= 2) break;
      console.log(
        '[warn] Runtime.evaluate 超时（stage=' + stage + '，' + (attempt + 1) + '/2 次重试）'
      );
      await diagnose(cdp, 'evaluate-timeout');
      await sleep(1500 * (attempt + 1));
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

async function pressKey(cdp, key, code, virtualKey) {
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key,
    code,
    windowsVirtualKeyCode: virtualKey
  });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key,
    code,
    windowsVirtualKeyCode: virtualKey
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
    console.log('[warn] Page.navigate 超时（' + route + '），诊断后重试');
    await diagnose(cdp, 'navigate-timeout');
    await cdp.send('Page.stopLoading', {}, 15000).catch(() => {});
    await sleep(1500);
    await cdp.send('Page.navigate', { url: url + '&retry=1' }, 60000);
  }
  await loaded;
  await sleep(400);
}

/** 等首屏就绪：骨架消失 + 有卡片 + 有图解码完成（与 ui_check.waitForReady 同口径，但更快收敛） */
async function waitForReady(cdp, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let metrics = null;
  while (Date.now() < deadline) {
    try {
      metrics = await evaluate(cdp, pageMetrics);
    } catch {
      await sleep(400);
      continue;
    }
    const shellReady = !metrics.boot && metrics.skeletons === 0 && metrics.imagesLoaded > 0 && metrics.postCards > 0;
    if (shellReady) return metrics;
    await sleep(250);
  }
  return metrics || (await evaluate(cdp, pageMetrics));
}

/* ------------------------------------------------------------------ */
/* 页面内函数（序列化后注入，不能引用 Node 变量）                        */
/* ------------------------------------------------------------------ */
function pageMetrics() {
  const area = document.querySelector('.scroll-area');
  const imgs = Array.prototype.slice.call(document.querySelectorAll("#feedGrid img, .photo-card img"));
  const loaded = imgs.filter((img) => img.complete && img.naturalWidth > 0);
  return {
    hash: location.hash,
    boot: !!document.querySelector('.boot'),
    skeletons: document.querySelectorAll('.sk-card').length,
    postCards: document.querySelectorAll('.post-card').length,
    photoCards: document.querySelectorAll('.photo-card').length,
    imagesLoaded: loaded.length,
    images: imgs.length,
    canScroll: area ? Math.max(0, area.scrollHeight - area.clientHeight) : 0,
    hasScrollArea: !!area,
    hasFeedGrid: !!document.querySelector('#feedGrid')
  };
}

/** 性能采样探针：Page.addScriptToEvaluateOnNewDocument 注入，保证首屏即采 */
function installPerfProbe() {
  const perf = (window.__perf = window.__perf || {});
  perf.version = 1;
  perf.longtasks = [];
  perf.shifts = [];
  perf.lcp = 0;
  perf.lcpEntries = [];
  perf.fcp = 0;
  perf.marks = {};
  perf.supported = { longtask: false, layoutShift: false, lcp: false, paint: false };
  try {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        perf.longtasks.push({ start: Math.round(entry.startTime), dur: Math.round(entry.duration) });
      }
    });
    observer.observe({ type: 'longtask', buffered: true });
    perf.supported.longtask = true;
  } catch (error) {
    perf.supported.longtask = false;
  }
  try {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.hadRecentInput) continue;
        perf.shifts.push({ t: Math.round(entry.startTime), v: entry.value });
      }
    });
    observer.observe({ type: 'layout-shift', buffered: true });
    perf.supported.layoutShift = true;
  } catch (error) {
    perf.supported.layoutShift = false;
  }
  try {
    const observer = new PerformanceObserver((list) => {
      const entries = list.getEntries();
      const last = entries[entries.length - 1];
      if (last) {
        perf.lcp = Math.round(last.startTime);
        perf.lcpEntries.push({
          t: Math.round(last.startTime),
          size: Math.round(last.size || 0),
          tag: (last.element && last.element.tagName) || '',
          url: String(last.url || '').slice(0, 200)
        });
      }
    });
    observer.observe({ type: 'largest-contentful-paint', buffered: true });
    perf.supported.lcp = true;
  } catch (error) {
    perf.supported.lcp = false;
  }
  try {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.name === 'first-contentful-paint') perf.fcp = Math.round(entry.startTime);
      }
    });
    observer.observe({ type: 'paint', buffered: true });
    perf.supported.paint = true;
  } catch (error) {
    perf.supported.paint = false;
  }
  perf.mark = function mark(name) {
    const point = {
      name,
      t: Math.round(performance.now()),
      shifts: perf.shifts.length,
      longtasks: perf.longtasks.length
    };
    perf.marks[name] = point;
    return point;
  };
}

function perfMark(name) {
  if (window.__perf && typeof window.__perf.mark === 'function') return window.__perf.mark(name);
  return null;
}

function perfSnapshot() {
  const perf = window.__perf;
  if (!perf) return { available: false };
  const sumShift = (from, to) => {
    let total = 0;
    const list = perf.shifts || [];
    for (let i = from; i < Math.min(to, list.length); i += 1) total += list[i].v || 0;
    return Math.round(total * 10000) / 10000;
  };
  const marks = perf.marks || {};
  const firstReady = marks.firstReady || marks.firstScreen || null;
  const end = marks.end || null;
  const shiftTotal = (perf.shifts || []).length;
  const lcpEntries = perf.lcpEntries || [];
  const lastLcp = lcpEntries[lcpEntries.length - 1] || null;
  return {
    available: true,
    supported: perf.supported || {},
    longtasks: (perf.longtasks || []).slice(0, 200),
    shiftCount: shiftTotal,
    clsTotal: sumShift(0, shiftTotal),
    clsFirstScreen: firstReady ? sumShift(0, firstReady.shifts) : null,
    clsAfterFirstScreen: firstReady ? sumShift(firstReady.shifts, shiftTotal) : sumShift(0, shiftTotal),
    lcpMs: perf.lcp || 0,
    fcpMs: perf.fcp || 0,
    lcpEntries,
    marks,
    firstReadyAt: firstReady ? firstReady.t : null,
    endAt: end ? end.t : Math.round(performance.now()),
    now: Math.round(performance.now())
  };
}

/** B1 滚动帧率采样：在 rAF 内推进 .scroll-area.scrollTop，记每帧 dt */
function rafScrollProbe(ms) {
  return new Promise((resolve) => {
    const round2 = (value) => Math.round(value * 100) / 100;
    const area = document.querySelector('.scroll-area');
    if (!area) {
      resolve({ ok: false, reason: '页面没有 .scroll-area（单滚动容器架构被改？）' });
      return;
    }
    const maxScroll = area.scrollHeight - area.clientHeight;
    if (maxScroll < 120) {
      resolve({ ok: false, reason: '内容不足一屏，无法测滚动帧率', maxScroll: Math.round(maxScroll) });
      return;
    }
    const frames = [];
    const start = performance.now();
    let last = start;
    let direction = 1;
    let scrolled = 0;
    const step = 30;
    area.scrollTop = 0;
    const finish = () => {
      const list = frames.slice();
      const sorted = list.slice().sort((a, b) => a - b);
      const total = list.reduce((sum, value) => sum + value, 0);
      const meanMs = list.length ? total / list.length : 0;
      const p95Ms = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : 0;
      const slowFrames = list.filter((dt) => dt > 1000 / 50).length;
      resolve({
        ok: true,
        frames: list.length,
        durationMs: Math.round(total),
        meanMs: round2(meanMs),
        meanFps: meanMs > 0 ? round2(1000 / meanMs) : 0,
        p95Ms: round2(p95Ms),
        p95Fps: p95Ms > 0 ? round2(1000 / p95Ms) : 0,
        slowFrames,
        slowThresholdFps: 50,
        maxFrameMs: round2(sorted[sorted.length - 1] || 0),
        scrolled: Math.round(scrolled),
        maxScroll: Math.round(maxScroll)
      });
    };
    const tick = (now) => {
      frames.push(now - last);
      last = now;
      const next = area.scrollTop + direction * step;
      if (next >= maxScroll) direction = -1;
      else if (next <= 0) direction = 1;
      area.scrollTop = Math.max(0, Math.min(maxScroll, next));
      scrolled += step;
      if (now - start < ms) requestAnimationFrame(tick);
      else finish();
    };
    requestAnimationFrame(tick);
  });
}

/** DOM 快照：节点数（B6）+ 单屏 PostCard 数 + backdrop-filter 元素数（A1 诊断） */
function domSnapshot() {
  const all = document.querySelectorAll('*');
  let blurred = 0;
  for (let i = 0; i < all.length; i += 1) {
    const style = getComputedStyle(all[i]);
    const value = style.backdropFilter || style.webkitBackdropFilter || '';
    if (value && value !== 'none') blurred += 1;
  }
  const area = document.querySelector('.scroll-area');
  return {
    nodes: all.length,
    postCards: document.querySelectorAll('.post-card').length,
    photoCards: document.querySelectorAll('.photo-card').length,
    images: document.images.length,
    backdropFilterElements: blurred,
    placeholders: document.querySelectorAll('[data-window-placeholder], .mas-placeholder').length,
    scrollMax: area ? Math.round(Math.max(0, area.scrollHeight - area.clientHeight)) : null,
    hasScrollArea: !!area
  };
}

/** 首屏图片清单（B7 记账用）：DOM 顺序取前 N 张已解码图片 */
function imageSnapshot(limit) {
  const nodes = Array.prototype.slice.call(document.querySelectorAll("#feedGrid img, .photo-card img"));
  const seen = {};
  const out = [];
  for (const img of nodes) {
    const src = img.currentSrc || img.src || '';
    if (!src || seen[src]) continue;
    seen[src] = true;
    out.push({
      src,
      naturalWidth: img.naturalWidth,
      naturalHeight: img.naturalHeight,
      complete: img.complete,
      cls: img.className || ''
    });
    if (out.length >= limit) break;
  }
  return out;
}

/** 灯箱状态（B12 / B13 用） */
function lightboxState() {
  const host = document.querySelector('#lightbox');
  const img = document.querySelector('#lbImg');
  const title = document.querySelector('#lbTitle');
  return {
    present: !!host,
    open: host ? host.classList.contains('is-open') : false,
    aria: host ? host.getAttribute('aria-hidden') : null,
    imgSrc: img ? img.currentSrc || img.src || '' : '',
    naturalWidth: img ? img.naturalWidth : 0,
    title: title ? (title.textContent || '').trim() : ''
  };
}

function clickFirstPhotoCard() {
  const card = document.querySelector('#feedGrid .photo-card') || document.querySelector('.photo-card');
  if (!card) return { ok: false };
  card.click();
  return { ok: true };
}

/** 动画快照：总数 / 运行中 / 运行中且动 transform|opacity 的数量 */
function animationsSnapshot() {
  const list = typeof document.getAnimations === 'function' ? document.getAnimations() : [];
  const items = list.map((animation) => {
    let props = [];
    try {
      const frames = animation.effect && animation.effect.getKeyframes ? animation.effect.getKeyframes() : [];
      const set = new Set();
      const skip = { offset: 1, computedOffset: 1, easing: 1, composite: 1 };
      for (const frame of frames) {
        for (const key of Object.keys(frame)) {
          if (skip[key]) continue;
          set.add(key);
        }
      }
      props = Array.from(set);
    } catch (error) {
      props = [];
    }
    return {
      playState: animation.playState,
      constructor: (animation.constructor && animation.constructor.name) || '',
      props
    };
  });
  const motionProps = { transform: 1, opacity: 1, translate: 1, scale: 1, rotate: 1 };
  return {
    total: items.length,
    running: items.filter((item) => item.playState === 'running').length,
    runningTransformOrOpacity: items.filter(
      (item) => item.playState === 'running' && item.props.some((prop) => motionProps[prop])
    ).length,
    sample: items.slice(0, 6)
  };
}

/**
 * B12 动画残留口径（w6-anim 实测修正，2026-01）：
 *
 * 扫光动画已改成有限次数播放，真正的「无限动画泄漏」已经为 0；连开连关灯箱结束的瞬间，
 * getAnimations() 里剩下的 1–3 个是**灯箱关闭过渡**，不是泄漏：
 *   - .lightbox  { opacity }       180ms（visibility 用 delay 收尾，过渡期间元素仍在动画里）
 *   - .lb__shell { transform }     260ms
 * 它们都是有限时长、会自己结束的。原来这里固定 sleep(350) 后就取快照，在低帧率机器
 * （实测 loadavg 7–20）上 350ms 常常还没跑完这两段过渡，于是被误判成「动画残留」；
 * 实测（w6-anim）：静置 350ms 时 1–3 个，1.2–2.0s 后自动归 0。
 *
 * 所以口径改成：轮询等待 getAnimations() 归零，最多等 ANIM_SETTLE_MAX_MS（默认 2000ms，
 * 落在实测 1.2–2.0s 之上并留余量），**超时仍未归零才判 FAIL**。
 * 刻意不放宽成「只看 ≤N 个」：真泄漏的动画不会随时间归零，而过渡尾巴会——两者靠时间就能区分，
 * 放宽成计数阈值反而会同时放过真泄漏。B13（reduced-motion）仍是「必须为 0」，阈值不动。
 */
async function waitForAnimationsIdle(cdp, maxMs) {
  const start = Date.now();
  const first = await evaluate(cdp, animationsSnapshot);
  let last = first;
  let polls = 1;
  while (last.total > 0 && Date.now() - start < maxMs) {
    await sleep(ANIM_SETTLE_POLL_MS);
    last = await evaluate(cdp, animationsSnapshot);
    polls += 1;
  }
  return {
    settled: last.total === 0,
    waitedMs: Date.now() - start,
    polls,
    maxWaitMs: maxMs,
    firstTotal: first.total,
    firstRunning: first.running,
    firstSample: first.sample,
    animations: last
  };
}

/** 残留快照：morph ghost 元素 + 灯箱状态（动画快照由调用方单独取） */
function residueSnapshot() {
  const ghostSelector = '.ik-morph-ghost, .morph-ghost, [data-morph-ghost]';
  return {
    ghosts: document.querySelectorAll(ghostSelector).length,
    ghostSelector,
    lockClass: !!document.querySelector('.scroll-area.is-locked'),
    lightboxOpen: !!(document.querySelector('#lightbox') && document.querySelector('#lightbox').classList.contains('is-open'))
  };
}

/** 清理探针：window.__cosCleanupProbe（或 window.__cleanupProbe）归一化读取 */
function cleanupProbeSnapshot() {
  let raw;
  if (window.__cosCleanupProbe !== undefined) raw = window.__cosCleanupProbe;
  else if (window.__cleanupProbe !== undefined) raw = window.__cleanupProbe;
  else return { available: false };
  if (typeof raw === 'function') {
    try {
      raw = raw();
    } catch (error) {
      return { available: false, reason: 'probe 函数抛错: ' + error.message };
    }
  }
  if (typeof raw === 'number') return { available: true, active: raw, raw: { value: raw } };
  if (!raw || typeof raw !== 'object') return { available: false, reason: 'probe 类型不可识别' };
  const out = {};
  const keys = [
    'active', 'current', 'count', 'total', 'timers', 'timeouts', 'intervals',
    'rafs', 'listeners', 'observers', 'created', 'disposed', 'cleaned'
  ];
  for (const key of keys) {
    if (typeof raw[key] === 'number') out[key] = raw[key];
  }
  // 现役 probe（composables/useCleanup.ts）挂在 window 上的是对象
  // { activeCount(), counts(), registries() } —— 只认数字字段的老解析会拿到空对象，
  // 于是 B12-probe 永远 skipped（实测 raw 键 = activeCount / counts / registries）。
  // 这里把无参函数 activeCount() 也读一次，保证「清理探针计数不增长」这条真的被判到。
  if (out.active === undefined && raw.activeCount !== undefined) {
    let value = raw.activeCount;
    if (typeof value === 'function') {
      try {
        value = value();
      } catch (error) {
        value = undefined;
      }
    }
    if (typeof value === 'number' && Number.isFinite(value)) out.active = value;
  }
  if (out.active === undefined && out.current !== undefined) out.active = out.current;
  if (out.active === undefined && out.count !== undefined) out.active = out.count;
  if (out.active === undefined && out.created !== undefined && out.disposed !== undefined) {
    out.active = out.created - out.disposed;
  }
  if (out.active === undefined && out.total !== undefined) out.active = out.total;
  if (out.active === undefined) return { available: false, reason: 'probe 里没有可用的计数键', raw: Object.keys(raw) };
  return { available: true, active: out.active, fields: out };
}

/* ------------------------------------------------------------------ */
/* 断言登记与格式化                                                     */
/* ------------------------------------------------------------------ */
const CHECKS = [];

function addCheck(id, label, status, actual, limit, detail) {
  const item = {
    id,
    label,
    status,
    actual: String(actual),
    limit: String(limit),
    detail: String(detail || '')
  };
  CHECKS.push(item);
  const flag = status === 'pass' ? 'PASS' : status === 'fail' ? 'FAIL' : 'SKIP';
  console.log(
    '[' + flag + '] ' + id + ' ' + label + ' :: ' + item.actual +
      (limit && limit !== '—' ? '（阈值 ' + item.limit + '）' : '') +
      (item.detail ? ' — ' + item.detail : '')
  );
  return item;
}
function pass(id, label, actual, limit, detail) {
  return addCheck(id, label, 'pass', actual, limit, detail);
}
function fail(id, label, actual, limit, detail) {
  return addCheck(id, label, 'fail', actual, limit, detail);
}
function skip(id, label, reason) {
  return addCheck(id, label, 'skipped', '—', '—', reason);
}

function formatNumber(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return String(value);
  if (Number.isInteger(number)) return String(number);
  return String(Math.round(number * 100) / 100);
}

function formatBytes(bytes) {
  const number = Number(bytes);
  if (!Number.isFinite(number)) return String(bytes);
  if (Math.abs(number) >= 1024 * 1024) return (number / 1024 / 1024).toFixed(2) + 'MB';
  return (number / 1024).toFixed(1) + 'KB';
}

/** 判定「越小越好」；value 为 null/NaN 时记 skipped 而不是失败 */
function assertAtMost(id, label, value, limit, unit, detail) {
  const number = Number(value);
  if (value === null || value === undefined || !Number.isFinite(number)) {
    return skip(id, label, detail || '未采集到数据');
  }
  const actual = formatNumber(number) + unit;
  const bound = '≤ ' + formatNumber(limit) + unit;
  return number <= limit
    ? pass(id, label, actual, bound, detail)
    : fail(id, label, actual, bound, detail);
}

/** 判定「越大越好」 */
function assertAtLeast(id, label, value, limit, unit, detail) {
  const number = Number(value);
  if (value === null || value === undefined || !Number.isFinite(number)) {
    return skip(id, label, detail || '未采集到数据');
  }
  const actual = formatNumber(number) + unit;
  const bound = '≥ ' + formatNumber(limit) + unit;
  return number >= limit
    ? pass(id, label, actual, bound, detail)
    : fail(id, label, actual, bound, detail);
}

/* ------------------------------------------------------------------ */
/* 缩略图策略判定（与 src/lib/thumb.ts 的 8 家源映射一一对应）           */
/* ------------------------------------------------------------------ */
const OSS_RESIZE_HOSTS = /^(upload-bbs\.(miyoushe|mihoyo)\.com|prod-alicdn-community\.kurobbs\.com|upload-os-bbs\.hoyolab\.com)$/i;

/** 判定一个图片 URL 是否走了缩略策略；返回 { thumb, kind, width } */
function classifyImageUrl(src) {
  if (!src) return { thumb: false, kind: 'empty', width: 0 };
  if (/^(blob|data):/i.test(src)) return { thumb: true, kind: 'inline', width: 0 };
  let parsed;
  try {
    parsed = new URL(src);
  } catch (error) {
    return { thumb: false, kind: 'unparsable', width: 0 };
  }
  const host = parsed.hostname.toLowerCase();
  // 站点自代理（imageMode=proxy 或 stream=1）：把被代理的原 URL 解出来再判定
  if (parsed.origin === BASE_ORIGIN && parsed.pathname === '/api/image') {
    const inner = parsed.searchParams.get('url') || '';
    const innerClass = inner ? classifyImageUrl(inner) : { thumb: false, kind: 'proxy-empty', width: 0 };
    return {
      thumb: innerClass.thumb,
      kind: 'proxy(' + innerClass.kind + ')',
      width: innerClass.width
    };
  }
  const process = parsed.searchParams.get('x-oss-process') || '';
  if (OSS_RESIZE_HOSTS.test(host)) {
    const match = /w_(\d+)/.exec(process);
    return { thumb: /resize/.test(process), kind: 'oss-resize', width: match ? Number(match[1]) : 0 };
  }
  if (host === 'hycdn.cn' || host.endsWith('.hycdn.cn')) {
    return { thumb: /style\/thumbnail/.test(process), kind: 'skland-style', width: 0 };
  }
  if (host.endsWith('hdslb.com')) {
    const match = /@(\d+)w\.webp$/.exec(parsed.pathname);
    return {
      thumb: !!match,
      kind: match ? 'hdslb-suffix' : 'hdslb-raw',
      width: match ? Number(match[1]) : 0
    };
  }
  if (host.endsWith('.sinaimg.cn') || host === 'sinaimg.cn') {
    return { thumb: /\/mw2000\//.test(parsed.pathname), kind: 'weibo-mw2000', width: 2000 };
  }
  if (host.endsWith('.qpic.cn') || host === 'qpic.cn') {
    return { thumb: /!\/b=/.test(src), kind: 'qq-b', width: 0 };
  }
  if (parsed.pathname.indexOf('/media/pbs.twimg.com/') >= 0) {
    return {
      thumb: parsed.searchParams.get('name') === 'small',
      kind: 'x-small',
      width: 0
    };
  }
  if (host === BASE_HOST) return { thumb: false, kind: 'local', width: 0 };
  return { thumb: false, kind: 'unknown', width: 0 };
}

/* ------------------------------------------------------------------ */
/* 采集                                                                 */
/* ------------------------------------------------------------------ */
function resetBucket() {
  bucket.errors = [];
  bucket.failed = [];
}

const PERF_PROBE_SOURCE = '(' + installPerfProbe.toString() + ')();';

async function preparePage(cdp) {
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Network.enable');
  await cdp.send('Performance.enable').catch(() => {});
  // 明确 no-preference，避免继承宿主 / 上一次会话的动效偏好
  await cdp.send('Emulation.setEmulatedMedia', {
    media: '',
    features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }]
  });
  // 绕过 Service Worker：本脚本测「冷缓存真实首屏」；SW 暖缓存会掩盖图片字节与 LCP（B10 命中率是另一条指标）
  await cdp.send('Network.setBypassServiceWorker', { bypass: true }).catch(() => {});
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: PERF_PROBE_SOURCE });
  attachHandlers(cdp);
  attachNetworkAccounting(cdp);
}

async function closeBrowser(cdp, child) {
  try {
    await cdp.send('Browser.close', {}, 15000);
  } catch {
    /* 浏览器已退出 */
  }
  child.kill('SIGKILL');
}

function cleanupProfile(dir) {
  try {
    if (dir && dir.startsWith('/tmp/perf-check-profile-')) fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* 删不掉不影响结果 */
  }
}

/** 打开画廊并等首屏就绪；就绪后打 firstReady 标记（B2/B4 的分段基准） */
async function openGallery(cdp, viewport, tag) {
  resetBucket();
  await setViewport(cdp, viewport.width, viewport.height);
  await navigate(cdp, 'gallery', tag);
  const ready = await waitForReady(cdp);
  if (ready && ready.postCards > 0) {
    await evaluate(cdp, perfMark, 'firstReady');
  }
  return ready;
}

/** B7：首屏前 N 张图片的字节与缩略策略 */
async function collectImageBytes(cdp) {
  const images = await evaluate(cdp, imageSnapshot, FIRST_SCREEN_IMAGE_COUNT);
  const rows = (images || []).map((image) => {
    const kind = classifyImageUrl(image.src);
    return {
      src: image.src,
      bytes: bytesForUrl(image.src),
      naturalWidth: image.naturalWidth,
      naturalHeight: image.naturalHeight,
      thumb: kind.thumb,
      kind: kind.kind,
      width: kind.width
    };
  });
  const known = rows.filter((row) => typeof row.bytes === 'number' && row.bytes > 0);
  const totalBytes = known.reduce((sum, row) => sum + row.bytes, 0);
  return {
    requested: FIRST_SCREEN_IMAGE_COUNT,
    count: rows.length,
    knownBytesCount: known.length,
    totalBytes,
    rows
  };
}

/** 点一次「继续加载」，等卡片数增长（B6 加载更多后的节点数） */
async function clickLoadMore(cdp) {
  const before = await evaluate(cdp, pageMetrics);
  const clicked = await evaluate(cdp, function clickMore() {
    const btn = document.querySelector('.feed-more__btn');
    if (!btn) return { ok: false };
    btn.click();
    return { ok: true };
  });
  if (!clicked || !clicked.ok) {
    return { ok: false, reason: '没有「继续加载」按钮（该数据源只有一页）' };
  }
  const deadline = Date.now() + 30000;
  let after = before;
  while (Date.now() < deadline) {
    after = await evaluate(cdp, pageMetrics);
    if (after.postCards > before.postCards || after.photoCards > before.photoCards) break;
    await sleep(300);
  }
  return {
    ok: true,
    grew: after.postCards > before.postCards || after.photoCards > before.photoCards,
    before: { postCards: before.postCards, photoCards: before.photoCards },
    after: { postCards: after.postCards, photoCards: after.photoCards }
  };
}

/** B12：连开连关灯箱 N 次（始终点同一张卡，图片已被缓存，避免反复解码 4K 原图） */
async function measureLeak(cdp) {
  const result = {
    cycles: 0,
    opened: 0,
    closed: 0,
    before: null,
    after: null,
    residue: null,
    firstOpen: null,
    lightboxBytes: null
  };
  result.before = await evaluate(cdp, cleanupProbeSnapshot);
  let firstOpen = null;
  for (let i = 0; i < LEAK_CYCLES; i += 1) {
    const clicked = await evaluate(cdp, clickFirstPhotoCard);
    if (!clicked || !clicked.ok) {
      result.reason = '页面没有 .photo-card，无法开灯箱';
      return result;
    }
    await sleep(200);
    const opened = await evaluate(cdp, lightboxState);
    if (opened && opened.open) {
      result.opened += 1;
      if (!firstOpen) firstOpen = opened;
    }
    await pressKey(cdp, 'Escape', 'Escape', 27);
    await sleep(160);
    const closed = await evaluate(cdp, lightboxState);
    if (closed && !closed.open) result.closed += 1;
    result.cycles += 1;
  }
  result.firstOpen = firstOpen;
  // 原先这里是「固定静置 350ms 再取 getAnimations()」，低帧率机器上灯箱关闭过渡
  // （.lightbox opacity 180ms + visibility delay、.lb__shell transform 260ms，实测 1.2–2.0s
  // 才自然归零）还没跑完就被记成残留 → 改成轮询等归零（见 waitForAnimationsIdle 的说明）。
  // 扫光动画本身已改为有限次，真残留会一直不为 0，所以这段等待不会掩盖泄漏。
  const settle = await waitForAnimationsIdle(cdp, ANIM_SETTLE_MAX_MS);
  result.animationSettle = {
    settled: settle.settled,
    waitedMs: settle.waitedMs,
    polls: settle.polls,
    maxWaitMs: settle.maxWaitMs,
    firstTotal: settle.firstTotal,
    firstRunning: settle.firstRunning
  };
  // 判定口径：等满 maxWaitMs 仍未归零的数量（归零后取到的最后一份快照 total=0）
  result.animations = settle.animations;
  result.animationsAtTimeout = settle.settled ? null : settle.animations;
  // 动画快照单独取：页内函数被序列化后彼此不可见，不能互相引用
  result.after = await evaluate(cdp, cleanupProbeSnapshot);
  result.residue = await evaluate(cdp, residueSnapshot);
  if (firstOpen && firstOpen.imgSrc) result.lightboxBytes = bytesForUrl(firstOpen.imgSrc);
  return result;
}

/** B13：切 prefers-reduced-motion: reduce 后重载，检查无动效 + 功能仍可用 */
async function measureReducedMotion(cdp) {
  const result = {};
  await cdp.send('Emulation.setEmulatedMedia', {
    media: '',
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }]
  });
  result.ready = await openGallery(cdp, VIEWPORT_DESKTOP, 'reduced');
  if (!result.ready || result.ready.postCards < 1) {
    result.reason = '页面未就绪，无法做 reduced-motion 断言';
    return result;
  }
  result.mediaMatches = await evaluate(cdp, function readReduced() {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  });
  await sleep(600);
  result.restAnimations = await evaluate(cdp, animationsSnapshot);
  result.clicked = await evaluate(cdp, clickFirstPhotoCard);
  await sleep(600);
  result.openState = await evaluate(cdp, lightboxState);
  result.openAnimations = await evaluate(cdp, animationsSnapshot);
  // 切换下一张
  await pressKey(cdp, 'ArrowRight', 'ArrowRight', 39);
  await sleep(600);
  result.nextState = await evaluate(cdp, lightboxState);
  result.switched = !!(
    result.nextState &&
    result.nextState.open &&
    result.nextState.imgSrc &&
    result.openState &&
    result.nextState.imgSrc !== result.openState.imgSrc
  );
  // 关闭
  await pressKey(cdp, 'Escape', 'Escape', 27);
  await sleep(400);
  result.closedState = await evaluate(cdp, lightboxState);
  // 收藏功能仍可用（并且立刻取消，避免污染收藏基线）
  result.favorite = await evaluate(cdp, function toggleFavorite() {
    const btn = document.querySelector('#feedGrid .photo-card__actions button[aria-label="收藏"]');
    if (!btn) return { ok: false, reason: '没有收藏按钮' };
    btn.click();
    return { ok: true };
  });
  await sleep(500);
  result.favOn = await evaluate(cdp, function readFavOn() {
    return !!document.querySelector('.photo-card__actions button[aria-label="取消收藏"]');
  });
  await evaluate(cdp, function undoFavorite() {
    const btn = document.querySelector('.photo-card__actions button[aria-label="取消收藏"]');
    if (btn) btn.click();
  });
  await sleep(400);
  result.favOff = await evaluate(cdp, function readFavOff() {
    return !document.querySelector('.photo-card__actions button[aria-label="取消收藏"]');
  });
  return result;
}

/** 桌面视口（1440x900）：完整一轮，含 B1/B2/B4/B5/B6/B7/B12 */
async function measureDesktop(cdp) {
  const result = {};
  setStage('desktop · 首屏加载');
  result.ready = await openGallery(cdp, VIEWPORT_DESKTOP, 'desktop');
  if (!result.ready || result.ready.postCards < 1) {
    result.reason = '首屏未出卡片（页面结构或数据异常）';
    return result;
  }
  result.domBefore = await evaluate(cdp, domSnapshot);
  result.images = await collectImageBytes(cdp);
  result.firstSnapshot = await evaluate(cdp, perfSnapshot);

  setStage('desktop · B1 滚动帧率');
  result.raf = await evaluate(cdp, rafScrollProbe, RAF_SAMPLE_MS);
  result.domAfterScroll = await evaluate(cdp, domSnapshot);

  // B2：把「首屏后 LONG_TASK_WINDOW ms」的观察窗口跑满
  setStage('desktop · B2 长任务观察窗口');
  const firstReadyAt = Number(result.firstSnapshot.firstReadyAt) || 0;
  const windowEnd = firstReadyAt + LONG_TASK_WINDOW;
  const guardDeadline = Date.now() + Math.max(15000, LONG_TASK_WINDOW * 3);
  for (;;) {
    const snapshot = await evaluate(cdp, perfSnapshot);
    if (!Number.isFinite(windowEnd) || snapshot.now >= windowEnd || Date.now() > guardDeadline) break;
    await sleep(Math.min(1000, Math.max(0, windowEnd - snapshot.now)));
  }
  result.windowSnapshot = await evaluate(cdp, perfSnapshot);

  setStage('desktop · B6 加载更多');
  result.loadMore = await clickLoadMore(cdp);
  if (result.loadMore.ok) result.domAfterMore = await evaluate(cdp, domSnapshot);

  setStage('desktop · B12 泄漏探针');
  result.leak = await measureLeak(cdp);
  await evaluate(cdp, perfMark, 'end');
  result.finalSnapshot = await evaluate(cdp, perfSnapshot);
  result.errors = bucket.errors.slice(0, 20);
  result.failedRequests = bucket.failed.slice(0, 20);
  return result;
}

/** 移动视口（390x844）：B1/B6/B7 + reduced-motion */
async function measureMobile(cdp) {
  const result = {};
  setStage('mobile · 首屏加载');
  result.ready = await openGallery(cdp, VIEWPORT_MOBILE, 'mobile');
  if (!result.ready || result.ready.postCards < 1) {
    result.reason = '首屏未出卡片（页面结构或数据异常）';
    return result;
  }
  result.domBefore = await evaluate(cdp, domSnapshot);
  result.images = await collectImageBytes(cdp);
  result.firstSnapshot = await evaluate(cdp, perfSnapshot);
  setStage('mobile · B1 滚动帧率');
  result.raf = await evaluate(cdp, rafScrollProbe, RAF_SAMPLE_MS);
  setStage('mobile · B13 reduced-motion');
  result.reducedMotion = await measureReducedMotion(cdp);
  return result;
}

/* ------------------------------------------------------------------ */
/* 判定                                                                 */
/* ------------------------------------------------------------------ */
function viewportSuffix(label) {
  return label === 'desktop' ? '1440x900' : '390x844';
}

function judgeRaf(result, label) {
  const suffix = viewportSuffix(label);
  const raf = result && result.raf;
  if (!raf || raf.ok === false) {
    skip('B1-' + label, '滚动帧率（' + suffix + '）', (raf && raf.reason) || '未采集到滚动帧率');
    return;
  }
  assertAtLeast(
    'B1-mean-' + label,
    '滚动帧率均值（' + suffix + '，' + (raf.durationMs / 1000).toFixed(1) + 's / ' + raf.frames + ' 帧）',
    raf.meanFps,
    BUDGET.rafMeanFpsMin,
    'fps',
    'p95 帧率 ' + raf.p95Fps + 'fps、单帧最长 ' + raf.maxFrameMs + 'ms、累计滚动 ' + raf.scrolled + 'px'
  );
  assertAtMost(
    'B1-slow-' + label,
    '慢帧数（<' + BUDGET.rafSlowFps + 'fps，' + suffix + '）',
    raf.slowFrames,
    BUDGET.rafSlowFramesMax,
    ' 帧',
    '共 ' + raf.frames + ' 帧'
  );
}

function judgePaint(desktop) {
  const snap = desktop && desktop.finalSnapshot;
  if (!snap || !snap.available) {
    skip('B4-1', 'CLS 首屏', '页面没有注入 __perf 探针');
    skip('B4-2', 'CLS 交互后', '页面没有注入 __perf 探针');
    skip('B5', 'LCP（本地 mock 阈值）', '页面没有注入 __perf 探针');
    return;
  }
  const supported = snap.supported || {};
  const supportText = 'supported=' + JSON.stringify(supported);
  if (supported.layoutShift === false) {
    skip('B4-1', 'CLS 首屏', '浏览器不支持 layout-shift（' + supportText + '）');
    skip('B4-2', 'CLS 交互后', '浏览器不支持 layout-shift（' + supportText + '）');
  } else {
    if (snap.clsFirstScreen === null || snap.clsFirstScreen === undefined) {
      skip('B4-1', 'CLS 首屏', '缺少 firstReady 标记，无法分段');
    } else {
      assertAtMost(
        'B4-1',
        'CLS 首屏（firstReady 之前）',
        snap.clsFirstScreen,
        BUDGET.clsFirstScreenMax,
        '',
        'layout-shift 共 ' + snap.shiftCount + ' 条（total CLS ' + snap.clsTotal + '）'
      );
    }
    assertAtMost(
      'B4-2',
      'CLS 交互后（滚动 + 加载更多 + 连开连关灯箱）',
      snap.clsAfterFirstScreen,
      BUDGET.clsInteractionMax,
      '',
      'layout-shift 共 ' + snap.shiftCount + ' 条'
    );
  }
  const lcpEntries = snap.lcpEntries || [];
  const lastLcp = lcpEntries[lcpEntries.length - 1] || null;
  if (!snap.lcpMs) {
    skip(
      'B5',
      'LCP（本地 mock 阈值）',
      (supported.lcp === false ? '浏览器不支持 largest-contentful-paint' : '未采集到 largest-contentful-paint') + '（' + supportText + '）'
    );
    return;
  }
  const lcpDetail = 'FCP ' + snap.fcpMs + 'ms' + (lastLcp ? '；LCP 元素 ' + lastLcp.tag + ' size=' + lastLcp.size : '');
  assertAtMost('B5', 'LCP（本地 mock 阈值）', snap.lcpMs, BUDGET.lcpLocalMaxMs, 'ms', lcpDetail);
}

function judgeDom(result, label) {
  const suffix = viewportSuffix(label);
  const before = result && result.domBefore;
  if (!before) {
    skip('B6-dom-' + label, 'DOM 节点数（' + suffix + '）', '未采集到 DOM 快照（页面未就绪）');
    skip('B6-cards-' + label, '单屏已挂载 PostCard 数（' + suffix + '）', '未采集到 DOM 快照（页面未就绪）');
    return;
  }
  const blurDetail = 'backdrop-filter 元素 ' + before.backdropFilterElements + ' 个；窗口化占位 ' + before.placeholders + ' 个；滚动区可滚 ' + before.scrollMax + 'px';
  assertAtMost(
    'B6-dom-' + label,
    'DOM 节点数（' + suffix + ' 首屏，' + before.postCards + ' 帖 / ' + before.photoCards + ' 图）',
    before.nodes,
    BUDGET.domNodesMax,
    ' 个',
    blurDetail
  );
  assertAtMost(
    'B6-cards-' + label,
    '单屏已挂载 PostCard 数（' + suffix + '）',
    before.postCards,
    BUDGET.postCardsPerScreenMax,
    ' 个',
    '窗口化占位 ' + before.placeholders + ' 个（> 0 说明已启用窗口化）'
  );
  if (before.placeholders > 0) {
    assertAtMost(
      'B6-windowed-' + label,
      'DOM 节点数（' + suffix + ' 窗口化后）',
      before.nodes,
      BUDGET.domNodesWindowedMax,
      ' 个',
      '窗口化占位 ' + before.placeholders + ' 个'
    );
  }
  const after = result.domAfterMore || result.domAfterScroll;
  if (after && after.nodes) {
    const source = result.domAfterMore ? '加载更多后' : '滚动 5s 后';
    assertAtMost(
      'B6-more-' + label,
      'DOM 节点数（' + suffix + ' ' + source + '，' + after.postCards + ' 帖 / ' + after.photoCards + ' 图）',
      after.nodes,
      BUDGET.domNodesMax,
      ' 个',
      '窗口化占位 ' + after.placeholders + ' 个' + (result.loadMore && result.loadMore.ok ? '' : '；本次没有「继续加载」按钮')
    );
  }
}

function judgeImages(result, label) {
  const suffix = viewportSuffix(label);
  const images = result && result.images;
  if (!images || !images.count) {
    skip('B7-bytes-' + label, '首屏图片字节（' + suffix + '）', '首屏没有可记账的图片');
    skip('B7-strategy-' + label, '缩略策略命中（' + suffix + '）', '首屏没有可记账的图片');
    return;
  }
  if (images.knownBytesCount === 0) {
    skip(
      'B7-bytes-' + label,
      '首屏前 ' + images.count + ' 张图片合计字节（' + suffix + '）',
      '网络事件里取不到图片字节（全部命中缓存或未走网络）'
    );
  } else {
    assertAtMost(
      'B7-bytes-' + label,
      '首屏前 ' + images.knownBytesCount + ' 张图片合计字节（' + suffix + '）',
      images.totalBytes,
      BUDGET.firstScreenImageBytesMax,
      '',
      '共取到 ' + images.count + ' 张，其中 ' + images.knownBytesCount + ' 张有网络字节数'
    );
  }

  // 单张缩略图字节：按缩略档位（400w / 640w）分别卡
  let worst = null;
  for (const row of images.rows) {
    if (!row.thumb) continue;
    if (typeof row.bytes !== 'number' || row.bytes <= 0) continue;
    const limit = row.width === 400 ? BUDGET.thumbBytesMax400 : BUDGET.thumbBytesMax640;
    const ratio = row.bytes / limit;
    if (!worst || ratio > worst.ratio) worst = { row, limit, ratio };
  }
  if (!worst) {
    skip(
      'B7-single-' + label,
      '单张缩略图最大字节（' + suffix + '）',
      '没有既命中缩略策略又有网络字节数的图片'
    );
  } else {
    assertAtMost(
      'B7-single-' + label,
      '单张缩略图最大字节（' + suffix + '，' + worst.row.kind + (worst.row.width ? ' ' + worst.row.width + 'w' : '') + '）',
      worst.row.bytes,
      worst.limit,
      '',
      worst.row.src.slice(-70)
    );
  }

  // 缩略策略：所有首屏图片都必须命中 thumb 白名单（不得出现未处理的原始直链）
  const raw = images.rows.filter((row) => !row.thumb);
  const kinds = {};
  for (const row of images.rows) kinds[row.kind] = (kinds[row.kind] || 0) + 1;
  const kindText = JSON.stringify(kinds);
  if (raw.length) {
    fail(
      'B7-strategy-' + label,
      '图片全部走缩略策略（' + suffix + '）',
      raw.length + ' 张未命中',
      '0 张未命中',
      raw.slice(0, 3).map((row) => row.kind + ' ' + row.src.slice(-50)).join(' | ')
    );
  } else {
    pass(
      'B7-strategy-' + label,
      '图片全部走缩略策略（' + suffix + '）',
      images.rows.length + ' 张全部命中',
      '0 张未命中',
      kindText
    );
  }
}

function judgeLightbox(desktop) {
  const leak = desktop && desktop.leak;
  if (!leak || !leak.firstOpen) {
    skip('B7-lightbox', '灯箱原图字节', '未能打开灯箱（见 B12）');
    return;
  }
  if (typeof leak.lightboxBytes !== 'number' || leak.lightboxBytes <= 0) {
    skip(
      'B7-lightbox',
      '灯箱原图字节',
      '灯箱图未产生网络字节（缓存命中）：' + String(leak.firstOpen.imgSrc).slice(0, 90)
    );
    return;
  }
  assertAtMost(
    'B7-lightbox',
    '灯箱原图字节（' + leak.firstOpen.naturalWidth + 'px 宽）',
    leak.lightboxBytes,
    BUDGET.lightboxImageBytesMax,
    '',
    String(leak.firstOpen.imgSrc).slice(-80)
  );
}

function judgeLeak(desktop) {
  const leak = desktop && desktop.leak;
  if (!leak || !leak.cycles) {
    skip('B12-open', '连开连关灯箱', (leak && leak.reason) || '未执行');
    skip('B12-ghost', 'ghost 元素残留', (leak && leak.reason) || '未执行');
    skip('B12-anim', 'getAnimations() 残留', (leak && leak.reason) || '未执行');
    skip('B12-probe', '清理探针计数不增长', (leak && leak.reason) || '未执行');
    return;
  }
  const total = leak.cycles;
  const openDetail = '开 ' + leak.opened + ' / 关 ' + leak.closed + '（共 ' + total + ' 次）';
  if (leak.opened === total && leak.closed === total) {
    pass('B12-open', '连开连关灯箱 ' + total + ' 次每次都能开能关', '全部成功', '= ' + total + ' 次', openDetail);
  } else {
    fail('B12-open', '连开连关灯箱 ' + total + ' 次每次都能开能关', openDetail, '= ' + total + ' 次', 'Esc 关闭或打开有失败');
  }
  const residue = leak.residue || {};
  const animations = leak.animations || {};
  const settle = leak.animationSettle || {};
  assertAtMost(
    'B12-ghost',
    'ghost 元素残留数（连开连关 ' + total + ' 次后）',
    residue.ghosts,
    BUDGET.ghostMax,
    ' 个',
    '选择器 ' + (residue.ghostSelector || '') + '；滚动锁 ' + residue.lockClass + '；灯箱仍开 ' + residue.lightboxOpen
  );
  // B12 动画残留：连开连关结束后轮询等待 getAnimations() 归零（最多 2000ms），
  // 超时仍未归零才算 FAIL。阈值仍是「0 个」（strict）——不放宽成 ≤N，见 waitForAnimationsIdle 注释。
  assertAtMost(
    'B12-anim',
    'getAnimations() 残留数（连开连关 ' + total + ' 次后，轮询等待至多 ' + (settle.maxWaitMs || ANIM_SETTLE_MAX_MS) + 'ms 归零）',
    animations.total,
    BUDGET.leakAnimationsMax,
    ' 个',
    '起始 ' + settle.firstTotal + ' 个（灯箱关闭过渡：.lightbox opacity 180ms + visibility delay、' +
      '.lb__shell transform 260ms）→ 等 ' + settle.waitedMs + 'ms（' + settle.polls + ' 次轮询）后 ' +
      animations.total + ' 个，settled=' + settle.settled +
      '；运行中 ' + animations.running + ' 个；样本 ' + JSON.stringify(animations.sample || [])
  );
  const before = leak.before || {};
  const after = leak.after || {};
  if (!before.available || !after.available) {
    skip(
      'B12-probe',
      '清理探针计数不增长（window.__cosCleanupProbe）',
      '探针不存在或读数不可用（探头会记为 skipped，不判失败）：' + JSON.stringify({ before, after }).slice(0, 200)
    );
    return;
  }
  assertAtMost(
    'B12-probe',
    '清理探针活跃计数增长（连开连关 ' + total + ' 次后）',
    Number(after.active) - Number(before.active),
    BUDGET.probeGrowthMax,
    '',
    'before=' + before.active + ' after=' + after.active + ' fields=' + JSON.stringify(after.fields || {})
  );
}

function judgeReducedMotion(mobile) {
  const renamed = mobile && mobile.reducedMotion;
  const ids = ['B13-anim', 'B13-functional'];
  if (!renamed) {
    for (const id of ids) skip(id, 'reduced-motion ' + id, '未执行 reduced-motion 会话');
    return;
  }
  if (renamed.reason) {
    for (const id of ids) skip(id, 'reduced-motion ' + id, renamed.reason);
    return;
  }
  if (renamed.mediaMatches !== true) {
    for (const id of ids) {
      skip(id, 'reduced-motion ' + id, 'Emulation.setEmulatedMedia 未生效：matchMedia 仍为 false');
    }
    return;
  }
  const rest = renamed.restAnimations || {};
  const openAnims = renamed.openAnimations || {};
  const worst = Math.max(rest.runningTransformOrOpacity || 0, openAnims.runningTransformOrOpacity || 0);
  assertAtMost(
    'B13-anim',
    'reduced-motion 下运行中的 transform/opacity 动画数（静止 / 开灯箱取大）',
    worst,
    BUDGET.reducedMotionAnimsMax,
    ' 个',
    '静止 total=' + rest.total + ' / running=' + rest.running + '；开灯箱 total=' + openAnims.total + ' / running=' + openAnims.running
  );
  const opened = !!(renamed.openState && renamed.openState.open);
  const closed = !!(renamed.closedState && !renamed.closedState.open);
  const switched = renamed.switched === true;
  const favorited = renamed.favOn === true && renamed.favOff === true;
  const ok = opened && switched && closed && favorited;
  const detail = '开=' + opened + ' 切=' + switched + ' 关=' + closed + ' 收藏=' + favorited;
  if (ok) {
    pass('B13-functional', 'reduced-motion 下灯箱可开 / 可切 / 可关 / 可收藏', '全部可用', '全部可用', detail);
  } else {
    fail('B13-functional', 'reduced-motion 下灯箱可开 / 可切 / 可关 / 可收藏', '有不可用项', '全部可用', detail);
  }
}

/* ------------------------------------------------------------------ */
/* 报告与摘要                                                           */
/* ------------------------------------------------------------------ */
function displayWidth(text) {
  let width = 0;
  for (const ch of String(text)) {
    width += /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/.test(ch) ? 2 : 1;
  }
  return width;
}

function padTo(text, width) {
  const value = String(text);
  const gap = width - displayWidth(value);
  return gap > 0 ? value + ' '.repeat(gap) : value;
}

function truncateTo(text, width) {
  const value = String(text);
  if (displayWidth(value) <= width) return value;
  let out = '';
  let used = 0;
  for (const ch of value) {
    const charWidth = displayWidth(ch);
    if (used + charWidth > width - 1) break;
    out += ch;
    used += charWidth;
  }
  return out + '…';
}

function printSummary(report) {
  const headers = ['ID', '指标', '实测', '阈值', '结果'];
  const rows = report.checks.map((item) => [
    item.id,
    item.label,
    item.actual,
    item.limit,
    item.status === 'pass' ? 'PASS' : item.status === 'fail' ? 'FAIL' : 'SKIP'
  ]);
  const widths = headers.map((header, index) => {
    const cells = rows.map((row) => displayWidth(row[index]));
    const max = Math.max(displayWidth(header), ...cells);
    const cap = index === 1 ? 48 : index === 2 || index === 3 ? 28 : 13;
    return Math.min(max, cap);
  });
  const renderRow = (cells) => cells.map((cell, index) => padTo(truncateTo(cell, widths[index]), widths[index])).join('  ');
  const rule = widths.map((width) => '-'.repeat(width)).join('  ');
  console.log('');
  console.log('='.repeat(Math.min(120, displayWidth(renderRow(headers)))));
  console.log(renderRow(headers));
  console.log(rule);
  for (const row of rows) console.log(renderRow(row));
  console.log(rule);
  console.log(
    '合计 ' + report.summary.total + ' 项：通过 ' + report.summary.pass +
      ' / 失败 ' + report.summary.fail + ' / 跳过 ' + report.summary.skipped
  );
}

function timestamp() {
  const now = new Date();
  const pad = (value, length) => String(value).padStart(length || 2, '0');
  return (
    now.getFullYear() +
    pad(now.getMonth() + 1) +
    pad(now.getDate()) +
    '-' +
    pad(now.getHours()) +
    pad(now.getMinutes()) +
    pad(now.getSeconds())
  );
}


function judgeLongTasks(desktop) {
  const snap = desktop && desktop.finalSnapshot;
  if (!snap || !snap.available) {
    skip('B2-1', '长任务单条最大耗时', '页面没有注入 __perf 探针');
    skip('B2-2', '>50ms 长任务数量', '页面没有注入 __perf 探针');
    return;
  }
  const supported = snap.supported || {};
  if (supported.longtask === false) {
    skip('B2-1', '长任务单条最大耗时', '浏览器不支持 longtask（supported=' + JSON.stringify(supported) + '）');
    skip('B2-2', '>50ms 长任务数量', '浏览器不支持 longtask');
    return;
  }
  const firstReadyAt = Number(snap.firstReadyAt);
  if (!Number.isFinite(firstReadyAt)) {
    skip('B2-1', '长任务单条最大耗时', '缺少 firstReady 标记，无法切分「首屏后」窗口');
    skip('B2-2', '>50ms 长任务数量', '缺少 firstReady 标记，无法切分「首屏后」窗口');
    return;
  }
  const windowEnd = firstReadyAt + LONG_TASK_WINDOW;
  const endAt = Number(snap.endAt) || Number(snap.now) || windowEnd;
  const all = snap.longtasks || [];
  const inWindow = all.filter((task) => task.start >= firstReadyAt && task.start <= Math.min(windowEnd, endAt));
  const beforeReady = all.filter((task) => task.start < firstReadyAt);
  const over50 = inWindow.filter((task) => task.dur > 50);
  const maxDur = inWindow.reduce((max, task) => Math.max(max, task.dur), 0);
  const top = inWindow
    .slice()
    .sort((a, b) => b.dur - a.dur)
    .slice(0, 5)
    .map((task) => task.dur + 'ms@' + task.start)
    .join('、');
  const windowMs = Math.max(0, Math.min(windowEnd, endAt) - firstReadyAt);
  const detail =
    '观察窗口 ' + (windowMs / 1000).toFixed(1) + 's（首屏后 ' + (LONG_TASK_WINDOW / 1000) + 's）；' +
    '窗口内长任务 ' + inWindow.length + ' 个、首屏前 ' + beforeReady.length + ' 个；TOP ' + (top || '无');
  assertAtMost(
    'B2-1',
    '长任务单条最大耗时（首屏后 ' + (LONG_TASK_WINDOW / 1000) + 's 窗口）',
    maxDur,
    BUDGET.longTaskMaxMs,
    'ms',
    detail
  );
  assertAtMost(
    'B2-2',
    '>50ms 长任务数量（首屏后 ' + (LONG_TASK_WINDOW / 1000) + 's 窗口）',
    over50.length,
    BUDGET.longTaskOver50Max,
    ' 个',
    detail
  );
}

/* ------------------------------------------------------------------ */
/* main                                                                */
/* ------------------------------------------------------------------ */
async function main() {
  console.log('[info] perf_check 启动：base=' + BASE + '，budget=' + BUDGET_NAME + '，out=' + OUT);

  setStage('前置检查');
  const health = await fetchJson(BASE + '/api/health').catch(() => ({ status: 0 }));
  if (health.status !== 200) {
    console.error('[错误] 站点不可用：' + BASE + '/api/health 返回 HTTP ' + health.status);
    console.error('       先起本地 mock-api + preview（见 --help），或换一个 --base。');
    process.exit(2);
  }
  console.log('[info] /api/health OK');

  // 会话 A（1440x900）：B1 / B2 / B4 / B5 / B6 / B7 / B12
  let desktop = {};
  {
    const profile = fs.mkdtempSync('/tmp/perf-check-profile-');
    // A 会话用基准端口，B 会话用 PORT+1：避免上一个 chromium 还没完全退出时端口被占
    const launched = await launchSession(profile, PORT);
    const session = launched.session;
    const cdp = launched.cdp;
    try {
      await preparePage(cdp);
      desktop = await measureDesktop(cdp);
    } finally {
      await closeBrowser(cdp, session.child);
      cleanupProfile(profile);
      await sleep(800);
    }
  }

  // 会话 B（390x844）：B1 / B6 / B7 + B13 reduced-motion
  let mobile = {};
  if (SKIP_MOBILE) {
    console.log('[info] --skip-mobile：跳过 390x844 与 reduced-motion 会话');
  } else {
    const profile = fs.mkdtempSync('/tmp/perf-check-profile-');
    const launched = await launchSession(profile, PORT + 1);
    const session = launched.session;
    const cdp = launched.cdp;
    try {
      await preparePage(cdp);
      mobile = await measureMobile(cdp);
    } finally {
      await closeBrowser(cdp, session.child);
      cleanupProfile(profile);
    }
  }

  setStage('判定');
  judgeLongTasks(desktop);
  judgeRaf(desktop, 'desktop');
  judgePaint(desktop);
  judgeDom(desktop, 'desktop');
  judgeImages(desktop, 'desktop');
  judgeLightbox(desktop);
  judgeLeak(desktop);
  if (SKIP_MOBILE) {
    const skippedIds = [
      'B1-mean-mobile', 'B1-slow-mobile', 'B6-dom-mobile', 'B6-cards-mobile', 'B6-more-mobile',
      'B7-bytes-mobile', 'B7-single-mobile', 'B7-strategy-mobile', 'B13-anim', 'B13-functional'
    ];
    for (const id of skippedIds) skip(id, '移动视口 / reduced-motion 断言', '--skip-mobile 跳过');
  } else {
    judgeRaf(mobile, 'mobile');
    judgeDom(mobile, 'mobile');
    judgeImages(mobile, 'mobile');
    judgeReducedMotion(mobile);
  }

  const summary = { total: CHECKS.length, pass: 0, fail: 0, skipped: 0 };
  for (const item of CHECKS) summary[item.status] += 1;
  const exitCode = summary.fail === 0 || REPORT_ONLY ? 0 : 1;
  const env = {
    base: BASE,
    budget: BUDGET_NAME,
    chrome: CHROME,
    chromeVersion: null,
    debugPorts: SKIP_MOBILE ? [PORT] : [PORT, PORT + 1],
    node: process.version,
    viewports: SKIP_MOBILE ? ['1440x900'] : ['1440x900', '390x844'],
    serviceWorkerBypassed: true,
    longTaskWindowMs: LONG_TASK_WINDOW,
    rafSampleMs: RAF_SAMPLE_MS,
    leakCycles: LEAK_CYCLES,
    firstScreenImageCount: FIRST_SCREEN_IMAGE_COUNT,
    memAvailableMB: memAvailableMB(),
    chromium: chromiumRss(),
    reportOnly: REPORT_ONLY
  };
  const report = {
    tool: 'perf_check',
    version: 1,
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - STARTED,
    env,
    thresholds: BUDGET,
    summary: { ...summary, exitCode },
    failed: CHECKS.filter((item) => item.status === 'fail').map((item) => item.id + ' ' + item.label),
    checks: CHECKS,
    metrics: {
      desktop: { viewport: '1440x900', ...desktop },
      mobile: SKIP_MOBILE ? { skipped: true } : { viewport: '390x844', ...mobile }
    },
    diagnostics
  };
  // pageMetrics / perfMark 之类页面函数在 metrics 里出现也没关系（JSON 里是可读字符串）
  const file = path.join(OUT, 'perf-' + timestamp() + '.json');
  fs.writeFileSync(file, JSON.stringify(report, null, 2) + '\n');
  printSummary(report);
  console.log('');
  console.log('输出文件：' + file);
  console.log('耗时：' + ((Date.now() - STARTED) / 1000).toFixed(1) + 's');
  if (summary.fail > 0) {
    console.log('失败项：');
    for (const item of CHECKS.filter((entry) => entry.status === 'fail')) {
      console.log('  - ' + item.id + ' ' + item.label + ' :: ' + item.actual + '（阈值 ' + item.limit + '）');
    }
  }
  if (REPORT_ONLY) console.log('[info] --report-only：不做阈值判定，退出码固定 0');
  process.exit(exitCode);
}

main().catch((error) => {
  console.error('perf_check 失败：', error);
  if (diagnostics.length) {
    console.error('诊断：', JSON.stringify(diagnostics, null, 2));
  }
  process.exit(2);
});
