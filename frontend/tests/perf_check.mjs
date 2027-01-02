#!/usr/bin/env node
/**
 * 性能验收脚本（perf_check）—— 按 _plan/sections/20-smoothness.md §1 的预算表实测，
 * 对应 §5.1 的 P1–P8 断言组；所有阈值集中在下面的 BUDGETS 常量里，便于一处调整。
 *
 * 采集项（编号与预算表一致）：
 *   B1  滚动帧率：页内 rAF 采样（默认 5s，驱动 .scroll-area 滚动）→ mean / p95 / 慢帧数
 *       + 空闲 rAF 基线（同样时长、不滚动）→ 报告里同时给绝对 fps 与「滚动 / 空闲」比值
 *   B2  长任务：首屏后观察窗口（默认 10s）内 >200ms 条数、>50ms 条数
 *   B4  CLS：首屏窗口 + 交互后窗口（用页内 performance.mark 分段累加 layout-shift）
 *   B5  LCP：本地 mock 阈值（1200ms；4G 的 2500ms 留给手工 Lighthouse）。
 *       注意：图片若来自公网 CDN，LCP 会带上网络与代理抖动 → 用 mock-api 的
 *       --image-mode local（或 ?local=1）把图片换成本机 /mock-images/ 托管再测，
 *       报告的 env.imageMode 会记录这一轮用的是哪一档
 *   B6  DOM 节点数：首屏 / 加载更多一次之后 + 单屏已挂载 PostCard 数 + backdrop-filter 元素数诊断
 *   B7  首屏图片字节：前 12 张合计 / 单张缩略图字节 / 缩略策略命中 / 灯箱原图字节
 *   B12 泄漏探针：连开连关灯箱 20 次 → ghost 元素、getAnimations()（轮询等待归零，最多 2000ms，
 *       超时仍未归零才算残留）、window.__cosCleanupProbe 计数增长
 *   B13 reduced-motion：Emulation.setEmulatedMedia 切 reduce 后 → 无 transform/opacity 运行动画 + 功能可用
 *   GPU 是否真的启用（非编号项，随报告输出）：浏览器级 CDP SystemInfo.getInfo 读
 *       gpu.featureStatus / devices / auxAttributes.glRenderer（chrome://gpu 的数据源），
 *       加页内 WebGL 渲染器串，落盘到 env.gpu，并登记 GPU-process / GPU-hardware 两条检查。
 *
 * GPU 策略（--gpu，默认 auto = 开启 GPU）：
 *   历史：本脚本此前一直带 --disable-gpu，等于纯软件光栅化，测出来的帧率不是应用的问题，
 *   而是「软件合成」的问题。现在默认开启 GPU，并如实记录到底有没有拿到硬件加速。
 *   · auto / vulkan（默认）：--use-gl=angle --use-angle=vulkan --enable-features=Vulkan
 *     --enable-gpu-rasterization --ignore-gpu-blocklist（headless 即可，不需要 X）
 *     ——本机 Raspberry Pi 5（Broadcom V3D）只有这条路能拿到真硬件 GPU：
 *     glRenderer = "ANGLE (Broadcom, Vulkan 1.3.354 (V3D 4.2.14.0), V3DV Mesa)"。
 *   · gl：ANGLE/GL（需要 X：没有 DISPLAY 时自动起一个 Xvfb）。本机走这条路是 Mesa
 *     llvmpipe（软件 GL）——GPU 进程启用但**不是**硬件光栅化，报告会如实标出。
 *   · swiftshader（--swiftshader）：ANGLE/SwiftShader 软件 GL，纯回退档。
 *   · off（--no-gpu / --disable-gpu）：旧行为，加 --disable-gpu 纯软件合成，只用于对比。
 *
 * B1 自校准（为什么不是「放宽标准」）：
 *   绝对帧率同时受「应用是否流畅」和「这台机器/这次负载能不能出 60 帧」影响。
 *   一台只能出 30 帧空闲帧率的机器，无论应用多好都不可能量到 55fps；反过来空闲能出
 *   60 帧而滚动掉到 40 帧，才是真的应用问题。所以：先量一段**空闲 rAF 基线**（不滚动、
 *   同样时长），若基线 ≥ BUDGET.rafIdleBaselineMinFps（strict 50fps）才用绝对帧率断言
 *   （B1-mean / B1-slow 与原来完全一致）；基线低于这个值说明这台机器本身出不了 60 帧，
 *   此时改用比值断言：滚动 / 空闲 ≥ BUDGET.rafScrollIdleRatioMin（strict 0.85），
 *   即「滚动不比空闲明显掉帧」。绝对阈值一条没动，只是换了一把可复现的尺子，
 *   并且报告里两把尺子的数字都留着（metrics.raf / metrics.rafIdle / B1 的 detail）。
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

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 脚本所在目录与仓库根（git 状态、默认输出目录都以仓库根为基准） */
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..');

