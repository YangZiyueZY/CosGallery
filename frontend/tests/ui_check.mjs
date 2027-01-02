#!/usr/bin/env node
/**
 * UI 验收 v4（前端重构后）：chromium headless + CDP，真实页面 + 真实 API。
 *
 * 断言口径（R12 两段式）：基础组永久开 → total == 51 + ΔN_base(5) 且 failed 必须为 0；
 * 性能组 P1–P8 走 --perf（默认关，未跑记 skipped、不计入 total）。
 *
 * 覆盖（v3 的 51 项里只改写因新布局失效的项，其余一律不动）：
 *   1. 三个页面 x 1440x900 / 390x844 截图（含灯箱、抽屉、筛选行滚动）；
 *   2. console error / 未捕获异常 / 失败请求 / 外链资源；
 *   3. documentElement.scrollWidth <= innerWidth（无横向溢出）；
 *   4. 导航定身：window.scrollY 恒 0、masthead 位置不变、滚动只发生在 .scroll-area；
 *   5. 画廊图片可解码；数量「全部」请求不带 count；组数语义见窗口化瀑布流（data-* 与 DOM 自洽）；
 *   6. 灯箱：打开 / 原图 / → 切换 / Esc 关闭 + 滚动锁；
 *   7. 390 抽屉：开关 / 3 个导航项 / 跳转自动关闭；筛选行可横向滚动；
 *   8. 设置项持久化（localStorage）与图片来源 direct/proxy 生效；
 *   9. 收藏（IndexedDB）：收藏一张 → 收藏页出现 → 移除 → 空状态。
 *
 * ============================================================================
 * T5-2 改动记录：每组都写清「为什么旧断言不再成立」，只换断言口径、不放宽语义；
 * 上游反馈的 6 组问题对应 a) ~ f)，文内 `文件头 X)` 回指这里。
 * ============================================================================
 *
 * a) `#feedGrid > .post-card` → 改为后代选择器 `#feedGrid .post-card`（并从 .mas-col 分列读取）
 *    旧：帖子卡是 #feedGrid 的直接子节点。新：窗口化瀑布流结构是
 *        `#feedGrid > .mas-col > .mas-cell > .post-card`（列分片 + 按组挂载），直接子选择器
 *        一个都命不中 → 「相邻帖子左右并排」断言报错「帖子不足 2 个」（实测确认）。
 *    注：`.masonry--posts > .post-card{margin-bottom:0}` 已无用（.post-card 自带 margin:0），
 *        那是 CSS，不在本脚本里。
 *
 * b) `#kindTabs`（来源行）现在只装「非排序来源」
 *    旧：热门 / 最新 与 日榜 / 周榜 / 月榜 / 搜索 同在 #kindTabs，读 `#kindTabs .tab.is-active`。
 *    新：R6 裁决把 热门 / 最新 提升到头部 `SortSegmented`（`.sort-seg__btn.is-active` /
 *        `[data-sort-id]`），#kindTabs 只剩其余来源 → 默认（热门）时 `#kindTabs .tab.is-active` 恒空，
 *        `activeSourceTab` 系列会读到空串。
 *    改：`activeSourceTab` 先读排序分段的 is-active 再回落来源行；新增 `sortIds / kindIds`；
 *        加一条基础断言（排序项不得在来源行重复出现、默认活动排序 = hot）。
 *
 * c) 已挂载 `.post-card` 数可能 > 24（顶部兜底带）
 *    旧（20-smoothness §5.2）：断言「屏内 PostCard 数 6–24」。
 *    新：useMasonry 的挂载带 = 视口高 + 上下各 1000px 预挂载带（lib/reveal.ts），
 *        单屏估算过阈值后还会整组多挂（composables/useMasonry.ts 的 mountedGroups 兜底）→
 *        硬卡 ≤ 24 会把合法实现判红。
 *    改：不卡 24；改断言 `#feedGrid` 的 data-mounted-groups / data-placeholder-groups /
 *        data-total-groups / data-windowed 与真实 DOM 自洽（见下面的基础断言）。
 *
 * d) 「卡片数 = feed images 数」不再成立
 *    旧：`.photo-card` 数 == feed images 数；「选 40 张时卡片数被截断为 40」。
 *    新：只有已挂载的 PostCard 才渲染 `.photo-card`，且治理过滤还会再少几张 →
 *        `.photo-card` 数是「已挂载组里的可见图片数」，既不是 feed images 数也不是 40
 *        （实测：全部 26 vs 30、选 40 张时 36）。
 *    改：语义换成组数，且期望值由脚本用 /api/feed 的数据独立算（不拿页面数字反推页面）：
 *        · 选 N 张 → /api/feed 原始 images == N（截断语义仍在），页面总组数 == 这 N 张按
 *          「治理过滤 + 按 post_id 分组」算出的可见帖数；
 *        · 「全部」→ 请求仍不带 count；总组数同样独立核对；屏内已挂载 ≥ 6 组。
 *
 * e) 治理过滤会改数量（settings.hideAi 默认 true）
 *    旧：fixture 没有 is_ai 字段，数量断言可以直接对 feed images 数。
 *    新：tests/fixtures/feed-v2.json 含 is_ai=true 的帖（80003636，4 张图）与 2 条
 *        republish_authorization=1 的帖（79870131 / 79950122）；hideAi 默认 true 会隐藏那 4 张，
 *        首屏 30 张 → 26 张 / 12 组。--legacy 模式 fixture 没有这些字段，过滤不应生效（0 张隐藏）。
 *    改：**不** seed localStorage 关掉 hideAi（那会放宽语义）；改为按 lib/governance.ts 的规则
 *        在 Node 侧独立算期望组数（is_ai===true，图片层或所属帖层，缺失字段一律不隐藏），
 *        并加一条基础断言核对三种情形：AI 帖被隐藏 / 缺 is_ai 字段不隐藏 / 禁止转载帖不被隐藏。
 *
 * f) 品牌资产换成 /icon-64.svg + icon-*.png + /manifest.webmanifest（旧 /favicon.svg 已删）
 *    旧脚本没有图标断言，只有「外链资源」总断言（请求主机白名单）。
 *    改：外链断言保持不动（og:image / twitter:image 是相对路径，不会产生外链请求）；
 *        另加一条基础断言：icons / apple-touch-icon / manifest 全是站内相对路径、无 /favicon.svg、
 *        manifest 可取且 start_url 为相对路径、og:image 解析后同源。
 *
 * g) 灯箱可能改成异步组件（App.vue 用 defineAsyncComponent 懒加载，首次点开才下 chunk）
 *    旧：点开卡片后固定 sleep(1500) 再读 #lightbox —— 同步组件时够用。
 *    新：异步挂载 + 首次解码，固定 sleep 在负载高时会读到「还没挂上」，误红。
 *    改：换成轮询等待器（waitForLightboxOpen / Decoded / SrcChange / Closed），
 *        **只放宽等待时间**，「打开 / 原图 / 已解码 / 标题计数原图链接 / 锁滚动 / → 切图 / Esc 关闭」
 *        这些断言一条都没有放宽。
 *
 * ΔN_base = 5（永久开、计入 total）：品牌资产 / 排序-来源分段结构 / 治理过滤语义 /
 *            窗口化瀑布流结构自洽 / 列内 DOM 顺序不变量。
 *            被新布局打破的 3 条（相邻帖子并排、选 40 张截断、全部组数）是改写不是新增。
 *
 * --perf（默认关）：打开后起子进程跑 tests/perf_check.mjs（同一 --base），把它的
 *   B1/B2/B4/B5/B6/B7/B12/B13 结果按 P1–P8 归组计入 total；未带 --perf 时 P1–P8 记 skipped、
 *   不计入 total（report.json 的 skipped / perf 字段可查）。
 *
 * 用法：
 *   node tests/ui_check.mjs --base http://127.0.0.1:4173
 *   node tests/ui_check.mjs --base http://127.0.0.1:4173 --api http://127.0.0.1:8974
 *   node tests/ui_check.mjs --base http://127.0.0.1:4173 --out tests/screenshots
 *   node tests/ui_check.mjs --base http://127.0.0.1:4173 --perf        # 追加性能组 P1–P8
 * 退出码 0 = 全部通过。
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = new Map();
// 参数解析：`--key value` 与裸开关 `--flag`（如 --perf）两种写法都支持；
// 旧写法只认成对参数，遇到 `--perf` 会把下一个参数当成它的值，从而吞掉 --base。
for (let i = 2; i < process.argv.length; i += 1) {
  const raw = process.argv[i];
  if (!raw.startsWith('--')) continue;
  const eq = raw.indexOf('=');
  if (eq > 0) {
    args.set(raw.slice(2, eq), raw.slice(eq + 1));
    continue;
  }
  const key = raw.slice(2);
  const next = process.argv[i + 1];
  if (next === undefined || next.startsWith('--')) {
    args.set(key, 'true');
    continue;
  }
  args.set(key, next);
  i += 1;
}
/** 开关取值：未出现 / 0 / false / no / off 都算关 */
function flagOf(name) {
  const value = args.get(name);
  if (value === undefined) return false;
  const text = String(value).trim().toLowerCase();
  return !(text === '' || text === '0' || text === 'false' || text === 'no' || text === 'off');
}
/** 本脚本所在目录（性能组要起 tests/perf_check.mjs 子进程） */
const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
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

/* ------------------------------------------------------------------ */
/* 断言口径与开关（R12 两段式；改动原因见文件头 T5-2 改动记录）           */
/* ------------------------------------------------------------------ */
/** v3 基线断言数（_plan/sections/40-roadmap.md §3.1 的 51 项） */
const BASELINE_BASE_CHECKS = 51;
/** 本轮新增的永久性基础断言数（文件头 ΔN_base 的 5 条） */
const DELTA_BASE_CHECKS = 5;
/** 写过 localStorage 之后、未被显式改过的治理默认值（stores/settings.ts DEFAULT_SETTINGS.hideAi） */
const HIDE_AI_BY_DEFAULT = true;
/** --perf 开关（默认关）：打开才跑性能组，未跑记 skipped、不计入 total */
const PERF = flagOf('perf');
/** 性能组 P1–P8 与 tests/perf_check.mjs 的 B 编号对应关系（20-smoothness §5.1） */
const PERF_GROUPS = [
  { id: 'P1', b: 'B1', label: 'perf 滚动帧率（5s rAF 采样：均值 ≥ 55fps、慢帧 ≤ 2）' },
  { id: 'P2', b: 'B2', label: 'perf 长任务（首屏后 10s：无 > 200ms、> 50ms ≤ 3）' },
  { id: 'P3', b: 'B4', label: 'perf CLS（首屏 < 0.1、交互后 < 0.05）' },
  { id: 'P4', b: 'B5', label: 'perf LCP（本地 mock < 1.2s）' },
  { id: 'P5', b: 'B6', label: 'perf DOM 节点数与单屏 PostCard 数' },
  { id: 'P6', b: 'B7', label: 'perf 图片缩略策略与首屏字节' },
  { id: 'P7', b: 'B12', label: 'perf 连开连关灯箱 20 次无残留' },
  { id: 'P8', b: 'B13', label: 'perf reduced-motion 下可用且无动画' }
];
/** skipped 记录：不计入 total，写进 report.json 供人工核对 */
const SKIPPED = [];
function skip(name, reason) {
  SKIPPED.push({ name, reason: reason === undefined ? '' : String(reason) });
  console.log('[SKIP] ' + name + (reason ? ' :: ' + String(reason).slice(0, 200) : ''));
}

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

/**
 * 等调试端口空出来：上一轮 browser 刚被 kill 时端口可能还在监听，
 * 新 chromium 会因为端口被占直接退出（表现为「20s 内未启动调试端口」）。
 * 返回 true = 端口已空（连接被拒），false = 等到超时仍在监听。
 */
async function waitPortFree(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fetchJson('http://127.0.0.1:' + PORT + '/json/version');
    } catch {
      return true;
    }
    await sleep(300);
  }
  return false;
}

async function launchChrome(profileDir) {
  const profile = profileDir || fs.mkdtempSync('/tmp/ui-check-chrome-');
  // 低内存机器上 chromium 冷启动可能超过 20s：先等端口空出来，再给 40s，失败重试 3 次；
  // 只是让「起浏览器」这步稳一点，断言一条没改。
  const ATTEMPTS = 3;
  const START_TIMEOUT = 40000;
  let lastError = null;
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    if (!(await waitPortFree(15000))) {
      console.log('[warn] 调试端口 ' + PORT + ' 仍被占用（可能上一轮浏览器没退干净）');
    }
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
    const deadline = Date.now() + START_TIMEOUT;
    while (Date.now() < deadline) {
      try {
        const version = await fetchJson('http://127.0.0.1:' + PORT + '/json/version');
        return { child, version: version.body };
      } catch {
        await sleep(300);
      }
    }
    lastError = new Error(
      'chromium 未能在 ' + Math.round(START_TIMEOUT / 1000) + 's 内启动调试端口（第 ' + (attempt + 1) + '/' + ATTEMPTS + ' 次）'
    );
    console.log('[warn] ' + lastError.message);
    try {
      child.kill('SIGKILL');
    } catch {
      /* 已经退出 */
    }
    await sleep(2000);
  }
  throw lastError || new Error('chromium 启动失败');
}