/* ------------------------------------------------------------------ */
/* 阈值（20-smoothness §1 目标值；strict 为验收档，loose 为放宽档）      */
/* ------------------------------------------------------------------ */
const BUDGETS = {
  strict: {
    // B1 滚动帧率：连续滚动 5s，均值 ≥ 55fps，慢帧（<50fps）≤ 2 帧
    rafMeanFpsMin: 55,
    rafSlowFps: 50,
    rafSlowFramesMax: 2,
    // B1 自校准门槛（见文件头「B1 自校准」）：空闲基线 ≥ 50fps 才允许用绝对帧率判定，
    // 否则用「滚动 / 空闲 ≥ 0.85」的比值判定——不是放宽标准，而是让慢机器也能得出可复现结论
    rafIdleBaselineMinFps: 50,
    rafScrollIdleRatioMin: 0.85,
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
    // B7 单图体积：首屏 12 张合计 ≤ 1MB；640w 缩略 ≤ 80KB；400w 缩略 ≤ 45KB；灯箱原图 ≤ 2.5MB；
    //    微博图床（sinaimg）单列一档：见 thumbBytesMaxWeibo
    firstScreenImageBytesMax: 1024 * 1024,
    thumbBytesMax640: 80 * 1024,
    thumbBytesMax400: 45 * 1024,
    // 微博图床（*.sinaimg.cn）没有 OSS 的质量 / 格式参数，只有固定档位，出不了 webp：
    // 网格档按「清晰度优先」定为 /mw1024/（36 张真实图实测 71 KB ~ 642 KB、p50 292 KB / max 642 KB），
    // 够不着 80 KB 的 640w 预算。单张上限按实测最大值留 ~20% 余量取 768 KB：/mw1024/ 全部 36 张
    // 都过；再往上放大到 /mw2000/（p50 555 KB / max 1467 KB）会立刻判红——这条是「别偷偷放大档位」
    // 的回归门禁，不是放宽（更小的 /mw720/ max 223 KB 当然也过）。
    thumbBytesMaxWeibo: 768 * 1024,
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
    rafIdleBaselineMinFps: 45,
    rafScrollIdleRatioMin: 0.75,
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
    // loose：mw1024 实测 max 642 KB ± 留余量到 1.2 MB（strict 的 768 KB 在抖动大的 CDN 上过紧）
    thumbBytesMaxWeibo: 1200 * 1024,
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
    '  --gpu auto|vulkan|gl|swiftshader|off  GPU 策略（默认 auto = 开启 GPU：ANGLE/Vulkan，见文件头）',
    '                           --gpu auto 会先各量一小段空闲帧率自校准（GPU 不一定更快），再把结果写进 env.gpuProbe',
    '  --swiftshader             等同 --gpu swiftshader：ANGLE/SwiftShader 软件 GL（回退档，不需要 X）',
    '  --no-gpu                  等同 --gpu off：加 --disable-gpu（纯软件光栅化，仅用于前后对比）',
    '  --gpu-probe-ms <ms>       --gpu auto 自校准探测里每个候选档位的空闲采样时长（默认 2000）',
    '  --no-gpu-probe            跳过 --gpu auto 自校准探测，直接按 auto 解析出的档位跑',
    '  --longtask-window <ms>    B2 长任务观察窗口（默认 10000）',
    '  --raf-ms <ms>             B1 帧率采样时长（默认 5000）',
    '  --raf-idle-ms <ms>        B1 空闲 rAF 基线采样时长（默认跟 --raf-ms 一致）',
    '  --leak-cycles <n>         B12 连开连关灯箱次数（默认 20）',
    '  --anim-settle <ms>        B12 等待 getAnimations() 归零的最长时间（默认 2000，超时才算残留）',
    '  --step-timeout <ms>       单步 CDP 超时（默认 120000）',
    '  --skip-mobile             跳过 390x844 与 reduced-motion 会话（调试用，会少若干断言）',
    '  --help                    打印本帮助',
    '',
    '前置（本地联调示例）：',
    '  node tests/mock-api.mjs --port 8974                 # 图片走真实 CDN',
    '  node tests/mock-api.mjs --port 8974 --image-mode local  # 图片走本机 /mock-images/（LCP 去网络化）',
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
const RAF_IDLE_MS = Number(args.get('raf-idle-ms') || RAF_SAMPLE_MS);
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

/* ------------------------------------------------------------------ */
/* GPU 策略：默认开启 GPU（历史默认的 --disable-gpu 是纯软件光栅化）      */
/* ------------------------------------------------------------------ */
const XVFB_BIN = '/usr/bin/Xvfb';
const VULKAN_ICD_DIR = '/usr/share/vulkan/icd.d';

/** 这台机器上可用的 Vulkan ICD（有 = ANGLE/Vulkan 有机会拿到硬件 GPU） */
function vulkanIcds() {
  try {
    return fs.readdirSync(VULKAN_ICD_DIR).filter((name) => name.endsWith('.json')).sort();
  } catch {
    return [];
  }
}

/** --gpu / --swiftshader / --no-gpu → 实际使用的档位 */
function resolveGpuMode() {
  if (args.has('swiftshader')) return 'swiftshader';
  if (args.has('no-gpu') || args.has('disable-gpu')) return 'off';
  const raw = String(args.get('gpu') || 'auto').trim().toLowerCase();
  if (['off', 'none', 'disabled', 'software', '0', 'false'].includes(raw)) return 'off';
  if (['swiftshader', 'sw', 'softgl'].includes(raw)) return 'swiftshader';
  if (['gl', 'angle-gl', 'opengl', 'x11', 'egl'].includes(raw)) return 'gl';
  if (['vulkan', 'angle-vulkan', 'vk'].includes(raw)) return 'vulkan';
  // auto：有 Vulkan ICD 就走 ANGLE/Vulkan（headless 可用；本机 Raspberry Pi 5 上 V3DV 是唯一
  // 真硬件路径），否则退到 ANGLE/GL（需要 X，会自动起 Xvfb），都没有就纯软件（报告里如实标出）
  if (vulkanIcds().length) return 'vulkan';
  if (process.env.DISPLAY || fs.existsSync(XVFB_BIN)) return 'gl';
  return 'off';
}

/** 实际使用的 GPU 档位：--gpu auto 时会被 probeGpuModes() 的自校准探测改写（见 main） */
let GPU_MODE = resolveGpuMode();
const GPU_MODE_REQUESTED = args.has('swiftshader')
  ? 'swiftshader'
  : args.has('no-gpu') || args.has('disable-gpu')
    ? 'off'
    : String(args.get('gpu') || 'auto');
/** auto 档自校准探测：起一个会话量这么久的空闲 rAF（--no-gpu-probe 可关） */
const GPU_AUTO_PROBE_MS = Number(args.get('gpu-probe-ms') || 2000);
/**
 * auto 档的 GPU 可用门槛：探测到的空闲帧率低于这个值就判定「这条 GPU 路径在这台机器上不能用」，
 * 回退到软件光栅化。20fps 是个宽松下限——本机 GPU 路径实测 0.12~0.30fps，软件 60fps，差两个数量级，
 * 门槛落在中间任何位置结论都一样，取 20 是为了不误伤「能用但只有 30fps」的正常机器。
 */
const GPU_AUTO_MIN_IDLE_FPS = Number(args.get('gpu-min-idle-fps') || 20);
const GPU_PROBE_SKIP = args.has('no-gpu-probe');

/** 各档位加给 chromium 的参数（--disable-gpu 只在 off 档出现） */
function gpuFlagsFor(mode) {
  if (mode === 'off') return ['--disable-gpu'];
  if (mode === 'swiftshader') {
    return ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];
  }
  if (mode === 'gl') return ['--use-gl=angle', '--use-angle=gl', '--enable-gpu-rasterization', '--ignore-gpu-blocklist'];
  return [
    '--use-gl=angle',
    '--use-angle=vulkan',
    '--enable-features=Vulkan',
    '--enable-gpu-rasterization',
    '--ignore-gpu-blocklist'
  ];
}
let GPU_FLAGS = gpuFlagsFor(GPU_MODE);

/** Xvfb：只有 --gpu gl（或 auto 落到 gl）且没有 DISPLAY 时才起，给 ANGLE/GL 一个 X 显示 */
let xvfbChild = null;
let xvfbDisplay = '';
async function ensureDisplay() {
  if (process.env.DISPLAY) return process.env.DISPLAY;
  if (GPU_MODE !== 'gl') return '';
  if (!fs.existsSync(XVFB_BIN)) return '';
  if (xvfbChild) return xvfbDisplay;
  const num = 90 + Math.floor(Math.random() * 8);
  xvfbDisplay = ':' + num;
  xvfbChild = spawn(XVFB_BIN, [xvfbDisplay, '-screen', '0', '1440x900x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
  xvfbChild.on('error', () => {
    xvfbChild = null;
    xvfbDisplay = '';
  });
  await sleep(900);
  console.log('[info] 已启动 Xvfb ' + xvfbDisplay + '（--gpu gl 需要 X 显示）');
  return xvfbDisplay;
}
function stopXvfb() {
  if (!xvfbChild) return;
  try {
    xvfbChild.kill('SIGKILL');
  } catch {
    /* 已经退出 */
  }
  xvfbChild = null;
  xvfbDisplay = '';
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

async function launchChrome(profileDir, port, flags) {
  const display = await ensureDisplay();
  const child = spawn(
    CHROME,
    [
      '--headless',
      '--remote-debugging-port=' + port,
      '--user-data-dir=' + profileDir,
      '--no-first-run',
      '--no-default-browser-check',
      '--no-sandbox',
      // 不再无条件 --disable-gpu：GPU 策略见文件头（默认开启；--gpu off 才回到纯软件光栅化）
      ...(flags || GPU_FLAGS),
      '--disable-dev-shm-usage',
      '--hide-scrollbars',
      '--force-device-scale-factor=1',
      '--window-size=1440,900',
      'about:blank'
    ],
    { stdio: ['ignore', 'ignore', 'pipe'], env: display ? { ...process.env, DISPLAY: display } : process.env }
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
async function launchSession(profileDir, port, flags) {
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await waitPortFree(port, 12000);
    let session = null;
    try {
      session = await launchChrome(profileDir, port, flags);
      const cdp = await openPage(port);
      return { session, cdp };
    } catch (error) {
      lastError = error;
      // 起了一半（chromium 起来了但 page target 建不出来）必须当场收掉：
      // 留着会占住调试端口 + 再吃几百 MB 内存，下一次 attempt 的 /json/new 直接 fetch failed，
      // 三次重试叠出 3 个浏览器后把首屏加载阶段拖到 15 分钟无响应（实测在 811MB 可用内存的机器上）。
      if (session && session.child) {
        try {
          session.child.kill('SIGKILL');
        } catch {
          /* 已经退了 */
        }
      }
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

/** 浏览器级 CDP（/json/version 的 webSocketDebuggerUrl）：SystemInfo.getInfo 只能在这一层调 */
async function openBrowserCdp(version) {
  const url = version && version.webSocketDebuggerUrl;
  if (!url) throw new Error('没有 browser webSocketDebuggerUrl');
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  return new CDP(ws, STEP_TIMEOUT);
}

/**
 * 「GPU 是否真的启用」——落盘到 report.env.gpu，并由 judgeGpu 登记成两条检查。
 *   · 浏览器级 CDP SystemInfo.getInfo：gpu.featureStatus（gpu_compositing / rasterization / webgl…）、
 *     gpu.devices、auxAttributes.glRenderer（chrome://gpu 页面上显示的就是这几个字段）
 *   · 页内 WebGL 渲染器串：第二个独立证据
 * 结论：enabled = GPU 进程在参与合成/光栅化；hardware = 光栅化是硬件实现（不是 llvmpipe / SwiftShader）。
 */
async function readGpuInfo(version, pageCdp) {
  const info = {
    requested: GPU_MODE_REQUESTED,
    mode: GPU_MODE,
    flags: GPU_FLAGS.slice(),
    display: process.env.DISPLAY || xvfbDisplay || null,
    featureStatus: null,
    devices: [],
    glRenderer: '',
    glVendor: '',
    glImplementation: '',
    webgl: null,
    rendererText: '',
    softwareRenderer: '',
    enabled: false,
    hardware: false,
    error: null
  };
  let browser = null;
  try {
    browser = await openBrowserCdp(version);
    const sys = await browser.send('SystemInfo.getInfo', {}, 20000);
    const gpu = (sys && sys.gpu) || {};
    info.featureStatus = gpu.featureStatus || null;
    info.devices = (gpu.devices || []).map((device) => ({
      vendor: device.vendorString || '',
      device: device.deviceString || '',
      driverVendor: device.driverVendor || ''
    }));
    const aux = gpu.auxAttributes || {};
    info.glRenderer = String(aux.glRenderer || '');
    info.glVendor = String(aux.glVendor || '');
    info.glImplementation = String(aux.glImplementationParts || '');
  } catch (error) {
    info.error = String((error && error.message) || error);
  } finally {
    try {
      if (browser) browser.ws.close();
    } catch {
      /* 已经关了 */
    }
  }
  try {
    info.webgl = pageCdp ? await evaluate(pageCdp, gpuRendererProbe) : null;
  } catch (error) {
    info.webgl = { webgl: false, renderer: '', vendor: '', error: String((error && error.message) || error) };
  }
  const features = info.featureStatus || {};
  const compositing = String(features.gpu_compositing || '');
  const rasterization = String(features.rasterization || '');
  info.enabled = /^enabled/.test(compositing) || /^enabled/.test(rasterization);
  info.rendererText = [info.glRenderer, (info.webgl && info.webgl.renderer) || ''].filter(Boolean).join(' | ');
  const software = /llvmpipe|softpipe|swiftshader|softgl|basic render driver/i.exec(info.rendererText);
  info.softwareRenderer = software ? software[0] : '';
  info.hardware = info.enabled && !!info.rendererText && !info.softwareRenderer;
  return info;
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

/**
 * 机器状态快照（load / 内存 / swap / 核数）写进 report.env.system。
 * 本机是 4 核 ARM，多人并行跑 vitest / preview / CDP 时 load 轻松 10+、swap 用掉几 GB；
 * 帧率与 LCP 的数字离开这些上下文就没法解释，所以每轮都留一份。
 */
function systemState() {
  const out = {
    at: new Date().toISOString(),
    cpuCount: os.cpus().length,
    loadavg: null,
    memTotalMB: null,
    memAvailableMB: null,
    swapTotalMB: null,
    swapFreeMB: null
  };
  try {
    const parts = fs.readFileSync('/proc/loadavg', 'utf8').trim().split(/\s+/);
    out.loadavg = parts.slice(0, 3).map(Number);
  } catch {
    /* 读不到就算了 */
  }
  try {
    const mem = fs.readFileSync('/proc/meminfo', 'utf8');
    const pick = (key) => {
      const match = new RegExp(key + ':\\s+(\\d+) kB').exec(mem);
      return match ? Math.round(Number(match[1]) / 1024) : null;
    };
    out.memTotalMB = pick('MemTotal');
    out.memAvailableMB = pick('MemAvailable');
    out.swapTotalMB = pick('SwapTotal');
    out.swapFreeMB = pick('SwapFree');
  } catch {
    /* 同上 */
  }
  return out;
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

/**
 * B1 空闲 rAF 基线：**不滚动、不碰 DOM**，只量这台机器 / 这次负载能出多少帧。
 * 用途见文件头「B1 自校准」：绝对帧率只有在空闲基线足够高时才有意义；
 * 基线本身很低时改用「滚动 / 空闲」比值判定，这样慢机器上也能得到可复现结论。
 */
function rafIdleProbe(ms) {
  return new Promise((resolve) => {
    const round2 = (value) => Math.round(value * 100) / 100;
    const frames = [];
    const start = performance.now();
    let last = start;
    const finish = () => {
      const list = frames.slice();
      const sorted = list.slice().sort((a, b) => a - b);
      const total = list.reduce((sum, value) => sum + value, 0);
      const meanMs = list.length ? total / list.length : 0;
      const p95Ms = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : 0;
      resolve({
        ok: true,
        frames: list.length,
        durationMs: Math.round(total),
        meanMs: round2(meanMs),
        meanFps: meanMs > 0 ? round2(1000 / meanMs) : 0,
        p95Ms: round2(p95Ms),
        p95Fps: p95Ms > 0 ? round2(1000 / p95Ms) : 0,
        slowFrames: list.filter((dt) => dt > 1000 / 50).length,
        maxFrameMs: round2(sorted[sorted.length - 1] || 0)
      });
    };
    const tick = (now) => {
      frames.push(now - last);
      last = now;
      if (now - start < ms) requestAnimationFrame(tick);
      else finish();
    };
    requestAnimationFrame(tick);
  });
}

/** 页内 WebGL 渲染器串：GPU 是否硬件加速的第二个独立证据（与 SystemInfo.getInfo 互校） */
function gpuRendererProbe() {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    if (!gl) return { webgl: false, renderer: '', vendor: '' };
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    return {
      webgl: true,
      renderer: String((ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) || ''),
      vendor: String((ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR)) || '')
    };
  } catch (error) {
    return { webgl: false, renderer: '', vendor: '', error: String(error) };
  }
}

/**
 * DOM 快照：节点数（B6）+ 单屏 PostCard 数 + backdrop-filter 元素数（A1 诊断）。
 *
 * backdrop-filter 计数以前是「遍历全部节点逐个 getComputedStyle」：首屏 ~970 节点 ×2 次
 * ≈ 283ms JS，并强制一次全量 recalcStyle——这些开销**本身就在 B2 的 10s 长任务窗口里**，
 * 会凭空造出 1–2 条 >50ms 长任务（w8-longtask 用 CDP Tracing 定位：窗口内
 * Runtime.evaluate 合计 593ms，其中两次 domSnapshot 各 ~283ms；Blink.Style.UpdateTime
 * 823ms / 53 次）。节点越多越贵，测的其实是脚本而不是应用。
 *
 * 现在改成**只扫样式表**：找出声明了 backdrop-filter 的规则，再按选择器数命中元素，
 * 不做任何逐节点样式计算（毫秒级）。口径 =「被声明 backdrop-filter 的规则命中的元素数」，
 * 与最终 computed 值会有细微差异（媒体查询 / 后续覆盖），作为诊断足够且可复现；
 * 报告里同时给出命中规则数与扫描的规则总数，方便判断口径是否漂移。
 */
function domSnapshot() {
  const all = document.querySelectorAll('*');
  const area = document.querySelector('.scroll-area');
  const selectors = [];
  let rulesScanned = 0;
  try {
    const sheets = Array.prototype.slice.call(document.styleSheets);
    for (const sheet of sheets) {
      let rules;
      try {
        rules = sheet.cssRules;
      } catch (error) {
        continue; // 跨域样式表读不到 cssRules，跳过
      }
      const walk = (list) => {
        for (const rule of Array.prototype.slice.call(list || [])) {
          rulesScanned += 1;
          if ((rule.cssText || '').indexOf('backdrop-filter') >= 0 && rule.selectorText) {
            selectors.push(rule.selectorText);
          }
          if (rule.cssRules && rule.cssRules.length) walk(rule.cssRules);
        }
      };
      walk(rules);
    }
  } catch (error) {
    /* 拿不到样式表就按 0 记，不抛错 */
  }
  const matched = new Set();
  for (const selector of selectors) {
    let list;
    try {
      list = document.querySelectorAll(selector);
    } catch (error) {
      continue; // 选择器里有页面不支持的伪类之类，忽略
    }
    for (const el of Array.prototype.slice.call(list)) matched.add(el);
  }
  return {
    nodes: all.length,
    postCards: document.querySelectorAll('.post-card').length,
    photoCards: document.querySelectorAll('.photo-card').length,
    images: document.images.length,
    backdropFilterElements: matched.size,
    backdropFilterRules: selectors.length,
    styleRulesScanned: rulesScanned,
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
  const flag = status === 'pass' ? 'PASS' : status === 'fail' ? 'FAIL' : status === 'note' ? 'NOTE' : 'SKIP';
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
/**
 * note：只把环境事实记进报告，不做阈值判定（不计入 pass/fail，也不影响退出码）。
 * 用于「GPU 进程已启用但光栅化仍是软件实现」这类**不是应用缺陷、但必须如实说明**的情况。
 */
function note(id, label, actual, limit, detail) {
  return addCheck(id, label, 'note', actual, limit, detail);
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
  // 本地图片模式（mock-api --image-mode local / ?local=1）：mock 自己按 640w 出图，
  // URL 后缀即规格（.../mock-images/cos-01@640w.webp）。按同一口径认定为命中缩略策略，
  // kind 记成 mock-local，报告里能一眼看出这一轮走的是「本地图片」还是「真实 CDN」。
  if (parsed.pathname.indexOf('/mock-images/') >= 0) {
    const match = /@(\d+)w\.webp$/.exec(parsed.pathname);
    return {
      thumb: !!match,
      kind: match ? 'mock-local' : 'mock-local-raw',
      width: match ? Number(match[1]) : 0
    };
  }
  // 卡片头像（C2 起每张帖子卡都带 <img>）：静态 / 成品小图，withThumb 对它们原样返回
  // （主机不在 OSS 名单里，或路径是 /crop...、/bfs/face/、/communityweb/avatar/ 这类裁剪参数）。
  // 它们是 96–512px 的成品，不是「未处理的原图」，算命中缩略策略 —— 否则 B7-strategy 会把
  // 每张卡的头像都记成 unknown / weibo-raw 而误报。判定放在 OSS / hycdn / hdslb 之前，
  // 只认明确是头像的路径或主机，不放过任何帖子主图。
  const AVATAR_HOSTS =
    /^(?:bbs-static\.miyoushe\.com|assets\.skland\.com|thirdqq\.qlogo\.cn|qqchannel-profile-[\w-]+\.file\.myqcloud\.com)$/i;
  const AVATAR_PATH = /(?:^|\/)(?:avatar|face)(?:s)?(?:\/|\.|$)/i;
  if (AVATAR_HOSTS.test(host) || AVATAR_PATH.test(parsed.pathname)) {
    return { thumb: true, kind: 'avatar-static', width: 0 };
  }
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
    // 与 src/lib/thumb.ts 的 WEIBO_GRID_SIZE 一致：网格目录是 /mw1024/，≤320 宽的小用途落 /small/。
    // 目录名就是规格（/large/、/orj1080/、/mw2000/ …），先解出目录再判：/large/、/original/
    // 与没有规格目录的一律算「没走缩略策略」；其余已知档位（small / bmiddle / mw600 / mw690 /
    // mw720 / mw1024 / orj… ）算命中，并带上该档的宽度供单张字节预算参考。
    const dirMatch = /^\/([a-z]+\d*)\//i.exec(parsed.pathname);
    const dir = dirMatch ? dirMatch[1].toLowerCase() : '';
    const FIXED_WIDTH = { thumbnail: 120, square: 80, small: 200, bmiddle: 440 };
    let width = Object.prototype.hasOwnProperty.call(FIXED_WIDTH, dir) ? FIXED_WIDTH[dir] : 0;
    if (/^mw\d+$/.test(dir)) width = Number(dir.slice(2));
    else if (/^orj\d+$/.test(dir)) width = Number(dir.slice(3));
    else if (/^thumb\d+$/.test(dir)) width = Number(dir.slice(5));
    const thumb = dir !== '' && dir !== 'large' && dir !== 'original';
    if (dir === '') {
      // 头像主机（tvax* / face*）的路径是 /crop.0.0.512.512.180/xxx.jpg 这类裁剪参数，
      // 本来就是 512px 级的成品头像，withThumb 也原样返回 —— 算「已处理」，不算原始直链。
      if (/\/crop[./]/.test(parsed.pathname)) {
        return { thumb: true, kind: 'weibo-avatar', width: 512 };
      }
      return { thumb: false, kind: 'weibo-raw', width: 0 };
    }
    return { thumb, kind: 'weibo-' + dir, width };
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
  // 脚本自己的步骤（DOM 快照 / 图片记账 / 两个 rAF 探针）前后打 mark：
  // judgeLongTasks 会把「与这些步骤重叠的长任务」单独标出来写进报告（不排除，只标注）——
  // 既不把脚本开销当成应用问题，也不把应用问题藏起来。
  await evaluate(cdp, perfMark, 'domBefore:start');
  result.domBefore = await evaluate(cdp, domSnapshot);
  await evaluate(cdp, perfMark, 'domBefore:end');
  await evaluate(cdp, perfMark, 'images:start');
  result.images = await collectImageBytes(cdp);
  await evaluate(cdp, perfMark, 'images:end');
  result.firstSnapshot = await evaluate(cdp, perfSnapshot);

  // 先量空闲基线（不滚动），再量滚动帧率：两者同一台机器、同一次负载，才可比
  setStage('desktop · B1 空闲 rAF 基线');
  await evaluate(cdp, perfMark, 'rafIdle:start');
  result.rafIdle = await evaluate(cdp, rafIdleProbe, RAF_IDLE_MS);
  await evaluate(cdp, perfMark, 'rafIdle:end');
  setStage('desktop · B1 滚动帧率');
  await evaluate(cdp, perfMark, 'rafScroll:start');
  result.raf = await evaluate(cdp, rafScrollProbe, RAF_SAMPLE_MS);
  await evaluate(cdp, perfMark, 'rafScroll:end');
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
  await evaluate(cdp, perfMark, 'domBefore:start');
  result.domBefore = await evaluate(cdp, domSnapshot);
  await evaluate(cdp, perfMark, 'domBefore:end');
  await evaluate(cdp, perfMark, 'images:start');
  result.images = await collectImageBytes(cdp);
  await evaluate(cdp, perfMark, 'images:end');
  result.firstSnapshot = await evaluate(cdp, perfSnapshot);
  setStage('mobile · B1 空闲 rAF 基线');
  await evaluate(cdp, perfMark, 'rafIdle:start');
  result.rafIdle = await evaluate(cdp, rafIdleProbe, RAF_IDLE_MS);
  await evaluate(cdp, perfMark, 'rafIdle:end');
  setStage('mobile · B1 滚动帧率');
  await evaluate(cdp, perfMark, 'rafScroll:start');
  result.raf = await evaluate(cdp, rafScrollProbe, RAF_SAMPLE_MS);
  await evaluate(cdp, perfMark, 'rafScroll:end');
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

/**
 * B1 判定（自校准口径，理由见文件头「B1 自校准」）：
 *   1) 空闲 rAF 基线 ≥ BUDGET.rafIdleBaselineMinFps → 这台机器出得了足够帧率，
 *      用**绝对帧率**判定（B1-mean / B1-slow，阈值与原来完全一致，一条没放宽）。
 *   2) 空闲基线低于门槛（或采集不到）→ 说明瓶颈在机器/负载而不是应用，
 *      此时把绝对断言如实记成 skipped（附上两个数字），改用比值断言
 *      B1-ratio = 滚动 / 空闲 ≥ BUDGET.rafScrollIdleRatioMin（strict 0.85）。
 * 两把尺子的数字都写进 detail 与 metrics.raf / metrics.rafIdle，方便人工复核。
 */
function judgeRaf(result, label) {
  const suffix = viewportSuffix(label);
  const raf = result && result.raf;
  const idle = result && result.rafIdle;
  const idleFps = idle && idle.ok !== false ? Number(idle.meanFps) : NaN;
  if (!raf || raf.ok === false) {
    skip('B1-' + label, '滚动帧率（' + suffix + '）', (raf && raf.reason) || '未采集到滚动帧率');
    return;
  }
  const ratio =
    Number.isFinite(idleFps) && idleFps > 0
      ? Math.round((Number(raf.meanFps) / idleFps) * 1000) / 1000
      : NaN;
  const ratioText = Number.isFinite(ratio)
    ? '滚动 ' + raf.meanFps + 'fps / 空闲 ' + idleFps + 'fps = ' + ratio
    : '空闲基线不可用（滚动 ' + raf.meanFps + 'fps）';
  const baselineEnough = Number.isFinite(idleFps) && idleFps >= BUDGET.rafIdleBaselineMinFps;
  if (baselineEnough) {
    assertAtLeast(
      'B1-mean-' + label,
      '滚动帧率均值（' + suffix + '，' + (raf.durationMs / 1000).toFixed(1) + 's / ' + raf.frames + ' 帧）',
      raf.meanFps,
      BUDGET.rafMeanFpsMin,
      'fps',
      'p95 帧率 ' + raf.p95Fps + 'fps、单帧最长 ' + raf.maxFrameMs + 'ms、累计滚动 ' + raf.scrolled +
        'px；空闲基线 ' + idleFps + 'fps ≥ ' + BUDGET.rafIdleBaselineMinFps + 'fps → 按绝对帧率判定；' + ratioText
    );
    assertAtMost(
      'B1-slow-' + label,
      '慢帧数（<' + BUDGET.rafSlowFps + 'fps，' + suffix + '）',
      raf.slowFrames,
      BUDGET.rafSlowFramesMax,
      ' 帧',
      '共 ' + raf.frames + ' 帧'
    );
    return;
  }
  const reason = Number.isFinite(idleFps)
    ? '空闲基线 ' + idleFps + 'fps < ' + BUDGET.rafIdleBaselineMinFps +
      'fps（这台机器/这次负载本身出不了足够帧率）→ 改用「滚动/空闲」比值判定'
    : '没有采集到空闲 rAF 基线 → 绝对帧率不可信，改用比值判定';
  skip('B1-mean-' + label, '滚动帧率均值（' + suffix + '）', reason + '；' + ratioText);
  skip(
    'B1-slow-' + label,
    '慢帧数（<' + BUDGET.rafSlowFps + 'fps，' + suffix + '）',
    reason + '；共 ' + raf.frames + ' 帧，慢帧 ' + raf.slowFrames + ' 个'
  );
  if (Number.isFinite(ratio)) {
    assertAtLeast(
      'B1-ratio-' + label,
      '滚动 / 空闲帧率比（' + suffix + '，基线 ' + idleFps + 'fps）',
      ratio,
      BUDGET.rafScrollIdleRatioMin,
      '',
      ratioText + '；空闲帧数 ' + idle.frames + ' / 滚动帧数 ' + raf.frames
    );
  } else {
    skip('B1-ratio-' + label, '滚动 / 空闲帧率比（' + suffix + '）', '空闲基线不可用，比值算不出来（本轮 B1 无有效判定）');
  }
}

/**
 * GPU 检查（环境事实，非应用指标）：
 *   GPU-process  —— GPU 进程是否真的在参与合成 / 光栅化（featureStatus.gpu_compositing / rasterization）
 *   GPU-hardware —— 光栅化是否硬件实现（llvmpipe / SwiftShader 等软件渲染器会记 note 而不是 pass）
 * --gpu off 是显式选择，两条都记 note（不假装通过，也不冤枉应用）。
 */
function judgeGpu(gpu, gpuProbe) {
  if (!gpu) {
    skip('GPU-process', 'GPU 是否启用', '未采集到 GPU 信息');
    skip('GPU-hardware', '是否硬件光栅化', '未采集到 GPU 信息');
    return;
  }
  const features = gpu.featureStatus || {};
  const statusText =
    'gpu_compositing=' + (features.gpu_compositing || 'n/a') +
    '、rasterization=' + (features.rasterization || 'n/a') +
    '、webgl=' + (features.webgl || 'n/a') +
    '；glRenderer=' + (gpu.glRenderer || 'n/a') +
    '；mode=' + gpu.mode + '（请求 ' + gpu.requested + '）' +
    (gpu.error ? '；' + gpu.error : '');
  // --gpu auto 探测后回退到软件光栅化：不是「没开 GPU」，而是「GPU 路径在这台机器上更慢」
  const probeRows = Array.isArray(gpuProbe) ? gpuProbe : [];
  const probeText = probeRows
    .map((row) =>
      row.mode + '：' + (row.idleFps === null ? 'n/a' : row.idleFps + 'fps') +
        (row.gpu ? '（GPU ' + (row.gpu.enabled ? '启用' : '未启用') + (row.gpu.hardware ? '/硬件' : '') + '）' : '') +
        (row.error ? '（' + row.error.slice(0, 80) + '）' : '')
    )
    .join('；');
  if (gpu.requested === 'auto' && probeRows.length && gpu.mode === 'off') {
    note(
      'GPU-process',
      'GPU 是否启用',
      '未启用（--gpu auto 探测后回退软件光栅化）',
      '启用',
      '探测：' + probeText + '；GPU 路径在这台机器上更慢，故本轮用软件光栅化（--gpu vulkan 可强制）'
    );
    note(
      'GPU-hardware',
      '是否硬件光栅化',
      '否（回退软件光栅化）',
      '硬件',
      '探测：' + probeText
    );
    return;
  }
  if (gpu.mode === 'off' || gpu.requested === 'off') {
    note('GPU-process', 'GPU 是否启用', '未启用（--gpu off / --disable-gpu）', '启用', statusText);
    note('GPU-hardware', '是否硬件光栅化', '否（纯软件光栅化）', '硬件', '显式 --gpu off：这一轮的帧率只能做前后对比，不能当作应用性能结论');
    return;
  }
  if (gpu.enabled) pass('GPU-process', 'GPU 是否启用', '启用', '启用', statusText);
  else fail('GPU-process', 'GPU 是否启用', '未启用', '启用', statusText);
  if (gpu.hardware) {
    pass('GPU-hardware', '是否硬件光栅化', '硬件（' + gpu.rendererText.slice(0, 80) + '）', '硬件', statusText);
  } else {
    note(
      'GPU-hardware',
      '是否硬件光栅化',
      gpu.softwareRenderer ? '软件渲染器 ' + gpu.softwareRenderer : '未知（拿不到渲染器串）',
      '硬件',
      statusText + '；GPU 进程虽启用但光栅化仍是 CPU 软件实现，帧率只能配合空闲基线做相对比较'
    );
  }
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
  // LCP 口径修正（2027-01 实测）：标准 LCP 是「首屏加载」的最大内容绘制，交互之后的绘制不算。
  // 但页内 LCP observer 在**没有真实用户输入**时会一直更新——本脚本用程序化滚动 + 点「继续加载」，
  // 于是第二页图片（~9s 后）会把 LCP 一路顶到 16s（实测：首屏 3528ms(段落) → 最终 16296ms(第二页图片)）。
  // 所以 B5 取**首屏快照**（首屏就绪后、任何交互之前）的 LCP，最终值只作为诊断写进 detail。
  const firstSnap = desktop && desktop.firstSnapshot && desktop.firstSnapshot.lcpMs ? desktop.firstSnapshot : null;
  const lcpSnap = firstSnap || snap;
  const lcpMs = lcpSnap.lcpMs || 0;
  const lcpFirstEntries = (lcpSnap.lcpEntries || []).slice();
  const lcpFirstLast = lcpFirstEntries[lcpFirstEntries.length - 1] || null;
  if (!lcpMs) {
    skip(
      'B5',
      'LCP（本地 mock 阈值）',
      (supported.lcp === false ? '浏览器不支持 largest-contentful-paint' : '未采集到 largest-contentful-paint') + '（' + supportText + '）'
    );
    return;
  }
  const lcpDetail =
    'FCP ' + (lcpSnap.fcpMs || snap.fcpMs) + 'ms' +
    (lcpFirstLast ? '；首屏 LCP 元素 ' + lcpFirstLast.tag + ' size=' + lcpFirstLast.size : '') +
    (firstSnap ? '；交互后最终 LCP ' + snap.lcpMs + 'ms' + (lastLcp ? '（' + lastLcp.tag + ' size=' + lastLcp.size + '，含加载更多后的图片绘制，不计入阈值）' : '') : '');
  assertAtMost('B5', 'LCP（首屏窗口 / 交互前，本地 mock 阈值）', lcpMs, BUDGET.lcpLocalMaxMs, 'ms', lcpDetail);
}

function judgeDom(result, label) {
  const suffix = viewportSuffix(label);
  const before = result && result.domBefore;
  if (!before) {
    skip('B6-dom-' + label, 'DOM 节点数（' + suffix + '）', '未采集到 DOM 快照（页面未就绪）');
    skip('B6-cards-' + label, '单屏已挂载 PostCard 数（' + suffix + '）', '未采集到 DOM 快照（页面未就绪）');
    return;
  }
  const blurDetail =
    'backdrop-filter 元素 ' + before.backdropFilterElements + ' 个（由 ' + (before.backdropFilterRules || 0) +
    ' 条样式规则命中，扫描 ' + (before.styleRulesScanned || 0) + ' 条规则；样式表口径，非逐节点 getComputedStyle）；' +
    '窗口化占位 ' + before.placeholders + ' 个；滚动区可滚 ' + before.scrollMax + 'px';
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

  // 单张缩略图字节：按缩略档位（400w / 640w）分别卡；微博独立一档（图床没有 webp/质量参数）
  let worst = null;
  for (const row of images.rows) {
    if (!row.thumb) continue;
    if (typeof row.bytes !== 'number' || row.bytes <= 0) continue;
    const limit = String(row.kind || '').startsWith('weibo-')
      ? BUDGET.thumbBytesMaxWeibo
      : row.width === 400
        ? BUDGET.thumbBytesMax400
        : BUDGET.thumbBytesMax640;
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
    item.status === 'pass' ? 'PASS' : item.status === 'fail' ? 'FAIL' : item.status === 'note' ? 'NOTE' : 'SKIP'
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
      ' / 失败 ' + report.summary.fail + ' / 跳过 ' + report.summary.skipped +
      ' / 注意 ' + (report.summary.note || 0)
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

/**
 * 被测版本的 git 状态：HEAD + 未提交改动清单。
 * 本仓库是多人在同一个工作区并行改（例如 w8-paint 在改 PhotoCard、w8-longtask 在改 MastheadBar），
 * 报告里不写清测的是哪一版，数字就没法归因。
 */
function gitState() {
  const git = (argv) => {
    try {
      return execFileSync('git', argv, {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: 10000,
        stdio: ['ignore', 'pipe', 'ignore']
      }).trim();
    } catch {
      return '';
    }
  };
  const head = git(['rev-parse', '--short', 'HEAD']);
  if (!head) return { available: false };
  const status = git(['status', '--porcelain']);
  const dirty = status ? status.split('\n').filter(Boolean) : [];
  return {
    available: true,
    head,
    branch: git(['rev-parse', '--abbrev-ref', 'HEAD']),
    dirtyCount: dirty.length,
    dirtyFiles: dirty.slice(0, 60)
  };
}

/** 这一轮测的是哪一档图片：本地 mock 图 / 真实 CDN（按首屏图片 URL 的 kind 判定） */
function imageModeOf(...results) {
  const rows = [];
  for (const result of results) {
    const images = result && result.images;
    if (images && images.rows) rows.push(...images.rows);
  }
  const kinds = {};
  for (const row of rows) kinds[row.kind] = (kinds[row.kind] || 0) + 1;
  const local = rows.filter((row) => String(row.kind).indexOf('mock-local') === 0).length;
  return {
    mode: rows.length ? (local === 0 ? 'cdn' : local === rows.length ? 'local' : 'mixed') : 'unknown',
    localRows: local,
    rows: rows.length,
    kinds
  };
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
  // 脚本自身步骤（domSnapshot / 图片记账 / rAF 探针）的重叠统计：**只标注，不从阈值里排除**。
  // 目的：B2 的窗口里既有应用的长任务也有测量脚本的开销，报告必须能区分两者，
  // 而不是靠排除把它们一起洗掉（domSnapshot 已改成毫秒级的样式表扫描，见 domSnapshot 注释）。
  const marks = snap.marks || {};
  const scripted = [];
  for (const key of Object.keys(marks)) {
    if (!key.endsWith(':start')) continue;
    const endMark = marks[key.slice(0, -':start'.length) + ':end'];
    if (marks[key] && endMark) scripted.push([marks[key].t, endMark.t]);
  }
  const overlapsScripted = (task) => scripted.some(([from, to]) => task.start >= from && task.start <= to);
  const scriptedTasks = inWindow.filter(overlapsScripted);
  const scriptedText = scriptedTasks.length
    ? '；其中 ' + scriptedTasks.length + ' 条与脚本自身步骤重叠（' +
      scriptedTasks.slice(0, 5).map((task) => task.dur + 'ms@' + task.start).join('、') + '），仍计入阈值'
    : '；没有长任务与脚本步骤重叠';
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
    '窗口内长任务 ' + inWindow.length + ' 个、首屏前 ' + beforeReady.length + ' 个；TOP ' + (top || '无') +
    scriptedText;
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

/**
 * --gpu auto 的自校准探测：GPU 路径在这台机器上不一定更快。
 * 本机实测（Raspberry Pi 5 / V3DV）：ANGLE/Vulkan 下空闲 rAF 只有 0.12~0.3fps（6s 才挂出 6~12 张卡），
 * 而 --disable-gpu 下空闲 60fps —— 差两个数量级。硬把 GPU 打开只会把测量变成噪声，
 * 所以 auto 档先各量一小段空闲帧率，选快的那个，并把每个候选的数字都写进 env.gpuProbe。
 * 显式 --gpu vulkan|gl|swiftshader|off 不探测，按指定档位跑。
 */
async function probeGpuModes(candidates) {
  const rows = [];
  for (const mode of candidates) {
    const flags = gpuFlagsFor(mode);
    const profile = fs.mkdtempSync('/tmp/perf-check-profile-probe-');
    let launched = null;
    const row = { mode, flags, idleFps: null, frames: null, ready: null, gpu: null, error: null };
    try {
      launched = await launchSession(profile, PORT + 2, flags);
      const cdp = launched.cdp;
      await preparePage(cdp);
      const gpu = await readGpuInfo(launched.session.version, cdp);
      row.gpu = {
        enabled: gpu.enabled,
        hardware: gpu.hardware,
        glRenderer: gpu.glRenderer,
        softwareRenderer: gpu.softwareRenderer
      };
      await setViewport(cdp, VIEWPORT_DESKTOP.width, VIEWPORT_DESKTOP.height);
      await navigate(cdp, 'gallery', 'probe-' + mode);
      row.ready = await waitForReady(cdp, 25000);
      const idle = await evaluate(cdp, rafIdleProbe, GPU_AUTO_PROBE_MS);
      row.idleFps = idle && idle.ok !== false ? Number(idle.meanFps) : null;
      row.frames = idle ? idle.frames : null;
    } catch (error) {
      row.error = String((error && error.message) || error);
    } finally {
      if (launched) await closeBrowser(launched.cdp, launched.session.child);
      cleanupProfile(profile);
      // 探测用的浏览器刚退，GPU 进程还要几百毫秒才释放内存；等久一点，避免正式会话起不来
      await sleep(2500);
    }
    rows.push(row);
    console.log(
      '[probe] ' + mode + '：空闲 ' + (row.idleFps === null ? 'n/a' : row.idleFps + 'fps') +
        '（' + (row.frames === null ? '?' : row.frames) + ' 帧 / ' + GPU_AUTO_PROBE_MS + 'ms）' +
        (row.gpu ? '、GPU ' + (row.gpu.enabled ? '启用' : '未启用') + (row.gpu.hardware ? '/硬件光栅化' : '') : '') +
        (row.error ? '、错误 ' + row.error.slice(0, 120) : '')
    );
  }
  return rows;
}

/** 从探测结果里挑空闲帧率最高的档位（量不到帧率的档位不参与比较） */
function pickGpuMode(rows) {
  let best = null;
  for (const row of rows) {
    if (row.error || row.idleFps === null || !Number.isFinite(row.idleFps)) continue;
    if (!best || row.idleFps > best.idleFps) best = row;
  }
  return best;
}

/**
 * --gpu auto 时先探测 GPU 档位，量不到足够空闲帧率就回退到软件光栅化，返回 { probe, chosen }。
 * 只探测 GPU 这一档（软件是默认基线，不需要探）——多起一个会话在内存紧张的机器上代价很高。
 */
async function autoSelectGpuMode() {
  if (GPU_MODE_REQUESTED !== 'auto' || GPU_PROBE_SKIP || GPU_MODE === 'off') return { probe: null, chosen: GPU_MODE };
  setStage('GPU 自校准探测（--gpu auto）');
  const probe = await probeGpuModes([GPU_MODE]);
  const row = pickGpuMode(probe);
  const idle = row ? row.idleFps : null;
  const usable = row !== null && idle !== null && idle >= GPU_AUTO_MIN_IDLE_FPS;
  if (usable) {
    console.log('[info] GPU 自校准：' + GPU_MODE + ' 空闲 ' + idle + 'fps ≥ ' + GPU_AUTO_MIN_IDLE_FPS + 'fps → 保持 GPU');
    return { probe, chosen: GPU_MODE };
  }
  console.log(
    '[info] GPU 自校准：' + GPU_MODE + ' 空闲 ' + (idle === null ? 'n/a' : idle + 'fps') +
      ' < ' + GPU_AUTO_MIN_IDLE_FPS + 'fps → 回退软件光栅化（--disable-gpu）；--gpu ' + GPU_MODE + ' 可强制'
  );
  const from = GPU_MODE;
  GPU_MODE = 'off';
  GPU_FLAGS = gpuFlagsFor('off');
  return { probe, chosen: 'off', fallbackFrom: from };
}

/* ------------------------------------------------------------------ */
/* main                                                                */
/* ------------------------------------------------------------------ */
async function main() {
  console.log('[info] perf_check 启动：base=' + BASE + '，budget=' + BUDGET_NAME + '，out=' + OUT);

  setStage('前置检查');
  // preview 刚起来时第一次代理请求偶发 ECONNRESET（实测 fetch 报 HTTP 0，curl 却 200），重试 3 次
  let health = { status: 0 };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    health = await fetchJson(BASE + '/api/health').catch(() => ({ status: 0 }));
    if (health.status === 200) break;
    await sleep(1500);
  }
  if (health.status !== 200) {
    console.error('[错误] 站点不可用：' + BASE + '/api/health 返回 HTTP ' + health.status);
    console.error('       先起本地 mock-api + preview（见 --help），或换一个 --base。');
    process.exit(2);
  }
  console.log('[info] /api/health OK');

  // --gpu auto：先自校准探测（GPU 在这台机器上不一定更快），再决定实际档位
  const autoGpu = await autoSelectGpuMode();
  const gpuProbe = autoGpu.probe;

  // 会话 A（1440x900）：B1 / B2 / B4 / B5 / B6 / B7 / B12
  let desktop = {};
  let gpu = null;
  let chromeVersionText = null;
  {
    const profile = fs.mkdtempSync('/tmp/perf-check-profile-');
    // A 会话用基准端口，B 会话用 PORT+1：避免上一个 chromium 还没完全退出时端口被占
    const launched = await launchSession(profile, PORT);
    const session = launched.session;
    const cdp = launched.cdp;
    try {
      await preparePage(cdp);
      chromeVersionText = (session.version && session.version.Browser) || null;
      // GPU 是否真的启用（SystemInfo.getInfo + 页内 WebGL）：必须在关掉浏览器之前读
      gpu = await readGpuInfo(session.version, cdp);
      console.log(
        '[info] GPU：' + (gpu.enabled ? '已启用' : '未启用') + ' / ' +
          (gpu.hardware ? '硬件光栅化' : gpu.softwareRenderer ? '软件渲染器 ' + gpu.softwareRenderer : '渲染器未知') +
          '；mode=' + gpu.mode + '（请求 ' + gpu.requested + '）；glRenderer=' + (gpu.glRenderer || 'n/a') +
          (gpu.error ? '；' + gpu.error : '')
      );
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
  judgeGpu(gpu, gpuProbe);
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

  const summary = { total: CHECKS.length, pass: 0, fail: 0, skipped: 0, note: 0 };
  for (const item of CHECKS) summary[item.status] += 1;
  const exitCode = summary.fail === 0 || REPORT_ONLY ? 0 : 1;
  const env = {
    base: BASE,
    budget: BUDGET_NAME,
    chrome: CHROME,
    chromeVersion: chromeVersionText,
    // GPU 是否真的启用（SystemInfo.getInfo 的 featureStatus / devices / glRenderer + 页内 WebGL）
    gpuMode: GPU_MODE,
    gpuModeRequested: GPU_MODE_REQUESTED,
    gpuFlags: GPU_FLAGS,
    gpu,
    // --gpu auto 的自校准探测结果（每个候选档位的空闲帧率 / GPU 状态；显式 --gpu 时为 null）
    gpuProbe,
    // 这一轮的图片走的是本地 mock 图还是真实 CDN（B5/B7 的数字必须结合它看）
    imageMode: imageModeOf(desktop, mobile),
    // 被测版本的 git 状态（并行开发时用于归因：测的是哪一版、有没有未提交改动）
    git: gitState(),
    // 这一轮开始时机器有多忙（load / 内存 / swap）：帧率与 LCP 必须结合它看
    system: systemState(),
    rafIdleMs: RAF_IDLE_MS,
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