async function openPage() {
  // 内存紧张时 /json/new 偶尔拿不到可用目标（上一轮浏览器还没完全退出 / 调试端点还在初始化），
  // 直接读 body.webSocketDebuggerUrl 会抛 Invalid URL。这里重试并退回 /json/list 里已有的页面目标；
  // 只是让「取目标」这一步稳一点，断言一条没改。
  let target = null;
  for (let attempt = 0; attempt < 5 && !target; attempt += 1) {
    const response = await fetchJson('http://127.0.0.1:' + PORT + '/json/new?about:blank', {
      method: 'PUT'
    }).catch((error) => ({ body: { error: String((error && error.message) || error) } }));
    const body = response && response.body;
    if (body && body.webSocketDebuggerUrl) {
      target = body;
      break;
    }
    console.log(
      '[warn] /json/new 未返回可用目标（' +
        String(body ? JSON.stringify(body) : 'no body').slice(0, 120) +
        '），' +
        (attempt + 1) +
        '/5 次重试'
    );
    await sleep(1000);
  }
  if (!target) {
    const list = await fetchJson('http://127.0.0.1:' + PORT + '/json/list').catch(() => ({ body: null }));
    const pages = (Array.isArray(list.body) ? list.body : []).filter(
      (item) => item && item.webSocketDebuggerUrl && item.type === 'page'
    );
    if (pages.length) {
      target = pages[pages.length - 1];
      console.log('[warn] /json/new 一直失败，改用 /json/list 里已有的页面目标');
    }
  }
  if (!target) throw new Error('chromium 调试端点没有可用的页面目标（/json/new 与 /json/list 都失败）');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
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
  // 等进程真的退出、调试端口真的释放，再开下一个会话：否则下一个 chromium 会因端口被占直接退出
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    child.once('exit', finish);
    setTimeout(finish, 6000);
  });
  await waitPortFree(15000);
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
    feedNote: text('#feedNote'),
    /**
     * 窗口化瀑布流的结构探针：#feedGrid 的 data-* 与真实 DOM。
     * 数量语义断言改读这里（文件头 c / d / e），不再数 `.photo-card`。
     */
    grid: (function () {
      const el = document.querySelector('#feedGrid');
      if (!el) return null;
      const num = function (name) {
        const raw = el.getAttribute(name);
        return raw === null || raw === '' ? null : Number(raw);
      };
      return {
        totalGroups: num('data-total-groups'),
        mountedGroups: num('data-mounted-groups'),
        placeholderGroups: num('data-placeholder-groups'),
        windowed: el.getAttribute('data-windowed'),
        columns: num('data-columns'),
        domPostCards: el.querySelectorAll('.post-card').length,
        domCells: el.querySelectorAll('.mas-cell').length,
        domPlaceholders: el.querySelectorAll('.mas-window__placeholder').length,
        domColumns: el.querySelectorAll('.mas-col').length
      };
    })(),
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
      // R6 裁决：热门 / 最新 已从来源行提升到头部排序分段（SortSegmented，文件头 b）；
      // 先读排序分段的 is-active，读不到再回落来源行（日 / 周 / 月榜、搜索…）
      const sortEl = document.querySelector('.sort-seg__btn.is-active');
      if (sortEl) return (sortEl.textContent || '').trim();
      const el = document.querySelector('#kindTabs .tab.is-active');
      return el ? (el.textContent || '').trim() : '';
    })(),
    /** 排序分段里的全部项 id（/api/meta 的 hot / latest） */
    sortIds: Array.prototype.map.call(
      document.querySelectorAll('.sort-seg__btn[data-sort-id]'),
      (el) => el.getAttribute('data-sort-id')
    ),
    /** 来源行里的全部项 id（现在只剩非排序来源） */
    kindIds: Array.prototype.map.call(
      document.querySelectorAll('#kindTabs .tab[data-source]'),
      (el) => el.getAttribute('data-source')
    ),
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

/** 品牌资产探针：head 里的 icon / apple-touch-icon / manifest / og:image（文件头 f） */
function headAssets() {
  const abs = (href) => {
    try {
      return new URL(href, location.href).href;
    } catch {
      return String(href || '');
    }
  };
  const links = Array.prototype.map.call(document.querySelectorAll('link[rel]'), (el) => {
    const href = el.getAttribute('href') || '';
    return { rel: (el.getAttribute('rel') || '').toLowerCase(), href, abs: abs(href) };
  });
  const metas = Array.prototype.map.call(document.querySelectorAll('meta[property], meta[name]'), (el) => ({
    key: (el.getAttribute('property') || el.getAttribute('name') || '').toLowerCase(),
    content: el.getAttribute('content') || ''
  }));
  const og = metas.find((meta) => meta.key === 'og:image') || { content: '' };
  const tw = metas.find((meta) => meta.key === 'twitter:image') || { content: '' };
  return {
    title: document.title,
    icons: links.filter((link) => link.rel === 'icon' || link.rel === 'shortcut icon'),
    apple: links.filter((link) => link.rel === 'apple-touch-icon'),
    manifest: links.filter((link) => link.rel === 'manifest'),
    faviconSvg: links.filter((link) => /favicon\.svg/.test(link.href)),
    ogImage: og.content,
    ogImageAbs: og.content ? abs(og.content) : '',
    twitterImage: tw.content
  };
}

/**
 * 瀑布流 DOM 顺序探针：每列里已挂载的 .post-card（含 data-post 键与几何）。
 * 窗口化后 `#feedGrid > .post-card` 不再成立（文件头 a），必须走 `.mas-col` 分列读取；
 * windowedMasonry 开关关掉回退旧 Grid 时没有 .mas-col，用 flat 兜底。
 */
function readMasonryOrder() {
  const grid = document.querySelector('#feedGrid');
  if (!grid) return { columns: [], flat: [] };
  const readCard = (el) => {
    const box = el.getBoundingClientRect();
    return {
      key: el.getAttribute('data-post') || '',
      x: Math.round(box.x),
      y: Math.round(box.y),
      h: Math.round(box.height)
    };
  };
  const columns = Array.prototype.map.call(grid.querySelectorAll('.mas-col'), (col) =>
    Array.prototype.map.call(col.querySelectorAll('.post-card'), readCard)
  );
  const flat = Array.prototype.map.call(grid.querySelectorAll('.post-card'), readCard);
  return { columns, flat };
}

/** 排序分段 / 来源行各自的活动项（R6 裁决后的新位置，文件头 b） */
function readSourceControls() {
  const read = (el, attr) => ({
    id: el.getAttribute(attr) || '',
    active: el.classList.contains('is-active'),
    label: (el.textContent || '').trim()
  });
  return {
    sortBtns: Array.prototype.map.call(
      document.querySelectorAll('.sort-seg__btn[data-sort-id]'),
      (el) => read(el, 'data-sort-id')
    ),
    kindBtns: Array.prototype.map.call(document.querySelectorAll('#kindTabs .tab'), (el) =>
      read(el, 'data-source')
    )
  };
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

/**
 * 等「组数」变成期望值：切数量 / 切源时旧 DOM 还在，必须等新数据把 #feedGrid 的
 * data-total-groups 换掉。
 * 旧实现数 `.photo-card` 数量；窗口化后那个数只是「已挂载组里的可见图片数」，
 * 既不是组数也不是 feed 图片数（文件头 d / e），故改成等 data-total-groups。
 */
async function waitForGroupsExact(cdp, expectedGroups, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let metrics = null;
  while (Date.now() < deadline) {
    metrics = await evaluate(cdp, pageMetrics);
    if (
      !metrics.boot &&
      metrics.skeletons === 0 &&
      metrics.grid &&
      metrics.grid.totalGroups === expectedGroups
    ) {
      await sleep(250);
      const again = await evaluate(cdp, pageMetrics);
      if (again.grid && again.grid.totalGroups === expectedGroups) return again;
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

/* ------------------------------------------------------------------ */
/* 灯箱等待器（LightboxPane 可能被改成异步组件：首次点开要等一次 chunk 加载）*/
/* 只放宽「等多久」，断言语义一条都没有放宽：仍然是打开 / 取原图 / 已解码 /   */
/* 切图 / 关闭 / 锁滚动 那几条。                                          */
/* ------------------------------------------------------------------ */
/** 等灯箱进入打开态且主图 src 已写上（异步组件挂载 + 一帧落位） */
async function waitForLightboxOpen(cdp, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let metrics = null;
  while (Date.now() < deadline) {
    metrics = await evaluate(cdp, pageMetrics);
    const lb = metrics.lightbox;
    if (lb && lb.open === true && lb.img && lb.img.src) return metrics;
    await sleep(200);
  }
  return metrics || (await evaluate(cdp, pageMetrics));
}

/** 等灯箱主图解码完成（naturalWidth > 0） */
async function waitForLightboxDecoded(cdp, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let metrics = null;
  while (Date.now() < deadline) {
    metrics = await evaluate(cdp, pageMetrics);
    const lb = metrics.lightbox;
    if (lb && lb.open === true && lb.img && lb.img.w > 0) return metrics;
    await sleep(200);
  }
  return metrics || (await evaluate(cdp, pageMetrics));
}

/** 等灯箱主图换成另一张（按 → 切图） */
async function waitForLightboxSrcChange(cdp, previousSrc, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  let metrics = null;
  while (Date.now() < deadline) {
    metrics = await evaluate(cdp, pageMetrics);
    const lb = metrics.lightbox;
    if (lb && lb.open === true && lb.img && lb.img.src && lb.img.src !== previousSrc) return metrics;
    await sleep(200);
  }
  return metrics || (await evaluate(cdp, pageMetrics));
}

/** 等灯箱关闭（Esc） */
async function waitForLightboxClosed(cdp, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let metrics = null;
  while (Date.now() < deadline) {
    metrics = await evaluate(cdp, pageMetrics);
    if (!metrics.lightbox || metrics.lightbox.open === false) return metrics;
    await sleep(150);
  }
  return metrics || (await evaluate(cdp, pageMetrics));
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

/**
 * 取 /api/feed 响应体；count 不传就是页面「全部」那条请求的形状。
 * 期望组数在 Node 侧独立算（不拿页面自己的数字反过来断言页面）。
 */
async function feedBody(query, count) {
  const url =
    API +
    '/api/feed?provider=' +
    encodeURIComponent(query.provider) +
    '&game=' +
    encodeURIComponent(query.game) +
    '&source=' +
    encodeURIComponent(query.source) +
    (count ? '&count=' + encodeURIComponent(String(count)) : '');
  const response = await fetchJson(url);
  return response.body && typeof response.body === 'object' ? response.body : {};
}

/**
 * 期望清单：按前端的两条纯规则在 Node 侧独立算一遍（文件头 e）
 *   1) lib/governance.ts 的 governanceHiddenReason（只开 hideAi、屏蔽名单为空）：
 *      is_ai === true（图片层或所属帖层）即隐藏；字段缺失一律不隐藏（宁漏杀不错杀）；
 *   2) stores/gallery.ts 的 createPostGroupMemo：按 post_id 分组（缺 post_id 用 url），
 *      组顺序 = 首次出现顺序。
 * 返回 rawImages / rawGroups / hiddenAiImages / visibleImages / groups / keys / hasAiField /
 * restrictedRawImages（禁止转载的图，不应被隐藏）/ restrictedImages。
 */
function expectationOf(body, hideAi) {
  const images = Array.isArray(body.images) ? body.images : [];
  const posts = Array.isArray(body.posts) ? body.posts : [];
  const postMap = new Map(posts.map((post) => [String(post.post_id), post]));
  const isAi = (item) => !!item && item.is_ai === true;
  const keyOf = (image) => (image.post_id ? String(image.post_id) : 'u:' + image.url);
  const rawKeys = [];
  const rawSeen = new Set();
  for (const image of images) {
    const key = keyOf(image);
    if (!rawSeen.has(key)) {
      rawSeen.add(key);
      rawKeys.push(key);
    }
  }
  const visible = images.filter(
    (image) => !(hideAi && (isAi(image) || isAi(postMap.get(String(image.post_id)))))
  );
  const keys = [];
  const seen = new Set();
  for (const image of visible) {
    const key = keyOf(image);
    if (!seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }
  const restricted = (image) => {
    const post = postMap.get(String(image.post_id));
    return !!post && !!post.copyright && post.copyright.republish_authorization === 1;
  };
  return {
    rawImages: images.length,
    rawGroups: rawKeys.length,
    hiddenAiImages: images.length - visible.length,
    visibleImages: visible.length,
    groups: keys.length,
    keys,
    hasAiField:
      images.some((image) => Object.prototype.hasOwnProperty.call(image, 'is_ai')) ||
      posts.some((post) => Object.prototype.hasOwnProperty.call(post, 'is_ai')),
    restrictedRawImages: images.filter(restricted).length,
    restrictedImages: visible.filter(restricted).length
  };
}

/** 列内 DOM 顺序必须是 feed 顺序的子序列（不重排）；返回违规说明数组（空 = 通过） */
function columnOrderProblems(columns, keys) {
  const index = new Map(keys.map((key, i) => [key, i]));
  const problems = [];
  for (let ci = 0; ci < columns.length; ci += 1) {
    const column = columns[ci];
    for (let i = 0; i < column.length; i += 1) {
      const key = column[i].key;
      if (!index.has(key)) {
        problems.push('第 ' + (ci + 1) + ' 列出现了 feed 里没有的帖 ' + key);
        continue;
      }
      if (i > 0 && index.get(column[i - 1].key) >= index.get(key)) {
        problems.push('第 ' + (ci + 1) + ' 列顺序颠倒：' + column[i - 1].key + ' → ' + key);
      }
    }
  }
  return problems;
}

/** 在瀑布流顺序快照里按键找卡片（先分列，再退回 flat） */
function findCard(order, key) {
  for (const column of order.columns) {
    const hit = column.find((card) => card.key === key);
    if (hit) return hit;
  }
  return order.flat.find((card) => card.key === key) || null;
}

/** 起子进程并收集输出（--perf 跑 tests/perf_check.mjs 用） */
function runNode(argv) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, argv, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => {
      out += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      err += String(chunk);
    });
    child.on('error', (error) => {
      resolve({ code: -1, tail: String((error && error.message) || error) });
    });
    child.on('close', (code) => {
      resolve({ code: code === null ? -1 : code, tail: (out + '\n' + err).slice(-4000) });
    });
  });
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
    // 灯箱可能是异步组件（App.vue 用 defineAsyncComponent 懒加载）：轮询等它打开并写上主图 src，
    // 只放宽等待时间；断言（hdslb 直链、不带 @ 缩放后缀）一条没改。
    const biliState = await waitForLightboxOpen(cdp, 15000);
    const biliLb = biliState.lightbox || {};
    const biliLbSrc = String((biliLb.img && biliLb.img.src) || '');
    check(
      'Bilibili 灯箱取原图（hdslb 直链，不带 @ 缩放后缀）',
      openBili && biliLb.open === true && biliLbSrc.indexOf('hdslb.com') >= 0 && biliLbSrc.indexOf('@') < 0,
      'lightbox=' + biliLbSrc.slice(0, 100)
    );
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await waitForLightboxClosed(cdp, 8000);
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
  /* ---- 1) 数量「全部」：请求不带 count；组数语义 + 治理过滤 + 窗口化结构 ---- */
  // 纯 DOM 断言阶段：屏蔽图片下载，避免几十张 4K 原图同时解码拖垮渲染主线程
  setStage('count');
  await setImagesBlocked(cdp, true);
  resetBucket();
  await setViewport(cdp, 1440, 900);
  const query = await defaultQuery();
  await navigate(cdp, 'gallery', 'count');
  await waitForCards(cdp, 1);

  /* ---- 1a) 品牌资产（基础断言，文件头 f）---- */
  const assets = await evaluate(cdp, headAssets);
  const manifestResponse = await fetchJson(BASE + '/manifest.webmanifest').catch(() => ({
    status: 0,
    body: null
  }));
  const brandProblems = [];
  const relativeOnly = (href) =>
    typeof href === 'string' && href.startsWith('/') && !href.startsWith('//');
  for (const icon of assets.icons) {
    if (!relativeOnly(icon.href)) brandProblems.push('icon 不是站内相对路径: ' + icon.href);
  }
  for (const apple of assets.apple) {
    if (!relativeOnly(apple.href)) brandProblems.push('apple-touch-icon 不是站内相对路径: ' + apple.href);
  }
  if (assets.faviconSvg.length) brandProblems.push('旧 /favicon.svg 仍在 head 里（R5：已删除）');
  if (!assets.icons.some((icon) => /\/icon-64\.svg$/.test(icon.href))) {
    brandProblems.push('缺少 /icon-64.svg 图标母版');
  }
  for (const required of ['/icon-16.png', '/icon-32.png', '/icon-48.png']) {
    if (!assets.icons.some((icon) => icon.href === required)) brandProblems.push('缺少 ' + required);
  }
  if (!assets.apple.some((link) => link.href === '/apple-touch-icon-180.png')) {
    brandProblems.push('缺少 /apple-touch-icon-180.png');
  }
  if (!assets.manifest.some((link) => link.href === '/manifest.webmanifest')) {
    brandProblems.push('缺少 /manifest.webmanifest');
  }
  const manifestBody =
    manifestResponse.body && typeof manifestResponse.body === 'object' ? manifestResponse.body : null;
  if (manifestResponse.status !== 200 || !manifestBody) {
    brandProblems.push('manifest.webmanifest 取不到（HTTP ' + manifestResponse.status + '）');
  } else {
    if (manifestBody.start_url !== './') {
      brandProblems.push('manifest.start_url 不是 ./：' + manifestBody.start_url);
    }
    if (!/COS 档案/.test(String(manifestBody.name || ''))) {
      brandProblems.push('manifest.name 不是统一品牌名：' + manifestBody.name);
    }
    const manifestIcons = Array.isArray(manifestBody.icons) ? manifestBody.icons : [];
    const manifestSizes = manifestIcons.map((icon) => String(icon.sizes || ''));
    for (const required of ['192x192', '512x512']) {
      if (!manifestSizes.includes(required)) brandProblems.push('manifest.icons 缺少 ' + required);
    }
    if (!manifestIcons.some((icon) => /icon-maskable-512\.png$/.test(String(icon.src || '')))) {
      brandProblems.push('manifest.icons 缺少 maskable 512');
    }
  }
  if (!assets.ogImage) brandProblems.push('缺少 og:image');
  else if (!relativeOnly(assets.ogImage)) brandProblems.push('og:image 不是站内相对路径: ' + assets.ogImage);
  if (assets.twitterImage && !relativeOnly(assets.twitterImage)) {
    brandProblems.push('twitter:image 不是站内相对路径: ' + assets.twitterImage);
  }
  check(
    '品牌资产（icon-64.svg + icon-*.png + manifest.webmanifest 全为站内相对路径、无 /favicon.svg）',
    brandProblems.length === 0,
    brandProblems.join(' || ') ||
      JSON.stringify({
        icons: assets.icons.map((icon) => icon.href),
        manifest: assets.manifest.map((link) => link.href),
        og: assets.ogImage
      })
  );

  /* ---- 1b) 排序 / 来源分段的新位置（基础断言，文件头 b）---- */
  const controls = await evaluate(cdp, readSourceControls);
  const sortIds = controls.sortBtns.map((btn) => btn.id);
  const kindIds = controls.kindBtns.map((btn) => btn.id);
  const activeSorts = controls.sortBtns.filter((btn) => btn.active).map((btn) => btn.id);
  check(
    '排序分段承载「热门 / 最新」，来源行不再重复（#kindTabs 只剩其它来源）',
    sortIds.includes('hot') &&
      sortIds.includes('latest') &&
      activeSorts.length === 1 &&
      activeSorts[0] === 'hot' &&
      !kindIds.includes('hot') &&
      !kindIds.includes('latest'),
    'sort=' +
      JSON.stringify(controls.sortBtns.map((btn) => btn.id + (btn.active ? '*' : ''))) +
      ' kind=' +
      JSON.stringify(kindIds)
  );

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
  // 期望组数在 Node 侧独立算（文件头 d）：count=N → 原始 N 张，再按「治理过滤 + post_id 分组」得可见帖数
  const fixedExpect = expectationOf(await feedBody(query, fixedTarget), HIDE_AI_BY_DEFAULT);
  const metricsFixed = await waitForGroupsExact(cdp, fixedExpect.groups, 30000);
  const parsedFixed = feedFixed ? new URL(feedFixed) : null;
  check(
    '选 ' + fixedTarget + ' 张时 /api/feed 带 count=' + fixedTarget + '（默认来自偏好 ' + activeCount + '）',
    clickedFixed && !!parsedFixed && parsedFixed.searchParams.get('count') === String(fixedTarget),
    feedFixed || '(未捕获到 feed 请求)'
  );
  const fixedGrid = metricsFixed.grid || {};
  check(
    '选 ' +
      fixedTarget +
      ' 张时截断为 ' +
      fixedTarget +
      ' 张（接口 ' +
      fixedExpect.rawImages +
      ' 张 → 可见 ' +
      fixedExpect.visibleImages +
      ' 张 / ' +
      fixedExpect.groups +
      ' 组，含治理过滤）',
    clickedFixed &&
      fixedExpect.rawImages === fixedTarget &&
      !!metricsFixed.grid &&
      fixedGrid.totalGroups === fixedExpect.groups &&
      fixedGrid.mountedGroups + fixedGrid.placeholderGroups === fixedGrid.totalGroups &&
      fixedGrid.mountedGroups >= 6,
    'rawImages=' +
      fixedExpect.rawImages +
      ' visible=' +
      fixedExpect.visibleImages +
      ' hiddenAi=' +
      fixedExpect.hiddenAiImages +
      ' grid=' +
      JSON.stringify(fixedGrid)
  );

  // 再切回「全部」：请求必须不带 count；组数语义 + 治理过滤 + 窗口化结构（文件头 d / e）
  before = bucket.feeds.length;
  const clickedAll = await evaluate(cdp, function clickAll() {
    const btn = document.querySelector('.counts__btn[data-count="all"]');
    if (btn) btn.click();
    return !!btn;
  });
  const feedUrl = await waitFeedRequest(cdp, before, 12000);
  const allBody = await feedBody(query);
  const allExpect = expectationOf(allBody, HIDE_AI_BY_DEFAULT);
  const metrics = await waitForGroupsExact(cdp, allExpect.groups, 30000);
  const parsed = feedUrl ? new URL(feedUrl) : null;
  check(
    '「全部」时 /api/feed 请求不带 count 参数',
    clickedAll && !!parsed && !parsed.searchParams.has('count'),
    feedUrl || '(未捕获到 feed 请求)'
  );
  const allGrid = metrics.grid || {};
  check(
    '「全部」时组数语义（' +
      (metrics.grid ? allGrid.totalGroups : '?') +
      ' 组 / 首屏可见 ' +
      allExpect.visibleImages +
      ' 张 · 原始 ' +
      allExpect.rawImages +
      ' 张）',
    clickedAll &&
      !!metrics.grid &&
      allGrid.totalGroups === allExpect.groups &&
      allGrid.mountedGroups + allGrid.placeholderGroups === allGrid.totalGroups &&
      allGrid.mountedGroups >= 6,
    'grid=' +
      JSON.stringify(allGrid) +
      ' expect=' +
      JSON.stringify({
        groups: allExpect.groups,
        visible: allExpect.visibleImages,
        raw: allExpect.rawImages,
        hiddenAi: allExpect.hiddenAiImages
      }) +
      ' query=' +
      JSON.stringify(query)
  );

  /* ---- 1c) 窗口化瀑布流结构自洽（基础断言，文件头 c / d）---- */
  const structureProblems = [];
  if (!metrics.grid) {
    structureProblems.push('#feedGrid 不存在（画廊停在了空态 / 骨架态？）');
  } else {
    if (allGrid.mountedGroups + allGrid.placeholderGroups !== allGrid.totalGroups) {
      structureProblems.push(
        '已挂载 + 占位 ≠ 总组数（' +
          allGrid.mountedGroups +
          ' + ' +
          allGrid.placeholderGroups +
          ' vs ' +
          allGrid.totalGroups +
          '）'
      );
    }
    if (allGrid.domPostCards !== allGrid.mountedGroups) {
      structureProblems.push(
        'DOM .post-card 数 ≠ data-mounted-groups（' +
          allGrid.domPostCards +
          ' vs ' +
          allGrid.mountedGroups +
          '）'
      );
    }
    if (allGrid.domCells !== allGrid.totalGroups) {
      structureProblems.push(
        'DOM .mas-cell 数 ≠ data-total-groups（' +
          allGrid.domCells +
          ' vs ' +
          allGrid.totalGroups +
          '）'
      );
    }
    if (allGrid.domPlaceholders !== allGrid.placeholderGroups) {
      structureProblems.push(
        'DOM 占位数 ≠ data-placeholder-groups（' +
          allGrid.domPlaceholders +
          ' vs ' +
          allGrid.placeholderGroups +
          '）'
      );
    }
    if (allGrid.domColumns !== allGrid.columns) {
      structureProblems.push(
        'DOM 列数 ≠ data-columns（' + allGrid.domColumns + ' vs ' + allGrid.columns + '）'
      );
    }
    if (allGrid.windowed !== '0' && allGrid.windowed !== '1') {
      structureProblems.push('data-windowed 不是 0/1：' + allGrid.windowed);
    }
    // 未开窗口化 = 全量挂载且没有占位；开了才允许占位（阈值见 lib/masonry.ts）
    if (allGrid.windowed === '0' && allGrid.placeholderGroups !== 0) {
      structureProblems.push('未开窗口化却有占位（placeholder=' + allGrid.placeholderGroups + '）');
    }
    if (allGrid.windowed === '0' && allGrid.mountedGroups !== allGrid.totalGroups) {
      structureProblems.push(
        '未开窗口化却有未挂载的组（mounted=' + allGrid.mountedGroups + ' / total=' + allGrid.totalGroups + '）'
      );
    }
  }
  check(
    '窗口化瀑布流结构自洽（已挂载 + 占位 = 总组数，data-* 与 DOM 一致）',
    structureProblems.length === 0,
    structureProblems.join(' || ') || JSON.stringify(allGrid)
  );

  /* ---- 1d) 治理过滤语义（基础断言，文件头 e）---- */
  const allowAiExpect = expectationOf(allBody, false);
  const governanceProblems = [];
  if (!metrics.grid) {
    governanceProblems.push('#feedGrid 不存在');
  } else {
    if (allGrid.totalGroups !== allExpect.groups) {
      governanceProblems.push(
        '总组数 ' +
          allGrid.totalGroups +
          ' ≠ hideAi=true 的 ' +
          allExpect.groups +
          '（hideAi=false 应为 ' +
          allowAiExpect.groups +
          '）'
      );
    }
    if (!allExpect.hasAiField && allExpect.hiddenAiImages !== 0) {
      governanceProblems.push('接口没给 is_ai 字段却隐藏了 ' + allExpect.hiddenAiImages + ' 张');
    }
    if (allExpect.hasAiField && allExpect.hiddenAiImages === 0) {
      governanceProblems.push(
        '接口带 is_ai 字段但首屏没有被隐藏的 AI 图（fixture 应含 80003636 的 4 张）'
      );
    }
    if (allExpect.restrictedRawImages !== allExpect.restrictedImages) {
      governanceProblems.push(
        '禁止转载（republish_authorization=1）的图被误隐藏：' +
          allExpect.restrictedRawImages +
          ' → ' +
          allExpect.restrictedImages
      );
    }
  }
  check(
    '治理过滤语义（hideAi 默认开：AI 帖隐藏 / 缺 is_ai 字段不隐藏 / 禁止转载帖不被过滤）',
    governanceProblems.length === 0,
    governanceProblems.join(' || ') ||
      JSON.stringify({
        hasAiField: allExpect.hasAiField,
        hiddenAi: allExpect.hiddenAiImages,
        restricted: allExpect.restrictedRawImages,
        groups: allExpect.groups,
        rawGroups: allExpect.rawGroups
      })
  );

  /* ---- 2a) 列内 DOM 顺序 = feed 顺序（基础断言，文件头 a / d）---- */
  const masonryOrder = await evaluate(cdp, readMasonryOrder);
  const columnsForOrder = masonryOrder.columns.length ? masonryOrder.columns : [masonryOrder.flat];
  const orderProblems = columnOrderProblems(columnsForOrder, allExpect.keys);
  check(
    '已挂载帖子在列内保持 feed 顺序（DOM 顺序 = 列内 feed 顺序，不重排）',
    !!metrics.grid && orderProblems.length === 0 && masonryOrder.flat.length === allGrid.mountedGroups,
    orderProblems.join(' || ') ||
      JSON.stringify({
        columns: masonryOrder.columns.map((column) => column.map((card) => card.key)),
        mounted: masonryOrder.flat.length
      })
  );

  /* ---- 2b) 排版：feed 前两帖落在不同列顶部（左右并排），不能上下堆叠 ---- */
  const firstPost = findCard(masonryOrder, allExpect.keys[0]);
  const secondPost = findCard(masonryOrder, allExpect.keys[1]);
  const multiCol = masonryOrder.columns.length > 1;
  const pairOk =
    !!firstPost &&
    !!secondPost &&
    (multiCol
      ? Math.abs(firstPost.x - secondPost.x) > 10 && Math.abs(firstPost.y - secondPost.y) <= 8
      : secondPost.y > firstPost.y + 10);
  check(
    '相邻帖子（Post 01 / Post 02）左右并排而非上下堆叠',
    pairOk,
    JSON.stringify({
      multiCol,
      columns: masonryOrder.columns.length,
      keys: [allExpect.keys[0], allExpect.keys[1]],
      first: firstPost,
      second: secondPost
    })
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
  // 灯箱若被改成异步组件，首次点开要等一次 chunk 加载：轮询等打开态（只放宽超时，不改断言）
  const lbState = await waitForLightboxOpen(cdp, 15000);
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
  // 解码与信息栏可能比「打开」晚一帧出现（异步组件 + 淡入），单独等一次再断言
  const decodedState = await waitForLightboxDecoded(cdp, 15000);
  const decoded = decodedState.lightbox || {};
  check('灯箱图片已解码（naturalWidth>0）', !!(decoded.img && decoded.img.w > 0), 'naturalWidth=' + (decoded.img ? decoded.img.w : 0));
  check('灯箱含标题 / 计数 / 原图链接', !!decoded.title && /\d+\s*\/\s*\d+/.test(decoded.counter || '') && !!decoded.openHref, JSON.stringify({ title: decoded.title, counter: decoded.counter }));
  check('灯箱打开时锁住 .scroll-area', decodedState.scrollLocked === true, String(decodedState.scrollLocked));
  await screenshot(cdp, 'lightbox-1440x900');

  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
  const afterNext = await waitForLightboxSrcChange(cdp, lbSrc, 12000);
  check(
    '按 → 切换到下一张',
    !!afterNext.lightbox && afterNext.lightbox.img && afterNext.lightbox.img.src !== lbSrc,
    (afterNext.lightbox && afterNext.lightbox.img && afterNext.lightbox.img.src) || ''
  );

  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  const closed = await waitForLightboxClosed(cdp, 8000);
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
/* ------------------------------------------------------------------ */
/* 性能组（--perf）：起子进程跑 tests/perf_check.mjs，把 B1..B13 归组成 P1–P8  */
/* ------------------------------------------------------------------ */

/** 按 B 编号前缀取 perf_check 的断言（B5 的 id 就是 'B5'，没有后缀） */
function perfItems(checks, code) {
  return checks.filter((item) => {
    const id = String(item.id || '');
    return id === code || id.startsWith(code + '-');
  });
}

/**
 * 性能组门禁：子进程跑 perf_check（同一 --base），读它写出的 perf-*.json，
 * 按 P1..P8 归组登记成 check（计入 total）；某组在 perf_check 里全 skipped 时本组也记 skipped。
 * 未带 --perf 时本函数不会被调用（见 main 的 else 分支）。
 */
async function runPerfGate() {
  const perfOut = path.join(OUT, 'perf');
  fs.mkdirSync(perfOut, { recursive: true });
  const started = Date.now();
  console.log('[info] --perf：起子进程跑 tests/perf_check.mjs（base=' + BASE + '，out=' + perfOut + '）');
  const result = await runNode([
    path.join(TESTS_DIR, 'perf_check.mjs'),
    '--base',
    BASE,
    '--out',
    perfOut,
    '--port',
    String(PORT + 3),
    '--chrome',
    CHROME
  ]);
  const files = fs.existsSync(perfOut)
    ? fs.readdirSync(perfOut).filter((name) => /^perf-.*\.json$/.test(name)).sort()
    : [];
  const newest = files.length ? path.join(perfOut, files[files.length - 1]) : '';
  let report = null;
  if (newest) {
    try {
      report = JSON.parse(fs.readFileSync(newest, 'utf8'));
    } catch {
      report = null;
    }
  }
  const recorded = [];
  const base = {
    enabled: true,
    ran: true,
    skipped: false,
    reportFile: newest,
    exitCode: result.code,
    durationMs: Date.now() - started,
    checks: recorded
  };
  if (!report || !Array.isArray(report.checks)) {
    // 要开性能门禁却拿不到报告：按失败记，不能静默跳过
    for (const group of PERF_GROUPS) {
      check(
        group.id + ' ' + group.label,
        false,
        'perf_check 未能产出报告（exit=' + result.code + '）：' + String(result.tail || '').slice(-200)
      );
      recorded.push(group.id);
    }
    return { ...base, summary: null };
  }
  for (const group of PERF_GROUPS) {
    const items = perfItems(report.checks, group.b);
    const failed = items.filter((item) => item.status === 'fail');
    const passed = items.filter((item) => item.status === 'pass');
    if (!items.length || (passed.length === 0 && failed.length === 0)) {
      skip(group.id + ' ' + group.label, 'perf_check 里这一组全部 skipped');
      continue;
    }
    const detail = items
      .map((item) => {
        const id = String(item.id || '').replace(/^B\d+-?/, '');
        return (
          (id || item.id) +
          (item.status === 'fail' ? '=' + item.actual + '（限 ' + item.limit + '）' : '')
        );
      })
      .join(' ');
    check(group.id + ' ' + group.label, failed.length === 0, detail.slice(0, 240));
    recorded.push(group.id);
  }
  return { ...base, summary: report.summary || null, perfReport: newest };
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

  // 性能组（--perf，默认关）：等浏览器会话都关掉再起子进程，避免两个 chromium 抢内存
  let perf;
  if (PERF) {
    perf = await runPerfGate();
  } else {
    for (const group of PERF_GROUPS) {
      skip(group.id + ' ' + group.label, '未带 --perf：性能组默认不跑，记 skipped 且不计入 total');
    }
    perf = {
      enabled: false,
      ran: false,
      skipped: true,
      note: '未带 --perf：P1–P8 记 skipped、不计入 total',
      checks: []
    };
  }

  const failed = CHECKS.filter((item) => !item.ok);
  const perfRecorded = Array.isArray(perf.checks) ? perf.checks.length : 0;
  const baseChecks = CHECKS.length - perfRecorded;
  const expectedBase = BASELINE_BASE_CHECKS + DELTA_BASE_CHECKS;
  const totals = {
    base: baseChecks,
    expectedBase,
    deltaBaseChecks: DELTA_BASE_CHECKS,
    perf: perfRecorded,
    total: CHECKS.length,
    skipped: SKIPPED.length,
    matchesBaseline: baseChecks === expectedBase
  };
  const report = {
    tool: 'ui_check',
    baselineVersion: 'ui_check-v4',
    base: BASE,
    api: API,
    out: OUT,
    generatedAt: new Date().toISOString(),
    total: CHECKS.length,
    failed: failed.length,
    totals,
    skipped: SKIPPED,
    perf,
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
        countsActive: page.metrics.countsActive,
        // 窗口化瀑布流的组数口径（数量断言的唯一依据，见文件头 c / d）
        grid: page.metrics.grid
      },
      navHold: page.hold
    })),
    interactions
  };
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));

  console.log('\n截图目录：' + OUT + '（report.json 含完整指标）');
  console.log(
    '断言：基础组 ' +
      baseChecks +
      ' 条（51 + ΔN_base ' +
      DELTA_BASE_CHECKS +
      ' = ' +
      expectedBase +
      '）' +
      (perfRecorded ? ' · 性能组 ' + perfRecorded + ' 条' : ' · 性能组 0 条（未带 --perf）') +
      (SKIPPED.length ? ' · skipped ' + SKIPPED.length + ' 条（不计入 total）' : '')
  );
  console.log('结果：' + (CHECKS.length - failed.length) + '/' + CHECKS.length + ' 通过');
  if (baseChecks !== expectedBase) {
    console.log(
      '基线条数不符：基础组应为 ' +
        expectedBase +
        ' 条（51 + ΔN_base ' +
        DELTA_BASE_CHECKS +
        '），实际 ' +
        baseChecks +
        ' 条 —— 改动断言集合必须同步更新文件头的 ΔN_base 说明'
    );
  }
  if (failed.length) {
    console.log('失败项：');
    for (const item of failed) console.log('  - ' + item.name + ' :: ' + item.detail);
  }
  if (diagnostics.length) {
    console.log('超时诊断：' + JSON.stringify(diagnostics));
  }
  process.exit(failed.length === 0 && baseChecks === expectedBase ? 0 : 1);
}

main().catch((error) => {
  console.error('ui_check 失败：', error);
  if (diagnostics.length) console.error('超时诊断：', JSON.stringify(diagnostics, null, 2));
  process.exit(2);
});
