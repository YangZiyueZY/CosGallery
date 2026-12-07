/* ============================================================
   COS 档案 · 前端逻辑
   原生 ES module：无框架 / 无第三方依赖 / 无构建步骤
   所有请求走相对路径 /api/*，错误统一读取 detail 字段。
   列表图片：direct 模式直连米游社源站；proxy 模式走 /api/image 流式兜底。
   ============================================================ */

var GAMES_FALLBACK = ['原神', '崩坏3', '星穹铁道', '大别野', '绝区零'];
var SOURCES_FALLBACK = ['热门', '最新', '日榜', '周榜', '月榜', '精品'];
var SEARCH = '搜索';
var SCHEDULE_KINDS = ['热门', '最新', '日榜', '周榜', '月榜'];
var RANK_KINDS = ['日榜', '周榜', '月榜'];
var COUNT_OPTIONS = [
  { value: null, label: '全部' },
  { value: 24, label: '24' },
  { value: 48, label: '48' },
  { value: 96, label: '96' }
];
var ROUTES = ['gallery', 'favorites', 'downloads', 'schedules', 'settings'];
var PREF_KEY = 'cos-archive.prefs.v2';
var DEFAULT_CONFIG = { proxy: '', timeout: 20, cache_ttl: 600, concurrency: 4, image_mode: 'direct' };
var PAGE_META = {
  gallery: { cn: '画廊', en: 'GALLERY' },
  favorites: { cn: '收藏', en: 'FAVORITES' },
  downloads: { cn: '下载', en: 'DOWNLOADS' },
  schedules: { cn: '定时任务', en: 'SCHEDULES' },
  settings: { cn: '设置', en: 'SETTINGS' }
};

var state = {
  route: 'gallery',
  version: '1.0.0',
  meta: null,
  games: GAMES_FALLBACK.slice(),
  sources: SOURCES_FALLBACK.slice(),
  game: '原神',
  kind: '热门',
  count: null,
  keyword: '',
  feed: null,
  cards: [],
  cursor: null,
  hasMore: true,
  feedLoading: false,
  feedError: '',
  seenUrls: new Set(),
  feedSeq: 0,
  favItems: [],
  favIndex: new Map(),
  downloads: [],
  tasks: [],
  tasksActive: false,
  schedules: [],
  stats: null,
  config: null,
  imageMode: 'direct',
  ctx: null,
  lb: { open: false, items: [], index: 0, lastFocus: null },
  scrollLock: { count: 0, top: 0 }
};

var dom = {};
var pageCtrl = null;
var pageToken = 0;
var pageTimers = [];
var modalState = null;
var feedObserver = null;

/* ---------------- 通用工具 ---------------- */

function q(selector, root) {
  return (root || document).querySelector(selector);
}

function qa(selector, root) {
  return Array.prototype.slice.call((root || document).querySelectorAll(selector));
}

var ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function esc(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"']/g, function (ch) { return ESC_MAP[ch]; });
}

function pad2(n) {
  return (n < 10 ? '0' : '') + n;
}

function pad3(n) {
  var s = String(n);
  while (s.length < 3) s = '0' + s;
  return s;
}

function toDate(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return new Date(value < 100000000000 ? value * 1000 : value);
  var str = String(value);
  if (/^[0-9]+$/.test(str)) {
    var num = Number(str);
    return new Date(num < 100000000000 ? num * 1000 : num);
  }
  var d = new Date(str);
  return isNaN(d.getTime()) ? null : d;
}

function fmtTime(value) {
  var d = toDate(value);
  if (!d) return '—';
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}

function fmtDate(value) {
  var d = toDate(value);
  if (!d) return '—';
  return d.getFullYear() + '.' + pad2(d.getMonth() + 1) + '.' + pad2(d.getDate());
}

function fmtDateTime(value) {
  var d = toDate(value);
  if (!d) return '—';
  return fmtDate(d) + ' ' + fmtTime(d);
}

function relTime(value) {
  var d = toDate(value);
  if (!d) return '';
  var diff = Date.now() - d.getTime();
  if (diff < 0) diff = 0;
  var minute = 60000;
  var hour = 3600000;
  var day = 86400000;
  if (diff < minute) return '刚刚';
  if (diff < hour) return Math.floor(diff / minute) + ' 分钟前';
  if (diff < day) return Math.floor(diff / hour) + ' 小时前';
  if (diff < day * 7) return Math.floor(diff / day) + ' 天前';
  return fmtDate(d);
}

function fmtNum(value) {
  var n = Math.round(Number(value) || 0);
  var s = String(Math.abs(n));
  var out = '';
  for (var i = 0; i < s.length; i += 1) {
    if (i > 0 && (s.length - i) % 3 === 0) out += ',';
    out += s.charAt(i);
  }
  return (n < 0 ? '-' : '') + out;
}

function fmtBytes(value) {
  var n = Number(value) || 0;
  if (n < 1024) return n + ' B';
  var units = ['KB', 'MB', 'GB', 'TB'];
  var i = -1;
  do {
    n = n / 1024;
    i += 1;
  } while (n >= 1024 && i < units.length - 1);
  return (n >= 10 ? n.toFixed(0) : n.toFixed(1)) + ' ' + units[i];
}

function fmtUptime(value) {
  var s = Math.max(0, Math.floor(Number(value) || 0));
  var d = Math.floor(s / 86400);
  var h = Math.floor((s % 86400) / 3600);
  var m = Math.floor((s % 3600) / 60);
  if (d > 0) return d + ' 天 ' + h + ' 小时';
  if (h > 0) return h + ' 小时 ' + m + ' 分';
  if (m > 0) return m + ' 分';
  return s + ' 秒';
}

function imageSrc(url) {
  if (!url) return '';
  if (state.imageMode === 'proxy') return '/api/image?url=' + encodeURIComponent(url);
  return url;
}

function isAbort(err) {
  return !!err && (err.name === 'AbortError' || err.code === 20);
}

async function api(path, options) {
  var opts = {};
  if (options) {
    Object.keys(options).forEach(function (key) { opts[key] = options[key]; });
  }
  opts.headers = opts.headers || {};
  if (opts.body && typeof opts.body !== 'string') {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(opts.body);
  }
  var res = await fetch(path, opts);
  var text = await res.text();
  var data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch (err) {
      data = text;
    }
  }
  if (!res.ok) {
    var detail = data && typeof data === 'object' ? (data.detail || data.message) : '';
    var error = new Error(detail && typeof detail === 'string' ? detail : '请求失败（' + res.status + '）');
    error.status = res.status;
    error.data = data;
    throw error;
  }
  return data;
}

function toast(message, type) {
  if (!message || !dom.toasts) return;
  var el = document.createElement('div');
  el.className = 'toast' + (type === 'error' ? ' toast--error' : '');
  el.textContent = message;
  dom.toasts.appendChild(el);
  window.setTimeout(function () {
    el.classList.add('is-out');
    window.setTimeout(function () {
      if (el.parentNode) el.parentNode.removeChild(el);
    }, 220);
  }, 2500);
}

function allSources() {
  return state.sources.concat([SEARCH]);
}

function setVersion(version) {
  state.version = version || '1.0.0';
  if (dom.footVer) dom.footVer.textContent = 'v' + state.version;
  if (dom.drawerVer) dom.drawerVer.textContent = 'v' + state.version;
  var head = document.getElementById('headVersion');
  if (head) head.textContent = 'v' + state.version;
}

/* ---------------- 本地偏好 ---------------- */

function loadPrefs() {
  try {
    var raw = window.localStorage.getItem(PREF_KEY);
    if (!raw) return;
    var data = JSON.parse(raw);
    if (data && typeof data.game === 'string') state.game = data.game;
    if (data && typeof data.kind === 'string') state.kind = data.kind;
    if (data && data.count === null) state.count = null;
    else if (data && data.count === 0) state.count = null;
    else if (data && COUNT_OPTIONS.some(function (opt) { return opt.value === Number(data.count); })) state.count = Number(data.count);
    if (data && typeof data.keyword === 'string') state.keyword = data.keyword;
    if (data && (data.imageMode === 'direct' || data.imageMode === 'proxy')) state.imageMode = data.imageMode;
  } catch (err) {
    /* 忽略损坏的偏好 */
  }
}

function savePrefs() {
  try {
    window.localStorage.setItem(PREF_KEY, JSON.stringify({
      game: state.game,
      kind: state.kind,
      count: state.count,
      keyword: state.keyword,
      imageMode: state.imageMode
    }));
  } catch (err) {
    /* 忽略 */
  }
}

/* ---------------- 壳层 / 滚动 ---------------- */

function lockScroll() {
  var area = dom.scrollArea;
  if (!area) return;
  if (state.scrollLock.count === 0) {
    state.scrollLock.top = area.scrollTop;
    area.classList.add('is-locked');
  }
  state.scrollLock.count += 1;
}

function unlockScroll() {
  var area = dom.scrollArea;
  if (!area) return;
  state.scrollLock.count = Math.max(0, state.scrollLock.count - 1);
  if (state.scrollLock.count === 0) {
    area.classList.remove('is-locked');
    area.scrollTop = state.scrollLock.top;
  }
}

function resetScroll() {
  if (dom.scrollArea) dom.scrollArea.scrollTop = 0;
}

/* ---------------- 页面生命周期 ---------------- */

function beginPage() {
  if (pageCtrl) pageCtrl.abort();
  pageCtrl = new AbortController();
  pageToken += 1;
  var ctx = { token: pageToken, signal: pageCtrl.signal };
  state.ctx = ctx;
  return ctx;
}

function isLive(ctx) {
  return !!ctx && ctx.token === pageToken;
}

function setPageInterval(fn, ms) {
  var id = window.setInterval(fn, ms);
  pageTimers.push(id);
  return id;
}

function clearPageTimers() {
  pageTimers.forEach(function (id) { window.clearInterval(id); });
  pageTimers = [];
}

/* ---------------- 路由 ---------------- */

function getRoute() {
  var raw = String(location.hash || '');
  if (raw.indexOf('#/') === 0) raw = raw.slice(2);
  else if (raw.indexOf('#') === 0) raw = raw.slice(1);
  raw = raw.split('/')[0].split('?')[0].trim().toLowerCase();
  return ROUTES.indexOf(raw) >= 0 ? raw : 'gallery';
}

var lastRoute = '';

function onRoute(force) {
  var route = getRoute();
  var desired = '#/' + route;
  if (location.hash !== desired) {
    try {
      history.replaceState(null, '', desired);
    } catch (err) {
      location.hash = desired;
    }
  }
  state.route = route;
  closeDrawer();
  closeLightbox(false);
  closeModal(false);
  clearPageTimers();
  teardownFeedObserver();
  renderRoute();
  updateNav();
  updateMobilePage();
  if (force || lastRoute !== route) resetScroll();
  lastRoute = route;
  document.title = PAGE_META[route].cn + ' · COS 档案';
  try {
    dom.page.focus({ preventScroll: true });
  } catch (err) {
    dom.page.focus();
  }
}

function renderRoute() {
  var page = dom.page;
  page.className = 'page page--' + state.route;
  if (state.route === 'gallery') pageGallery();
  else if (state.route === 'favorites') pageFavorites();
  else if (state.route === 'downloads') pageDownloads();
  else if (state.route === 'schedules') pageSchedules();
  else pageSettings();
}

function updateNav() {
  qa('[data-route]').forEach(function (link) {
    var on = link.getAttribute('data-route') === state.route;
    link.classList.toggle('is-active', on);
    if (on) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
}

function updateMobilePage() {
  if (dom.mobilePage) dom.mobilePage.textContent = PAGE_META[state.route].cn;
}

/* ---------------- 抽屉 ---------------- */

function openDrawer() {
  if (!dom.drawer) return;
  dom.drawer.classList.add('is-open');
  dom.drawer.setAttribute('aria-hidden', 'false');
  if (dom.menuBtn) dom.menuBtn.setAttribute('aria-expanded', 'true');
  lockScroll();
  if (dom.drawerClose) dom.drawerClose.focus();
}

function closeDrawer() {
  if (!dom.drawer || !dom.drawer.classList.contains('is-open')) return;
  dom.drawer.classList.remove('is-open');
  dom.drawer.setAttribute('aria-hidden', 'true');
  if (dom.menuBtn) {
    dom.menuBtn.setAttribute('aria-expanded', 'false');
    dom.menuBtn.focus();
  }
  unlockScroll();
}

/* ---------------- 健康 / meta / 统计 ---------------- */

function setHealth(online, version) {
  [dom.healthDot, dom.drawerDot].forEach(function (dot) {
    if (dot) dot.classList.toggle('is-on', !!online);
  });
  if (dom.healthText) dom.healthText.textContent = online ? '服务在线' : '服务未连接';
  if (dom.drawerStatus) dom.drawerStatus.textContent = online ? '服务在线' : '服务未连接';
  if (version) setVersion(version);
}

async function loadHealth() {
  try {
    var data = await api('/api/health');
    setHealth(true, data && data.version);
  } catch (err) {
    setHealth(false);
  }
}

function applyImageMode(config) {
  if (!config) return;
  if (config.image_mode === 'direct' || config.image_mode === 'proxy') {
    state.imageMode = config.image_mode;
  }
}

async function loadMeta() {
  try {
    var meta = await api('/api/meta');
    if (!meta) return;
    state.meta = meta;
    if (Array.isArray(meta.games) && meta.games.length) state.games = meta.games.slice();
    if (Array.isArray(meta.sources) && meta.sources.length) {
      state.sources = meta.sources.filter(function (s) { return s !== SEARCH; });
    }
    applyImageMode(meta.config);
    if (state.games.indexOf(state.game) === -1) state.game = state.games[0] || '原神';
    if (allSources().indexOf(state.kind) === -1) state.kind = '热门';
    setVersion(meta.version);
  } catch (err) {
    setVersion('1.0.0');
  }
}

async function loadStats() {
  try {
    var data = await api('/api/stats');
    if (!data) return;
    state.stats = data;
    updateStatsUI();
  } catch (err) {
    /* 统计失败不打扰用户 */
  }
}

function updateStatsUI() {
  var s = state.stats;
  if (!s) return;
  qa('[data-stat]').forEach(function (el) {
    var key = el.getAttribute('data-stat');
    if (s[key] === undefined || s[key] === null) {
      el.textContent = '—';
      return;
    }
    if (key === 'download_bytes') el.textContent = fmtBytes(s[key]);
    else if (key === 'uptime') el.textContent = fmtUptime(s[key]);
    else el.textContent = fmtNum(s[key]);
  });
  var archive = document.getElementById('headArchive');
  if (archive) archive.textContent = fmtBytes(s.download_bytes);
}

/* ---------------- 通用 HTML 片段 ---------------- */

function pageHeadHTML(opts) {
  var aside = opts.aside || '';
  var html = '<header class="page-head">';
  html += '<div class="page-head__main">';
  html += '<p class="page-head__eyebrow eyebrow">' + esc(opts.eyebrow) + '</p>';
  html += '<h1 class="page-head__title">' + esc(opts.title) + '</h1>';
  if (opts.sub) html += '<p class="page-head__sub">' + esc(opts.sub) + '</p>';
  html += '</div>';
  if (aside) html += '<div class="page-head__aside">' + aside + '</div>';
  html += '</header>';
  return html;
}

function headStatHTML(num, label, id) {
  return '<p class="head-stat">' +
    '<span class="head-stat__num"' + (id ? ' id="' + id + '"' : '') + '>' + esc(num) + '</span>' +
    '<span class="head-stat__label">' + esc(label) + '</span>' +
    '</p>';
}

function emptyStateHTML(opts) {
  var actions = (opts.actions || []).map(function (action) {
    return '<a class="btn ' + (action.variant || 'btn--ghost') + '" href="' + esc(action.href || '#/gallery') + '">' + esc(action.label) + '</a>';
  }).join('');
  return '<div class="state">' +
    '<p class="eyebrow">' + esc(opts.eyebrow || 'EMPTY') + '</p>' +
    '<h2 class="state__title">' + esc(opts.title) + '</h2>' +
    '<p class="state__text">' + esc(opts.text || '') + '</p>' +
    (actions ? '<div class="state__actions">' + actions + '</div>' : '') +
    '</div>';
}

function errorStateHTML(message) {
  return '<div class="state state--boxed">' +
    '<p class="eyebrow">ERROR / 请求失败</p>' +
    '<h2 class="state__title">暂时没能取到内容</h2>' +
    '<p class="state__text">' + esc(message || '请稍后重试') + '</p>' +
    '<div class="state__actions"><button class="btn btn--accent" type="button" data-act="retry-feed">重试</button></div>' +
    '</div>';
}

function skeletonHTML(count) {
  var shapes = ['a', 'b', 'c', 'd', 'e', 'f'];
  var html = '<div class="masonry" aria-hidden="true">';
  for (var i = 0; i < count; i += 1) {
    html += '<div class="sk-card"><div class="sk-frame">' +
      '<div class="sk-img sk-img--' + shapes[i % shapes.length] + '"></div>' +
      '<div class="sk-line"></div><div class="sk-line sk-line--short"></div>' +
      '</div></div>';
  }
  html += '</div>';
  return html;
}

function selectFieldHTML(id, label, options, selected) {
  return '<div class="field">' +
    '<label class="field__label" for="' + id + '">' + esc(label) + '</label>' +
    '<div class="select-wrap"><select class="select" id="' + id + '">' +
    options.map(function (option) {
      return '<option value="' + esc(option) + '"' + (option === selected ? ' selected' : '') + '>' + esc(option) + '</option>';
    }).join('') +
    '</select></div></div>';
}

function countSelectHTML() {
  var html = COUNT_OPTIONS.map(function (opt) {
    return '<option value="' + (opt.value === null ? 'all' : opt.value) + '">' + opt.label + '</option>';
  }).join('');
  return html + '<option value="custom">自定义</option>';
}

/* ---------------- 卡片 ---------------- */

// 帖子抬头：一个帖子的 POST 编号 / 张数 / 标题 / 作者 / 原帖都收在这里
function postHeadHTML(post, firstIndex) {
  var time = relTime(post.created_at);
  var metaBits = [];
  if (post.author) metaBits.push('<span>' + esc(post.author) + '</span>');
  if (time) metaBits.push('<span>' + esc(time) + '</span>');
  var meta = metaBits.join('<span class="post-head__dot" aria-hidden="true">·</span>');
  var title = post.title || '无题';
  var link = post.postUrl
    ? '<a class="post-head__link" href="' + esc(post.postUrl) + '" target="_blank" rel="noopener noreferrer" aria-label="在米游社打开原帖（新窗口）">原帖<svg class="ic" aria-hidden="true"><use href="#i-external"></use></svg></a>'
    : '';
  return '<header class="post-head">' +
    '<p class="post-head__top">' +
      '<span class="post-head__no">POST ' + pad2(post.no) + '</span>' +
      '<span class="post-head__count"><b>' + pad2(post.items.length) + '</b> 张 · 同一帖</span>' +
    '</p>' +
    '<h2 class="post-head__title">' +
      '<button class="post-head__title-btn" type="button" data-act="open-post" data-index="' + firstIndex + '" title="' + esc(title) + '" aria-label="从这帖的第一张看起：' + esc(title) + '">' + esc(title) + '</button>' +
    '</h2>' +
    '<p class="post-head__meta">' + meta + link + '</p>' +
  '</header>';
}

// 单张图片：在画廊里只是帖内的一张图（标题/作者由帖子抬头承担）
function cardHTML(item, index, mode) {
  var src = imageSrc(item.url);
  var faved = state.favIndex.has(item.url);
  var inPost = mode === 'image';
  var metaBits = [];
  if (item.author) metaBits.push(item.author);
  var time = relTime(item.created_at);
  if (time) metaBits.push(time);
  if (!inPost && item.k) metaBits.push(item.k + '/' + item.n);
  var meta = metaBits.map(function (bit) {
    return '<span>' + esc(bit) + '</span>';
  }).join('<span class="dot">·</span>');

  var actions = '';
  // 帖子抬头已经有「原帖」，帖内图片不再重复放原帖按钮
  if (item.post_url && !inPost) {
    actions += '<a class="act" data-act="post" href="' + esc(item.post_url) + '" target="_blank" rel="noopener noreferrer" aria-label="在米游社打开原帖" title="原帖"><svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5h14v11H12l-4 3v-3H5Z"/><path d="M8.5 9h7M8.5 12.5h4.5"/></svg></a>';
  }
  if (mode === 'fav') {
    actions += '<button class="act is-on" type="button" data-act="unfav" data-id="' + esc(item.id) + '" data-index="' + index + '" aria-label="取消收藏"><svg class="ic"><use href="#i-heart"></use></svg></button>';
    actions += '<button class="act" type="button" data-act="dl" data-index="' + index + '" aria-label="下载"><svg class="ic"><use href="#i-download"></use></svg></button>';
    actions += '<a class="act" data-act="open" href="' + esc(src) + '" target="_blank" rel="noopener noreferrer" aria-label="新窗口打开原图"><svg class="ic"><use href="#i-external"></use></svg></a>';
  } else {
    actions += '<button class="act' + (faved ? ' is-on' : '') + '" type="button" data-act="fav" data-index="' + index + '" aria-label="' + (faved ? '取消收藏' : '收藏') + '" aria-pressed="' + (faved ? 'true' : 'false') + '"><svg class="ic"><use href="#i-heart"></use></svg></button>';
    actions += '<button class="act" type="button" data-act="dl" data-index="' + index + '" aria-label="下载"><svg class="ic"><use href="#i-download"></use></svg></button>';
    actions += '<a class="act" data-act="open" href="' + esc(src) + '" target="_blank" rel="noopener noreferrer" aria-label="新窗口打开原图"><svg class="ic"><use href="#i-external"></use></svg></a>';
  }

  var removeBtn = '';
  if (mode === 'fav') {
    removeBtn = '<span class="photo-card__remove"><button class="act" type="button" data-act="unfav" data-id="' + esc(item.id) + '" data-index="' + index + '" aria-label="从收藏移除"><svg class="ic"><use href="#i-trash"></use></svg></button></span>';
  }

  var seq = inPost
    ? '<span class="photo-card__seq" aria-hidden="true">' + esc(item.k) + ' / ' + esc(item.n) + '</span>'
    : '';
  var info = inPost ? '' :
    '<div class="photo-card__info">' +
      '<h3 class="photo-card__title">' + esc(item.title || '无题') + '</h3>' +
      '<p class="photo-card__meta">' + meta + '</p>' +
    '</div>';
  var openLabel = '查看大图：' + (item.title || '无题') +
    (inPost ? '（第 ' + esc(item.k) + ' 张，共 ' + esc(item.n) + ' 张）' : '');

  return '<article class="photo-card' + (inPost ? ' photo-card--in-post' : '') + '" data-index="' + index + '">' +
    '<div class="photo-card__frame">' +
      '<div class="photo-card__media">' +
        '<button class="photo-card__open" type="button" data-act="open-lb" data-index="' + index + '" aria-label="' + esc(openLabel) + '">' +
          '<img src="' + esc(src) + '" alt="' + esc(item.title || '') + '" loading="lazy" decoding="async" referrerpolicy="no-referrer">' +
        '</button>' +
        '<span class="photo-card__no">' + pad3(index + 1) + '</span>' +
        seq +
        removeBtn +
        '<div class="photo-card__actions">' + actions + '</div>' +
      '</div>' +
      info +
    '</div>' +
  '</article>';
}

/* ---------------- 帖子分组（画廊层级） ---------------- */

// 同一 post_id 的图片归为一组；组内顺序 = 接口返回顺序 = 帖子内图片顺序
function groupCards(cards) {
  var groups = [];
  var byKey = Object.create(null);
  cards.forEach(function (item) {
    var key = item.post_id ? String(item.post_id) : 'u:' + item.url;
    var group = byKey[key];
    if (!group) {
      group = {
        key: key,
        postUrl: item.post_url || '',
        title: item.title || '',
        author: item.author || '',
        created_at: item.created_at,
        items: []
      };
      byKey[key] = group;
      groups.push(group);
    }
    group.items.push(item);
    if (!group.title && item.title) group.title = item.title;
    if (!group.postUrl && item.post_url) group.postUrl = item.post_url;
  });
  // 位置角标（k/N）按整组重新计算：跨页追加的帖子也能得到正确的 N
  groups.forEach(function (group) {
    group.items.forEach(function (item, i) {
      item.k = i + 1;
      item.n = group.items.length;
    });
  });
  return groups;
}

// 一个帖子 = 一张卡片（瀑布流的一项）：抬头 + 帖内横向图片带
function postCardHTML(group, groupIndex) {
  var count = group.items.length;
  var post = {
    no: groupIndex + 1,
    title: group.title,
    author: group.author,
    created_at: group.created_at,
    postUrl: group.postUrl,
    items: group.items
  };
  return '<article class="post-card" data-post="' + esc(group.key) + '" data-count="' + count + '" data-odd="' + (count % 2) + '">' +
    postHeadHTML(post, group.items[0].index) +
    '<div class="post-card__media">' + group.items.map(function (item) {
      return cardHTML(item, item.index, 'image');
    }).join('') + '</div>' +
  '</article>';
}

function postSkeletonHTML(cardCount) {
  var shapes = ['a', 'b', 'c'];
  var layout = [4, 2, 3, 6, 2, 5, 3, 4];
  var html = '<div class="masonry masonry--posts" aria-hidden="true">';
  for (var g = 0; g < cardCount; g += 1) {
    var n = layout[g % layout.length];
    html += '<article class="post-card post-card--skeleton" data-count="' + n + '" data-odd="' + (n % 2) + '">' +
      '<div class="post-head">' +
        '<p class="post-head__top"><span class="post-head__no">POST --</span></p>' +
        '<div class="sk-line"></div><div class="sk-line sk-line--short"></div>' +
      '</div>' +
      '<div class="post-card__media">';
    for (var i = 0; i < n; i += 1) {
      html += '<div class="sk-card"><div class="sk-frame"><div class="sk-img sk-img--' + shapes[i % shapes.length] + '"></div></div></div>';
    }
    html += '</div></article>';
  }
  html += '</div>';
  return html;
}
/* ---------------- 收藏数据同步 ---------------- */

async function loadFavoritesIndex() {
  try {
    var data = await api('/api/favorites');
    var items = (data && data.items) || [];
    state.favIndex = new Map();
    items.forEach(function (fav) {
      state.favIndex.set(fav.image_url, { id: fav.id });
    });
  } catch (err) {
    /* 收藏索引失败不阻塞画廊 */
  }
}

function syncFavButtons() {
  qa('[data-act="fav"]').forEach(function (btn) {
    var item = state.cards[Number(btn.getAttribute('data-index'))];
    var on = !!item && state.favIndex.has(item.url);
    btn.classList.toggle('is-on', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.setAttribute('aria-label', on ? '取消收藏' : '收藏');
  });
  var item = state.lb.items[state.lb.index];
  if (dom.lbFav && item) {
    var onLb = state.favIndex.has(item.url);
    dom.lbFav.classList.toggle('is-on', onLb);
    dom.lbFav.setAttribute('aria-pressed', onLb ? 'true' : 'false');
    var label = dom.lbFav.querySelector('span');
    if (label) label.textContent = onLb ? '已收藏' : '收藏';
  }
}

function removeFavLocally(id) {
  state.favIndex.forEach(function (value, key) {
    if (String(value.id) === String(id)) state.favIndex.delete(key);
  });
  state.favItems = state.favItems.filter(function (item) { return String(item.id) !== String(id); });
  if (state.route === 'favorites') {
    state.cards = state.favItems.slice();
    renderFavoritesGrid();
    var head = document.getElementById('headItems');
    if (head) head.textContent = pad3(state.favItems.length);
    if (state.lb.open) {
      state.lb.items = state.cards.slice();
      if (!state.lb.items.length) closeLightbox(false);
      else {
        if (state.lb.index >= state.lb.items.length) state.lb.index = state.lb.items.length - 1;
        renderLightbox();
      }
    }
  }
  syncFavButtons();
  loadStats();
}

async function toggleFavorite(item) {
  var existing = state.favIndex.get(item.url);
  if (existing) {
    await api('/api/favorites/' + encodeURIComponent(existing.id), { method: 'DELETE' });
    state.favIndex.delete(item.url);
    removeFavLocally(existing.id);
    toast('已取消收藏');
  } else {
    var created = await api('/api/favorites', {
      method: 'POST',
      body: {
        image_url: item.url,
        post_id: item.post_id || '',
        title: item.title || '',
        author: item.author || '',
        game: item.game || '',
        kind: item.kind || ''
      }
    });
    state.favIndex.set(item.url, { id: created && created.id ? created.id : 0 });
    syncFavButtons();
    toast('已收藏');
    if (state.route === 'favorites' && state.ctx) loadFavorites(state.ctx);
    loadStats();
  }
}

async function downloadItem(item, btn) {
  if (btn) btn.disabled = true;
  try {
    await api('/api/download', {
      method: 'POST',
      body: {
        image_url: item.url,
        game: item.game || '',
        kind: item.kind || '',
        post_id: item.post_id || '',
        title: item.title || '',
        author: item.author || ''
      }
    });
    toast('已加入下载队列');
    if (state.route === 'downloads' && state.ctx) loadTasks(state.ctx);
    loadStats();
  } catch (err) {
    toast(err.message || '下载失败', 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

/* ---------------- 画廊 ---------------- */

function tabHTML(items, attr, active) {
  return items.map(function (item) {
    var on = item === active;
    return '<button type="button" class="tab' + (on ? ' is-active' : '') + '" data-' + attr + '="' + esc(item) + '">' + esc(item) + '</button>';
  }).join('');
}

function countsHTML(active) {
  return COUNT_OPTIONS.map(function (opt) {
    var on = opt.value === active;
    return '<button type="button" class="counts__btn' + (on ? ' is-active' : '') + '" data-count="' + (opt.value === null ? 'all' : opt.value) + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + opt.label + '</button>';
  }).join('');
}

function pageGallery() {
  var ctx = beginPage();
  teardownFeedObserver();
  state.cards = [];
  state.feed = null;
  state.cursor = null;
  state.hasMore = true;
  state.feedLoading = false;
  state.feedError = '';
  state.seenUrls = new Set();
  state.feedSeq += 1;
  state.tasksActive = false;
  var page = dom.page;
  page.innerHTML = pageHeadHTML({
    eyebrow: 'GALLERY / ' + state.game,
    title: '画廊',
    sub: '米游社公开 cos 作品的每日选辑。瀑布流铺排，每帖首图标注标题与张数、其余带 POST 编号，点开查看原图，也可收藏或下载。',
    aside: headStatHTML('—', 'POSTS', 'headPosts') + headStatHTML('—', 'FRAMES', 'headFrames')
  }) + [
    '<section class="filters" aria-label="筛选">',
      '<div class="filter-row">',
        '<span class="filter-label">GAME</span>',
        '<div class="filter-scroll"><div class="tabs" id="gameTabs">' + tabHTML(state.games, 'game', state.game) + '</div></div>',
      '</div>',
      '<div class="filter-row">',
        '<span class="filter-label">SOURCE</span>',
        '<div class="filter-scroll"><div class="tabs" id="kindTabs">' + tabHTML(allSources(), 'kind', state.kind) + '</div></div>',
        '<div class="filter-tools">',
          '<div class="counts" role="group" aria-label="图片数量">' + countsHTML(state.count) + '</div>',
          '<button class="icon-btn" id="refreshBtn" type="button" aria-label="刷新"><svg class="ic"><use href="#i-refresh"></use></svg></button>',
        '</div>',
      '</div>',
      '<div class="search-row" id="searchRow"' + (state.kind === SEARCH ? '' : ' hidden') + '>',
        '<svg class="ic" aria-hidden="true"><use href="#i-search"></use></svg>',
        '<input class="search-input" id="searchInput" type="search" placeholder="输入关键词，回车搜索…" value="' + esc(state.keyword) + '" aria-label="搜索关键词" enterkeyhint="search">',
        '<button class="btn btn--ghost" id="searchBtn" type="button">搜索</button>',
      '</div>',
    '</section>',
    '<div class="feed-status">',
      '<p id="feedNote">—</p>',
      '<p class="feed-status__busy" id="feedBusy">更新中…</p>',
    '</div>',
    '<div id="feedOut">' + postSkeletonHTML(6) + '</div>'
  ].join('');
  bindGallery(ctx);
  if (state.kind === SEARCH && !state.keyword.trim()) renderGalleryHint();
  else loadFeed(ctx, {});
}

function bindGallery(ctx) {
  var gameTabs = document.getElementById('gameTabs');
  if (gameTabs) {
    gameTabs.addEventListener('click', function (ev) {
      var btn = ev.target.closest('[data-game]');
      if (!btn) return;
      var game = btn.getAttribute('data-game');
      if (!game || game === state.game) return;
      state.game = game;
      savePrefs();
      syncTabs(gameTabs, 'game', game);
      var eyebrow = q('.page-head__eyebrow');
      if (eyebrow) eyebrow.textContent = 'GALLERY / ' + state.game;
      loadFeed(ctx, {});
    });
  }

  var kindTabs = document.getElementById('kindTabs');
  if (kindTabs) {
    kindTabs.addEventListener('click', function (ev) {
      var btn = ev.target.closest('[data-kind]');
      if (!btn) return;
      var kind = btn.getAttribute('data-kind');
      if (!kind || kind === state.kind) return;
      state.kind = kind;
      savePrefs();
      syncTabs(kindTabs, 'kind', kind);
      var row = document.getElementById('searchRow');
      if (row) row.hidden = kind !== SEARCH;
      if (kind === SEARCH && !state.keyword.trim()) {
        renderGalleryHint();
        var input = document.getElementById('searchInput');
        if (input) input.focus();
        return;
      }
      loadFeed(ctx, {});
    });
  }

  var input = document.getElementById('searchInput');
  if (input) {
    input.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        applySearch(ctx);
      }
    });
  }
  var searchBtn = document.getElementById('searchBtn');
  if (searchBtn) searchBtn.addEventListener('click', function () { applySearch(ctx); });

  var counts = q('.counts');
  if (counts) {
    counts.addEventListener('click', function (ev) {
      var btn = ev.target.closest('[data-count]');
      if (!btn) return;
      var raw = btn.getAttribute('data-count');
      state.count = raw === 'all' ? null : Number(raw);
      savePrefs();
      syncCounts();
      loadFeed(ctx, {});
    });
  }

  var refreshBtn = document.getElementById('refreshBtn');
  if (refreshBtn) {
    refreshBtn.addEventListener('click', function () {
      if (state.kind === SEARCH && !state.keyword.trim()) {
        renderGalleryHint();
        return;
      }
      loadFeed(ctx, { refresh: true });
    });
  }
}

function applySearch(ctx) {
  var input = document.getElementById('searchInput');
  if (!input) return;
  state.keyword = input.value.trim();
  savePrefs();
  if (!state.keyword) {
    renderGalleryHint();
    return;
  }
  loadFeed(ctx, {});
}

function syncTabs(root, attr, value) {
  qa('[data-' + attr + ']', root).forEach(function (btn) {
    btn.classList.toggle('is-active', btn.getAttribute('data-' + attr) === value);
  });
}

function syncCounts() {
  qa('.counts__btn').forEach(function (btn) {
    var raw = btn.getAttribute('data-count');
    var value = raw === 'all' ? null : Number(raw);
    var on = value === state.count;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}

function setFeedBusy(on) {
  var busy = document.getElementById('feedBusy');
  if (busy) busy.classList.toggle('is-on', !!on);
  var btn = document.getElementById('refreshBtn');
  if (btn) {
    btn.classList.toggle('is-busy', !!on);
    btn.disabled = !!on;
  }
}

function feedItems(feed) {
  var imgs = (feed && feed.images) || [];
  // 帖子元数据兜底：个别图片条目可能缺标题/作者，用同页的 posts 补上
  var posts = {};
  ((feed && feed.posts) || []).forEach(function (post) {
    if (post && post.post_id) posts[String(post.post_id)] = post;
  });
  var totals = {};
  imgs.forEach(function (im) {
    var pid = im.post_id || 'x';
    totals[pid] = (totals[pid] || 0) + 1;
  });
  var seen = {};
  return imgs.map(function (im, index) {
    var pid = im.post_id || 'x';
    var post = posts[String(pid)] || {};
    seen[pid] = (seen[pid] || 0) + 1;
    return {
      url: im.url,
      title: im.title || post.title || '',
      author: im.author || post.author || '',
      created_at: im.created_at || post.created_at,
      post_id: im.post_id || '',
      post_url: im.post_url || post.post_url || '',
      game: feed.game || '',
      kind: feed.kind || '',
      k: seen[pid],
      n: totals[pid] || 1,
      index: index
    };
  });
}

/* ---------------- feed 分页 ---------------- */

function feedParams(cursor, count) {
  var params = new URLSearchParams();
  params.set('game', state.game);
  params.set('kind', state.kind);
  if (state.kind === SEARCH) params.set('keyword', state.keyword.trim());
  if (cursor) params.set('cursor', String(cursor));
  if (count !== null && count !== undefined && Number(count) > 0) params.set('count', String(count));
  return params;
}

function absorbItems(data) {
  var items = feedItems(data);
  var fresh = [];
  var offset = state.cards.length;
  items.forEach(function (item) {
    if (!item.url || state.seenUrls.has(item.url)) return;
    state.seenUrls.add(item.url);
    item.index = offset + fresh.length;
    fresh.push(item);
  });
  return fresh;
}

function feedMoreHTML() {
  return '<div class="feed-more" id="feedMore" data-act="more">' +
    '<span class="feed-more__line" aria-hidden="true"></span>' +
    '<div class="feed-more__inner">' +
      '<p class="feed-more__text" id="feedMoreText">继续下滑加载更多</p>' +
      '<button class="feed-more__btn" id="feedMoreBtn" type="button" data-act="more" hidden>继续加载</button>' +
    '</div>' +
  '</div>';
}

function renderFeedMore() {
  var el = document.getElementById('feedMore');
  if (!el) return;
  var text = document.getElementById('feedMoreText');
  var btn = document.getElementById('feedMoreBtn');
  if (!text || !btn) return;
  var total = state.cards.length;
  var rank = RANK_KINDS.indexOf(state.kind) >= 0;
  el.classList.remove('is-loading', 'is-error', 'is-done');
  btn.hidden = true;
  if (state.feedError) {
    el.classList.add('is-error');
    text.textContent = '加载失败，点击重试';
    btn.hidden = false;
    btn.textContent = '重试';
    return;
  }
  if (state.feedLoading) {
    el.classList.add('is-loading');
    text.textContent = '加载中…';
    return;
  }
  if (!state.hasMore) {
    el.classList.add('is-done');
    text.textContent = '已加载全部 · 共 ' + total + ' 张' + (rank ? ' · 榜单上游仅提供 20 帖' : '');
    return;
  }
  if (state.count !== null && total >= state.count) {
    text.textContent = '已加载 ' + total + ' 张';
    btn.hidden = false;
    btn.textContent = '继续加载';
    return;
  }
  text.textContent = '继续下滑加载更多';
}

function renderFeedSkeleton() {
  var out = document.getElementById('feedOut');
  if (out) out.innerHTML = postSkeletonHTML(6);
}

function renderFeedFirst() {
  var out = document.getElementById('feedOut');
  if (!out) return;
  if (!state.cards.length) {
    out.innerHTML = emptyStateHTML({
      eyebrow: 'NO RESULTS / 空',
      title: '没有找到相关作品',
      text: '试试切换游戏或来源，也可以回到热门榜单重新开始。',
      actions: [{ href: '#/gallery', label: '回到画廊', variant: 'btn--accent' }]
    });
    return;
  }
  out.innerHTML = '<div class="masonry masonry--posts" id="feedGrid">' + groupCards(state.cards).map(function (group, index) {
    return postCardHTML(group, index);
  }).join('') + '</div>' + feedMoreHTML();
  renderFeedMore();
}

function appendFeedItems(fresh) {
  if (!fresh.length) return;
  var grid = document.getElementById('feedGrid');
  if (!grid) {
    renderFeedFirst();
    return;
  }
  // 一个帖子一张卡：新帖追加到末尾；跨页补图的老帖就地换掉这一张卡
  var groups = groupCards(state.cards);
  var byKey = {};
  qa('.post-card', grid).forEach(function (el) {
    byKey[el.getAttribute('data-post')] = el;
  });
  groups.forEach(function (group, index) {
    var el = byKey[group.key];
    if (!el) {
      grid.insertAdjacentHTML('beforeend', postCardHTML(group, index));
      return;
    }
    if (Number(el.getAttribute('data-count')) === group.items.length) return;
    el.outerHTML = postCardHTML(group, index);
  });
}

function syncLightboxItems() {
  if (!state.lb.open) return;
  if (!state.cards.length) {
    closeLightbox(false);
    return;
  }
  if (state.lb.index >= state.cards.length) state.lb.index = state.cards.length - 1;
  state.lb.items = state.cards.slice();
  if (dom.lbCounter) dom.lbCounter.textContent = pad3(state.lb.index + 1) + ' / ' + pad3(state.lb.items.length);
}

function teardownFeedObserver() {
  if (feedObserver) {
    try {
      feedObserver.disconnect();
    } catch (err) {
      /* 忽略 */
    }
    feedObserver = null;
  }
}

function setupFeedObserver(ctx) {
  teardownFeedObserver();
  var sentinel = document.getElementById('feedMore');
  if (!sentinel || typeof IntersectionObserver === 'undefined') return;
  feedObserver = new IntersectionObserver(function (entries) {
    var hit = entries.some(function (entry) { return entry.isIntersecting; });
    if (!hit) return;
    if (state.count !== null) return;
    if (!state.hasMore || state.feedLoading) return;
    loadNextPage(ctx);
  }, { root: dom.scrollArea, rootMargin: '600px 0px 0px 0px', threshold: 0 });
  feedObserver.observe(sentinel);
}

async function loadFeed(ctx, opts) {
  opts = opts || {};
  if (!isLive(ctx)) return;
  var keyword = state.keyword.trim();
  if (state.kind === SEARCH && !keyword) {
    renderGalleryHint();
    return;
  }
  teardownFeedObserver();
  state.feedSeq += 1;
  var feedSeq = state.feedSeq;
  var keep = !!(opts.refresh && state.cards.length);
  state.feedLoading = true;
  state.feedError = '';
  state.cursor = null;
  state.hasMore = true;
  state.seenUrls = new Set();
  if (!keep) {
    state.cards = [];
    state.feed = null;
    renderFeedSkeleton();
    updateGalleryHead();
  }
  setFeedBusy(true);
  try {
    var params = feedParams(null, state.count);
    if (opts.refresh) params.set('refresh', '1');
    var data = await api('/api/feed?' + params.toString(), { signal: ctx.signal });
    if (!isLive(ctx) || feedSeq !== state.feedSeq) return;
    state.feed = data;
    state.cards = [];
    var fresh = absorbItems(data);
    fresh.forEach(function (item) { state.cards.push(item); });
    state.cursor = data.next_cursor || null;
    state.hasMore = !!data.has_more && !!state.cursor;
    renderFeedFirst();
    updateFeedNote();
    updateGalleryHead();
    syncLightboxItems();
    state.feedLoading = false;
    if (state.count !== null && state.hasMore && state.cards.length < state.count) {
      await autoFill(ctx);
    } else if (state.count === null) {
      setupFeedObserver(ctx);
    }
    renderFeedMore();
  } catch (err) {
    if (!isLive(ctx) || isAbort(err) || feedSeq !== state.feedSeq) return;
    state.feedError = err.message || '加载失败';
    if (!state.cards.length) {
      renderFeedError(err);
    } else {
      toast(state.feedError, 'error');
      renderFeedMore();
    }
  } finally {
    if (isLive(ctx) && feedSeq === state.feedSeq) {
      state.feedLoading = false;
      setFeedBusy(false);
      renderFeedMore();
    }
  }
}

async function loadNextPage(ctx, opts) {
  opts = opts || {};
  if (!isLive(ctx)) return false;
  if (state.feedLoading || !state.hasMore || !state.cursor) return false;
  if (state.feedError && !opts.force) return false;
  var feedSeq = state.feedSeq;
  var countParam = null;
  if (state.count !== null && !opts.force) {
    var remaining = state.count - state.cards.length;
    if (remaining <= 0) {
      renderFeedMore();
      return false;
    }
    countParam = remaining;
  }
  state.feedLoading = true;
  state.feedError = '';
  renderFeedMore();
  try {
    var data = await api('/api/feed?' + feedParams(state.cursor, countParam).toString(), { signal: ctx.signal });
    if (!isLive(ctx) || feedSeq !== state.feedSeq) return false;
    var fresh = absorbItems(data);
    fresh.forEach(function (item) { state.cards.push(item); });
    state.cursor = data.next_cursor || null;
    state.hasMore = !!data.has_more && !!state.cursor;
    appendFeedItems(fresh);
    updateFeedNote();
    updateGalleryHead();
    syncLightboxItems();
    return fresh.length > 0;
  } catch (err) {
    if (!isLive(ctx) || isAbort(err) || feedSeq !== state.feedSeq) return false;
    state.feedError = err.message || '加载失败';
    return false;
  } finally {
    if (isLive(ctx) && feedSeq === state.feedSeq) {
      state.feedLoading = false;
      renderFeedMore();
    }
  }
}

async function autoFill(ctx) {
  var guard = 0;
  while (isLive(ctx) && state.count !== null && state.hasMore && state.cards.length < state.count && guard < 6) {
    guard += 1;
    await loadNextPage(ctx);
    if (state.feedError) break;
  }
  renderFeedMore();
}

function updateGalleryHead() {
  var total = state.cards.length;
  var head = document.getElementById('headFrames');
  if (head) head.textContent = total ? pad3(total) : '—';
  var posts = document.getElementById('headPosts');
  if (posts) posts.textContent = total ? pad2(groupCards(state.cards).length) : '—';
}

function updateFeedNote() {
  var note = document.getElementById('feedNote');
  if (!note) return;
  if (!state.feed) {
    note.textContent = '—';
    return;
  }
  var parts = [state.cards.length + ' 张作品', groupCards(state.cards).length + ' 个帖子'];
  if (state.feed.fetched_at) parts.push('更新于 ' + fmtTime(state.feed.fetched_at));
  parts.push(state.feed.cached ? '缓存命中' : '实时抓取');
  note.textContent = parts.join(' · ');
}

function renderGalleryHint() {
  teardownFeedObserver();
  state.cards = [];
  state.feed = null;
  state.cursor = null;
  state.hasMore = true;
  state.feedLoading = false;
  state.feedError = '';
  state.seenUrls = new Set();
  state.feedSeq += 1;
  var out = document.getElementById('feedOut');
  if (out) {
    out.innerHTML = emptyStateHTML({
      eyebrow: 'SEARCH / 搜索',
      title: '输入关键词开始搜索',
      text: '例如角色名、作品名或作者。搜索会直接查询米游社公开接口。'
    });
  }
  var note = document.getElementById('feedNote');
  if (note) note.textContent = '等待关键词';
  var head = document.getElementById('headFrames');
  if (head) head.textContent = '—';
  var posts = document.getElementById('headPosts');
  if (posts) posts.textContent = '—';
}

function renderFeedError(err) {
  var out = document.getElementById('feedOut');
  if (!out) return;
  if (state.cards.length) {
    toast(err.message || '刷新失败', 'error');
    return;
  }
  out.innerHTML = errorStateHTML(err.message || '加载失败');
  var note = document.getElementById('feedNote');
  if (note) note.textContent = '加载失败';
}

/* ---------------- 收藏页 ---------------- */

function pageFavorites() {
  var ctx = beginPage();
  state.cards = [];
  var page = dom.page;
  page.innerHTML = pageHeadHTML({
    eyebrow: 'ARCHIVE / FAVORITES',
    title: '收藏',
    sub: '在画廊里留档的作品，按收藏时间倒序排列。',
    aside: headStatHTML('—', 'ITEMS', 'headItems')
  }) + '<div id="favOut">' + skeletonHTML(4) + '</div>';
  loadFavorites(ctx);
}

async function loadFavorites(ctx) {
  try {
    var data = await api('/api/favorites', { signal: ctx.signal });
    if (!isLive(ctx)) return;
    var items = (data && data.items) || [];
    state.favItems = items.map(function (fav) {
      return {
        id: fav.id,
        url: fav.image_url,
        title: fav.title || '',
        author: fav.author || '',
        created_at: fav.created_at,
        post_id: fav.post_id || '',
        post_url: fav.post_url || '',
        game: fav.game || '',
        kind: fav.kind || ''
      };
    });
    state.favIndex = new Map();
    state.favItems.forEach(function (item) {
      state.favIndex.set(item.url, { id: item.id });
    });
    state.cards = state.favItems.slice();
    renderFavoritesGrid();
    var head = document.getElementById('headItems');
    if (head) head.textContent = pad3(state.favItems.length);
    if (state.lb.open) {
      state.lb.items = state.cards.slice();
      if (!state.lb.items.length) closeLightbox(false);
      else {
        if (state.lb.index >= state.lb.items.length) state.lb.index = state.lb.items.length - 1;
        renderLightbox();
      }
    }
  } catch (err) {
    if (!isLive(ctx) || isAbort(err)) return;
    var out = document.getElementById('favOut');
    if (out) out.innerHTML = errorStateHTML(err.message || '收藏加载失败');
  }
}

function renderFavoritesGrid() {
  var out = document.getElementById('favOut');
  if (!out) return;
  if (!state.cards.length) {
    out.innerHTML = emptyStateHTML({
      eyebrow: 'ARCHIVE / 空',
      title: '还没有收藏',
      text: '在画廊点击照片右下角的心形，就能把作品留在这里。',
      actions: [{ href: '#/gallery', label: '去画廊看看', variant: 'btn--accent' }]
    });
    return;
  }
  out.innerHTML = '<div class="masonry">' + state.cards.map(function (item, index) {
    return cardHTML(item, index, 'fav');
  }).join('') + '</div>';
}

/* ---------------- 下载页 ---------------- */

function pageDownloads() {
  var ctx = beginPage();
  state.cards = [];
  state.tasksActive = false;
  var page = dom.page;
  page.innerHTML = pageHeadHTML({
    eyebrow: 'DOWNLOADS / 下载',
    title: '下载',
    sub: '把整期榜单或单张作品保存到本地。任务串行执行，进度实时更新。',
    aside: headStatHTML('—', 'ARCHIVE', 'headArchive')
  }) + [
    '<div class="dl-layout">',
      '<section class="dl-panel" aria-label="新建下载">',
        '<p class="eyebrow">NEW TASK</p>',
        '<h2 class="dl-panel__title">新建下载</h2>',
        '<form id="dlForm">',
          selectFieldHTML('dlGame', '游戏', state.games, state.game),
          selectFieldHTML('dlKind', '来源', allSources(), state.kind === SEARCH ? '热门' : state.kind),
          '<div class="field">',
            '<label class="field__label" for="dlCount">数量</label>',
            '<div class="select-wrap"><select class="select" id="dlCount">' + countSelectHTML() + '</select></div>',
            '<input class="input" id="dlCountCustom" type="number" min="1" step="1" placeholder="输入张数" hidden>',
          '</div>',
          '<div class="field">',
            '<label class="field__label" for="dlKeyword">关键词（可选）</label>',
            '<input class="input" id="dlKeyword" type="text" placeholder="仅搜索来源需要">',
          '</div>',
          '<div class="field">',
            '<label class="switch"><input type="checkbox" id="dlRandom"><span class="switch__track"></span><span class="switch__text">随机抽取</span></label>',
          '</div>',
          '<button class="btn btn--accent btn--block" type="submit" id="dlSubmit">开始下载</button>',
          '<p class="form__hint">「全部」会保存该来源当前可见的所有图片；重复图片会自动跳过。</p>',
        '</form>',
      '</section>',
      '<div class="dl-main">',
        '<section class="block" aria-label="任务队列">',
          '<div class="block__head"><h2 class="block__title">任务队列</h2><span class="block__note" id="taskNote">—</span></div>',
          '<div id="taskOut"><p class="task-empty">载入任务…</p></div>',
        '</section>',
        '<section class="block" aria-label="已下载归档">',
          '<div class="block__head"><h2 class="block__title">已下载归档</h2><span class="block__note" id="archiveNote">—</span></div>',
          '<div id="archiveOut"><p class="task-empty">载入归档…</p></div>',
        '</section>',
      '</div>',
    '</div>'
  ].join('');
  bindDownloadForm(ctx);
  loadTasks(ctx);
  loadDownloads(ctx);
  setPageInterval(function () { pollTasks(ctx); }, 2500);
}

function bindDownloadForm(ctx) {
  var form = document.getElementById('dlForm');
  if (!form) return;
  var countSel = document.getElementById('dlCount');
  var custom = document.getElementById('dlCountCustom');
  if (countSel && custom) {
    countSel.addEventListener('change', function () {
      var isCustom = countSel.value === 'custom';
      custom.hidden = !isCustom;
      if (isCustom) custom.focus();
    });
  }
  form.addEventListener('submit', async function (ev) {
    ev.preventDefault();
    var btn = document.getElementById('dlSubmit');
    var game = document.getElementById('dlGame').value;
    var kind = document.getElementById('dlKind').value;
    var keyword = (document.getElementById('dlKeyword').value || '').trim();
    var random = document.getElementById('dlRandom').checked;
    var body = { game: game, kind: kind, keyword: keyword, random: random };
    var raw = countSel ? countSel.value : 'all';
    if (raw === 'custom') {
      var n = parseInt(custom.value, 10);
      if (!(n > 0)) {
        toast('请输入有效的数量', 'error');
        custom.focus();
        return;
      }
      body.count = n;
    } else if (raw !== 'all') {
      body.count = Number(raw);
    }
    if (kind === SEARCH && !keyword) {
      toast('搜索下载需要关键词', 'error');
      return;
    }
    if (btn) {
      btn.disabled = true;
      btn.textContent = '提交中…';
    }
    try {
      var res = await api('/api/download', { method: 'POST', body: body });
      toast('已加入下载队列 · ' + ((res && res.total) || 0) + ' 张');
      loadTasks(ctx);
    } catch (err) {
      toast(err.message || '提交失败', 'error');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = '开始下载';
      }
    }
  });
}

function isTaskActive(task) {
  return task.status === 'queued' || task.status === 'running';
}

async function loadTasks(ctx) {
  if (!ctx || !isLive(ctx)) return;
  try {
    var data = await api('/api/tasks', { signal: ctx.signal });
    if (!isLive(ctx)) return;
    state.tasks = (data && data.items) || [];
    renderTasks();
    var active = state.tasks.some(isTaskActive);
    if (state.tasksActive && !active) {
      loadDownloads(ctx);
      loadStats();
    }
    state.tasksActive = active;
  } catch (err) {
    if (isAbort(err) || !isLive(ctx)) return;
  }
}

function pollTasks(ctx) {
  if (!isLive(ctx)) return;
  if (!state.tasks.some(isTaskActive)) return;
  loadTasks(ctx);
}

function taskHTML(task) {
  var total = Number(task.total) || 0;
  var done = Number(task.done) || 0;
  var pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
  var labels = { queued: '排队中', running: '下载中', done: '已完成', error: '失败' };
  var label = labels[task.status] || task.status || '未知';
  var cls = 'task task--' + (task.status || 'queued');
  var meta = label + ' · ' + done + ' / ' + total + ' · 失败 ' + (Number(task.failed) || 0);
  if (task.error) meta += ' · ' + task.error;
  return '<li class="' + cls + '">' +
    '<span class="task__dot" aria-hidden="true"></span>' +
    '<div class="task__body">' +
      '<p class="task__title">' + esc(task.game || '') + ' · ' + esc(task.kind || '') +
        ' <span class="task__id">#' + esc(String(task.id || '').slice(0, 6)) + '</span></p>' +
      '<div class="task__bar"><i style="width:' + pct + '%"></i></div>' +
      '<p class="task__meta">' + esc(meta) + '</p>' +
    '</div>' +
    '<span class="task__pct">' + (task.status === 'done' ? '100%' : pct + '%') + '</span>' +
  '</li>';
}

function renderTasks() {
  var out = document.getElementById('taskOut');
  if (!out) return;
  var note = document.getElementById('taskNote');
  if (note) note.textContent = state.tasks.length ? (state.tasks.length + ' 条记录') : '—';
  if (!state.tasks.length) {
    out.innerHTML = '<p class="task-empty">暂无下载任务</p>';
    return;
  }
  out.innerHTML = '<ul class="task-list">' + state.tasks.map(taskHTML).join('') + '</ul>';
}

async function loadDownloads(ctx) {
  if (!ctx || !isLive(ctx)) return;
  try {
    var data = await api('/api/downloads?limit=100&offset=0', { signal: ctx.signal });
    if (!isLive(ctx)) return;
    state.downloads = (data && data.items) || [];
    renderDownloads();
    var head = document.getElementById('headArchive');
    if (head && state.stats) head.textContent = fmtBytes(state.stats.download_bytes);
  } catch (err) {
    if (isAbort(err) || !isLive(ctx)) return;
    var out = document.getElementById('archiveOut');
    if (out) out.innerHTML = '<p class="task-empty">归档加载失败</p>';
  }
}

function archiveCardHTML(item) {
  var postLink = item.post_url
    ? ' · <a class="archive-card__post" href="' + esc(item.post_url) + '" target="_blank" rel="noopener noreferrer" title="在米游社打开原帖">原帖</a>'
    : '';
  return '<article class="archive-card" data-id="' + esc(item.id) + '">' +
    '<div class="archive-card__media">' +
      '<img src="' + esc(item.url) + '" alt="' + esc(item.title || '') + '" loading="lazy" decoding="async" referrerpolicy="no-referrer">' +
      '<button class="act archive-card__del" type="button" data-act="del-file" data-id="' + esc(item.id) + '" aria-label="删除此文件"><svg class="ic"><use href="#i-trash"></use></svg></button>' +
    '</div>' +
    '<p class="archive-card__name">' + esc(item.name || '') + '</p>' +
    '<p class="archive-card__meta">' + esc((item.game || '') + ' · ' + (item.kind || '') + ' · ' + fmtBytes(item.size)) + postLink + '</p>' +
  '</article>';
}

function renderDownloads() {
  var out = document.getElementById('archiveOut');
  if (!out) return;
  var note = document.getElementById('archiveNote');
  if (note) note.textContent = state.downloads.length ? (state.downloads.length + ' 个文件') : '—';
  if (!state.downloads.length) {
    out.innerHTML = '<p class="task-empty">还没有下载任何作品</p>';
    return;
  }
  out.innerHTML = '<div class="archive-grid">' + state.downloads.map(archiveCardHTML).join('') + '</div>';
}

async function deleteDownload(id) {
  var ok = await confirmDialog({
    title: '删除本地文件',
    message: '将从磁盘删除该图片，并移除下载记录。此操作不可撤销。',
    okText: '删除'
  });
  if (!ok) return;
  try {
    await api('/api/downloads/' + encodeURIComponent(id), { method: 'DELETE' });
    state.downloads = state.downloads.filter(function (item) { return String(item.id) !== String(id); });
    renderDownloads();
    toast('已删除');
    loadStats();
  } catch (err) {
    toast(err.message || '删除失败', 'error');
  }
}

/* ---------------- 定时任务 ---------------- */

function pageSchedules() {
  var ctx = beginPage();
  state.cards = [];
  var page = dom.page;
  page.innerHTML = pageHeadHTML({
    eyebrow: 'SCHEDULES / 定时任务',
    title: '定时任务',
    sub: '按服务器本地时间自动抓取榜单，可同时保存图片。替代旧的每日推送。',
    aside: headStatHTML('—', 'JOBS', 'headSchedules')
  }) + [
    '<form id="schForm" class="sch-form">',
      selectFieldHTML('schGame', '游戏', state.games, state.game),
      selectFieldHTML('schKind', '来源', SCHEDULE_KINDS, '日榜'),
      '<div class="field"><label class="field__label" for="schTime">时间</label><input class="input" id="schTime" type="time" value="08:30" step="60"></div>',
      '<div class="field"><label class="field__label" for="schCount">数量</label><div class="select-wrap"><select class="select" id="schCount">' + countSelectHTML() + '</select></div></div>',
      '<div class="field"><label class="switch"><input type="checkbox" id="schDownload" checked><span class="switch__track"></span><span class="switch__text">自动下载</span></label></div>',
      '<div class="sch-form__submit"><button class="btn btn--accent" type="submit">添加任务</button></div>',
    '</form>',
    '<div id="schOut"><p class="task-empty">载入定时任务…</p></div>'
  ].join('');
  bindScheduleForm(ctx);
  loadSchedules(ctx);
}

function bindScheduleForm(ctx) {
  var form = document.getElementById('schForm');
  if (!form) return;
  form.addEventListener('submit', async function (ev) {
    ev.preventDefault();
    var game = document.getElementById('schGame').value;
    var kind = document.getElementById('schKind').value;
    var time = document.getElementById('schTime').value;
    var raw = document.getElementById('schCount').value;
    var download = document.getElementById('schDownload').checked;
    var body = { game: game, kind: kind, time: time, download: download, enabled: true };
    if (raw === 'custom') {
      toast('定时任务请选择预设数量', 'error');
      return;
    }
    if (raw !== 'all') body.count = Number(raw);
    try {
      await api('/api/schedules', { method: 'POST', body: body });
      toast('已添加定时任务');
      loadSchedules(ctx);
    } catch (err) {
      toast(err.message || '添加失败', 'error');
    }
  });
}

async function loadSchedules(ctx) {
  if (!ctx || !isLive(ctx)) return;
  try {
    var data = await api('/api/schedules', { signal: ctx.signal });
    if (!isLive(ctx)) return;
    state.schedules = (data && data.items) || [];
    renderSchedules();
    var head = document.getElementById('headSchedules');
    if (head) head.textContent = pad3(state.schedules.length);
  } catch (err) {
    if (isAbort(err) || !isLive(ctx)) return;
    var out = document.getElementById('schOut');
    if (out) out.innerHTML = errorStateHTML(err.message || '定时任务加载失败');
  }
}

function scheduleHTML(item, index) {
  var enabled = !!item.enabled;
  var countLabel = item.count ? (item.count + ' 张') : '全部';
  var statusMap = { ok: '成功', error: '失败' };
  var status = statusMap[item.last_status] || '未运行';
  var statusCls = item.last_status === 'ok' ? ' is-ok' : (item.last_status === 'error' ? ' is-error' : '');
  var when = item.last_run ? fmtDateTime(item.last_run) : '尚未执行';
  return '<li class="sch-row" data-id="' + esc(item.id) + '">' +
    '<span class="sch-row__no">' + pad2(index + 1) + '</span>' +
    '<div class="sch-row__main">' +
      '<p class="sch-row__title">' + esc(item.game) + ' · ' + esc(item.kind) + '</p>' +
      '<p class="sch-row__sub">' + esc(when) + '</p>' +
    '</div>' +
    '<span class="sch-row__time">' + esc(item.time) + '</span>' +
    '<span class="sch-row__count">' + esc(countLabel) + '</span>' +
    '<span class="sch-row__status' + statusCls + '">' + esc(status) + ' · ' + (item.download ? '自动下载' : '仅抓取') + '</span>' +
    '<div class="sch-row__actions">' +
      '<label class="switch"><input type="checkbox" data-sch-toggle="' + esc(item.id) + '"' + (enabled ? ' checked' : '') + ' aria-label="启用或暂停该任务"><span class="switch__track"></span></label>' +
      '<button class="icon-btn" type="button" data-act="del-sch" data-id="' + esc(item.id) + '" aria-label="删除任务"><svg class="ic"><use href="#i-trash"></use></svg></button>' +
    '</div>' +
  '</li>';
}

function renderSchedules() {
  var out = document.getElementById('schOut');
  if (!out) return;
  if (!state.schedules.length) {
    out.innerHTML = emptyStateHTML({
      eyebrow: 'SCHEDULES / 空',
      title: '还没有定时任务',
      text: '新增一个任务，到点自动抓取榜单并按需保存图片，替代旧的 QQ 每日推送。'
    });
    return;
  }
  out.innerHTML = '<ul class="sch-list">' + state.schedules.map(scheduleHTML).join('') + '</ul>';
}

async function toggleSchedule(id, enabled) {
  try {
    var updated = await api('/api/schedules/' + encodeURIComponent(id), { method: 'PATCH', body: { enabled: enabled } });
    if (updated) {
      state.schedules = state.schedules.map(function (item) {
        return String(item.id) === String(id) ? updated : item;
      });
    }
    renderSchedules();
    toast(enabled ? '已启用' : '已暂停');
  } catch (err) {
    toast(err.message || '更新失败', 'error');
    renderSchedules();
  }
}

async function deleteSchedule(id) {
  var ok = await confirmDialog({
    title: '删除定时任务',
    message: '删除后不会再自动抓取该榜单，已下载的图片不受影响。',
    okText: '删除'
  });
  if (!ok) return;
  try {
    await api('/api/schedules/' + encodeURIComponent(id), { method: 'DELETE' });
    state.schedules = state.schedules.filter(function (item) { return String(item.id) !== String(id); });
    renderSchedules();
    var head = document.getElementById('headSchedules');
    if (head) head.textContent = pad3(state.schedules.length);
    toast('已删除');
  } catch (err) {
    toast(err.message || '删除失败', 'error');
  }
}

/* ---------------- 设置页 ---------------- */

function pageSettings() {
  var ctx = beginPage();
  state.cards = [];
  var page = dom.page;
  page.innerHTML = pageHeadHTML({
    eyebrow: 'SETTINGS / 设置',
    title: '设置',
    sub: '运行参数、使用统计与维护。图片不落盘，因此没有缓存需要清理。',
    aside: '<p class="head-stat"><span class="head-stat__num" id="headVersion">v' + esc(state.version) + '</span><span class="head-stat__label">VERSION</span></p>'
  }) + '<div class="settings">' + [
    '<section class="section">',
      '<div class="section__head"><span class="section__no">01</span><h2 class="section__title">运行参数</h2></div>',
      '<div class="section__body">',
        '<div class="settings-grid">',
          '<div class="field"><label class="field__label" for="cfgProxy">代理 / PROXY</label><input class="input" id="cfgProxy" type="text" placeholder="http://127.0.0.1:7897（留空为直连）"></div>',
          '<div class="field"><label class="field__label" for="cfgTimeout">超时 / TIMEOUT（秒）</label><input class="input" id="cfgTimeout" type="number" min="1" step="1"></div>',
          '<div class="field"><label class="field__label" for="cfgCacheTtl">缓存 TTL / CACHE TTL（秒）</label><input class="input" id="cfgCacheTtl" type="number" min="0" max="86400" step="60"></div>',
          '<div class="field"><label class="field__label" for="cfgConcurrency">并发 / CONCURRENCY</label><input class="input" id="cfgConcurrency" type="number" min="1" max="16" step="1"></div>',
        '</div>',
        '<div class="field field--image-mode">',
          '<span class="field__label">图片来源 / IMAGE MODE</span>',
          '<div class="radio-row">',
            '<label class="radio"><input type="radio" name="imageMode" value="direct"><span class="radio__mark"></span><span class="radio__text"><span class="radio__title">Direct · 直连源站</span><span class="radio__desc">浏览器直连 CDN，速度最快，后端不参与。</span></span></label>',
            '<label class="radio"><input type="radio" name="imageMode" value="proxy"><span class="radio__mark"></span><span class="radio__text"><span class="radio__title">Proxy · 流式代理</span><span class="radio__desc">经后端流式转发，CDN 不可达时兜底。</span></span></label>',
          '</div>',
        '</div>',
        '<div class="settings-actions">',
          '<button class="btn btn--accent" type="button" id="cfgSave">保存设置</button>',
          '<span class="settings-note" id="cfgNote"></span>',
        '</div>',
      '</div>',
    '</section>',
    '<section class="section">',
      '<div class="section__head"><span class="section__no">02</span><h2 class="section__title">统计</h2></div>',
      '<div class="section__body">',
        '<div class="stats">',
          '<div class="stat"><span class="stat__num" data-stat="favorites">—</span><span class="stat__label">收藏 / FAVORITES</span></div>',
          '<div class="stat"><span class="stat__num" data-stat="downloads">—</span><span class="stat__label">下载 / DOWNLOADS</span></div>',
          '<div class="stat"><span class="stat__num" data-stat="download_bytes">—</span><span class="stat__label">归档体积 / ARCHIVE</span></div>',
          '<div class="stat"><span class="stat__num" data-stat="uptime">—</span><span class="stat__label">运行时长 / UPTIME</span></div>',
        '</div>',
      '</div>',
    '</section>',
    '<section class="section">',
      '<div class="section__head"><span class="section__no">03</span><h2 class="section__title">维护</h2></div>',
      '<div class="section__body">',
        '<p class="settings-note">图片以源站直连方式显示，不写入本地缓存；下载归档体积可在上方查看。若需要更慢但更稳的加载，可在上方切换到 Proxy 模式。</p>',
        '<div class="settings-actions">',
          '<button class="btn btn--ghost" type="button" data-act="defaults">恢复默认参数</button>',
          '<span class="settings-note">仅填入表单，保存后生效。</span>',
        '</div>',
      '</div>',
    '</section>'
  ].join('') + '</div>';
  bindSettings(ctx);
  loadConfig(ctx);
  loadStats();
}

function bindSettings(ctx) {
  var saveBtn = document.getElementById('cfgSave');
  if (saveBtn) saveBtn.addEventListener('click', function () { saveConfig(saveBtn); });
}

function setValue(id, value) {
  var el = document.getElementById(id);
  if (el) el.value = value === null || value === undefined ? '' : String(value);
}

function fillConfigForm() {
  var cfg = state.config || {};
  setValue('cfgProxy', cfg.proxy !== undefined && cfg.proxy !== null ? cfg.proxy : DEFAULT_CONFIG.proxy);
  setValue('cfgTimeout', cfg.timeout !== undefined && cfg.timeout !== null ? cfg.timeout : DEFAULT_CONFIG.timeout);
  setValue('cfgCacheTtl', cfg.cache_ttl !== undefined && cfg.cache_ttl !== null ? cfg.cache_ttl : DEFAULT_CONFIG.cache_ttl);
  setValue('cfgConcurrency', cfg.concurrency !== undefined && cfg.concurrency !== null ? cfg.concurrency : DEFAULT_CONFIG.concurrency);
  qa('[name="imageMode"]').forEach(function (input) {
    input.checked = input.value === state.imageMode;
  });
}

async function loadConfig(ctx) {
  if (!ctx || !isLive(ctx)) return;
  try {
    var cfg = await api('/api/config', { signal: ctx.signal });
    if (!isLive(ctx)) return;
    state.config = cfg || {};
    applyImageMode(state.config);
    fillConfigForm();
  } catch (err) {
    if (isAbort(err) || !isLive(ctx)) return;
    toast(err.message || '配置加载失败', 'error');
  }
}

async function saveConfig(btn) {
  var proxyEl = document.getElementById('cfgProxy');
  if (!proxyEl) return;
  var proxy = (proxyEl.value || '').trim();
  var timeout = Number(document.getElementById('cfgTimeout').value);
  var ttl = Number(document.getElementById('cfgCacheTtl').value);
  var concurrency = Number(document.getElementById('cfgConcurrency').value);
  var modeEl = document.querySelector('[name="imageMode"]:checked');
  var mode = modeEl ? modeEl.value : state.imageMode;
  if (!(timeout > 0)) {
    toast('超时需大于 0', 'error');
    return;
  }
  if (!(ttl >= 0 && ttl <= 86400)) {
    toast('榜单缓存需在 0–86400 秒之间', 'error');
    return;
  }
  if (!(concurrency >= 1 && concurrency <= 16)) {
    toast('并发需在 1–16 之间', 'error');
    return;
  }
  if (btn) btn.disabled = true;
  try {
    var payload = { proxy: proxy, timeout: timeout, cache_ttl: ttl, concurrency: concurrency, image_mode: mode };
    var cfg = await api('/api/config', { method: 'PUT', body: payload });
    state.config = cfg || {};
    state.imageMode = cfg && cfg.image_mode ? cfg.image_mode : mode;
    savePrefs();
    fillConfigForm();
    toast('已保存');
    loadStats();
    if (state.route === 'gallery' && state.cards.length) {
      renderFeedFirst();
      if (state.count === null) setupFeedObserver(state.ctx);
      if (state.lb.open) renderLightbox();
    }
  } catch (err) {
    toast(err.message || '保存失败', 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function restoreDefaults() {
  state.config = null;
  state.imageMode = DEFAULT_CONFIG.image_mode;
  fillConfigForm();
  savePrefs();
  toast('已填入默认值');
}

/* ---------------- 灯箱 ---------------- */

function openLightbox(index) {
  if (!state.cards.length) return;
  var i = Number(index);
  if (!(i >= 0 && i < state.cards.length)) i = 0;
  state.lb.items = state.cards.slice();
  state.lb.index = i;
  state.lb.open = true;
  state.lb.lastFocus = document.activeElement;
  if (dom.lightbox) {
    dom.lightbox.classList.add('is-open');
    dom.lightbox.setAttribute('aria-hidden', 'false');
  }
  lockScroll();
  renderLightbox();
  if (dom.lbClose) dom.lbClose.focus();
}

function closeLightbox(restoreFocus) {
  if (!state.lb.open) return;
  state.lb.open = false;
  if (dom.lightbox) {
    dom.lightbox.classList.remove('is-open');
    dom.lightbox.setAttribute('aria-hidden', 'true');
  }
  unlockScroll();
  if (dom.lbImg) dom.lbImg.removeAttribute('src');
  if (restoreFocus !== false && state.lb.lastFocus && state.lb.lastFocus.focus) {
    try {
      state.lb.lastFocus.focus({ preventScroll: true });
    } catch (err) {
      state.lb.lastFocus.focus();
    }
  }
  state.lb.lastFocus = null;
}

function renderLightbox() {
  var items = state.lb.items;
  var item = items[state.lb.index];
  if (!item) return;
  if (dom.lbCounter) dom.lbCounter.textContent = pad3(state.lb.index + 1) + ' / ' + pad3(items.length);
  if (dom.lbCrumb) dom.lbCrumb.textContent = (item.game || '原神') + ' · ' + (item.kind || '热门');
  if (dom.lbTitle) dom.lbTitle.textContent = item.title || '无题';
  if (dom.lbMeta) {
    var bits = [];
    if (item.author) bits.push(item.author);
    if (item.created_at) bits.push(fmtDateTime(item.created_at));
    if (item.k) bits.push('第 ' + item.k + ' / ' + item.n + ' 张');
    dom.lbMeta.textContent = bits.join(' · ');
  }
  var src = imageSrc(item.url);
  if (dom.lbOpen) dom.lbOpen.href = src;
  if (dom.lbPost) {
    if (item.post_url) {
      dom.lbPost.href = item.post_url;
      dom.lbPost.hidden = false;
      dom.lbPost.setAttribute('aria-hidden', 'false');
    } else {
      dom.lbPost.removeAttribute('href');
      dom.lbPost.hidden = true;
      dom.lbPost.setAttribute('aria-hidden', 'true');
    }
  }
  if (dom.lbBroken) dom.lbBroken.hidden = true;
  if (dom.lbLoading) dom.lbLoading.hidden = false;
  if (dom.lbImg) {
    dom.lbImg.classList.remove('is-broken');
    dom.lbImg.alt = item.title || '';
    dom.lbImg.src = src;
    if (dom.lbImg.complete && dom.lbImg.naturalWidth > 0 && dom.lbLoading) dom.lbLoading.hidden = true;
  }
  syncFavButtons();
}

function stepLightbox(delta) {
  if (!state.lb.open || !state.lb.items.length) return;
  var len = state.lb.items.length;
  state.lb.index = (state.lb.index + delta + len) % len;
  renderLightbox();
}

/* ---------------- 确认对话框 ---------------- */

function confirmDialog(opts) {
  return new Promise(function (resolve) {
    if (!dom.modal) {
      resolve(false);
      return;
    }
    modalState = { resolve: resolve };
    if (dom.modalTitle) dom.modalTitle.textContent = opts.title || '确认操作';
    if (dom.modalMsg) dom.modalMsg.textContent = opts.message || '';
    if (dom.modalOk) dom.modalOk.textContent = opts.okText || '确定';
    dom.modal.classList.add('is-open');
    dom.modal.setAttribute('aria-hidden', 'false');
    lockScroll();
    if (dom.modalCancel) dom.modalCancel.focus();
  });
}

function closeModal(result) {
  if (!modalState) return;
  var resolve = modalState.resolve;
  modalState = null;
  if (dom.modal) {
    dom.modal.classList.remove('is-open');
    dom.modal.setAttribute('aria-hidden', 'true');
  }
  unlockScroll();
  resolve(!!result);
}

/* ---------------- 事件委托 ---------------- */

function handleAction(el) {
  var act = el.getAttribute('data-act');
  if (act === 'retry-feed') {
    loadFeed(state.ctx, { refresh: true });
    return;
  }
  if (act === 'more') {
    if (state.feedError) loadNextPage(state.ctx, { force: true });
    else loadNextPage(state.ctx);
    return;
  }
  if (act === 'defaults') {
    restoreDefaults();
    return;
  }
  if (act === 'del-file') {
    deleteDownload(el.getAttribute('data-id'));
    return;
  }
  if (act === 'del-sch') {
    deleteSchedule(el.getAttribute('data-id'));
    return;
  }
  if (act === 'open-lb' || act === 'open-post') {
    var openIndex = Number(el.getAttribute('data-index'));
    if (!isNaN(openIndex)) openLightbox(openIndex);
    return;
  }
  if (act === 'fav') {
    var item = state.cards[Number(el.getAttribute('data-index'))];
    if (!item) return;
    toggleFavorite(item).catch(function (err) { toast(err.message || '操作失败', 'error'); });
    return;
  }
  if (act === 'unfav') {
    var id = el.getAttribute('data-id');
    api('/api/favorites/' + encodeURIComponent(id), { method: 'DELETE' }).then(function () {
      removeFavLocally(id);
      toast('已从收藏移除');
    }).catch(function (err) {
      toast(err.message || '移除失败', 'error');
    });
    return;
  }
  if (act === 'dl') {
    var target = state.cards[Number(el.getAttribute('data-index'))];
    if (!target) return;
    downloadItem(target, el);
  }
}

function onImageError(ev) {
  var img = ev.target;
  if (!img || img.tagName !== 'IMG') return;
  if (img.id === 'lbImg') return;
  if (img.getAttribute('data-fallback') === '1') return;
  img.setAttribute('data-fallback', '1');
  var media = img.closest('.photo-card__media');
  if (media) {
    var fallback = document.createElement('div');
    fallback.className = 'photo-card__fallback';
    fallback.innerHTML = '<div><svg class="ic"><use href="#i-image"></use></svg><p>图片加载失败</p></div>';
    media.insertBefore(fallback, media.firstChild);
    if (img.parentNode) img.parentNode.removeChild(img);
    return;
  }
  var archive = img.closest('.archive-card__media');
  if (archive) {
    img.hidden = true;
    archive.classList.add('is-broken');
  }
}

function bindGlobal() {
  window.addEventListener('hashchange', function () { onRoute(false); });

  if (dom.menuBtn) dom.menuBtn.addEventListener('click', openDrawer);
  if (dom.drawerClose) dom.drawerClose.addEventListener('click', closeDrawer);
  qa('.dnav', dom.drawer).forEach(function (link) {
    link.addEventListener('click', function () { closeDrawer(); });
  });

  document.addEventListener('error', onImageError, true);
  document.addEventListener('load', function (ev) {
    var img = ev.target;
    if (!img || img.tagName !== 'IMG') return;
    var media = img.closest('.photo-card__media');
    if (!media) return;
    media.classList.add('is-loaded');
  }, true);

  dom.page.addEventListener('click', function (ev) {
    var actEl = ev.target.closest('[data-act]');
    if (actEl) {
      var act = actEl.getAttribute('data-act');
      // 纯链接动作交给浏览器默认行为（新标签打开），不能 preventDefault
      if (act === 'open' || act === 'post') return;
      ev.preventDefault();
      ev.stopPropagation();
      handleAction(actEl);
      return;
    }
    var card = ev.target.closest('.photo-card');
    if (card) {
      var index = Number(card.getAttribute('data-index'));
      if (!isNaN(index)) openLightbox(index);
    }
  });

  dom.page.addEventListener('change', function (ev) {
    var toggle = ev.target;
    if (toggle && toggle.getAttribute && toggle.getAttribute('data-sch-toggle')) {
      toggleSchedule(toggle.getAttribute('data-sch-toggle'), toggle.checked);
    }
  });

  if (dom.lbClose) dom.lbClose.addEventListener('click', function () { closeLightbox(true); });
  if (dom.lbPrev) dom.lbPrev.addEventListener('click', function () { stepLightbox(-1); });
  if (dom.lbNext) dom.lbNext.addEventListener('click', function () { stepLightbox(1); });
  if (dom.lightbox) {
    dom.lightbox.addEventListener('click', function (ev) {
      if (ev.target.closest('.lb__img, .lb__nav, .lb__bar, .lb__icon-btn')) return;
      closeLightbox(true);
    });
  }
  if (dom.lbFav) {
    dom.lbFav.addEventListener('click', function () {
      var item = state.lb.items[state.lb.index];
      if (!item) return;
      toggleFavorite(item).catch(function (err) { toast(err.message || '操作失败', 'error'); });
    });
  }
  if (dom.lbDl) {
    dom.lbDl.addEventListener('click', function () {
      var item = state.lb.items[state.lb.index];
      if (!item) return;
      downloadItem(item, dom.lbDl);
    });
  }
  if (dom.lbImg) {
    dom.lbImg.addEventListener('load', function () {
      if (dom.lbLoading) dom.lbLoading.hidden = true;
      if (dom.lbBroken) dom.lbBroken.hidden = true;
      dom.lbImg.classList.remove('is-broken');
    });
    dom.lbImg.addEventListener('error', function () {
      if (dom.lbLoading) dom.lbLoading.hidden = true;
      if (dom.lbBroken) dom.lbBroken.hidden = false;
      dom.lbImg.classList.add('is-broken');
    });
  }

  if (dom.modalOk) dom.modalOk.addEventListener('click', function () { closeModal(true); });
  if (dom.modalCancel) dom.modalCancel.addEventListener('click', function () { closeModal(false); });
  if (dom.modal) {
    dom.modal.addEventListener('click', function (ev) {
      if (ev.target === dom.modal) closeModal(false);
    });
  }

  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape') {
      if (modalState) {
        closeModal(false);
        return;
      }
      if (state.lb.open) {
        closeLightbox(true);
        return;
      }
      if (dom.drawer && dom.drawer.classList.contains('is-open')) {
        closeDrawer();
        return;
      }
    }
    if (state.lb.open) {
      if (ev.key === 'ArrowLeft') {
        ev.preventDefault();
        stepLightbox(-1);
      } else if (ev.key === 'ArrowRight') {
        ev.preventDefault();
        stepLightbox(1);
      } else if (ev.key === 'o' || ev.key === 'O') {
        var cur = state.lb.items[state.lb.index];
        if (cur && cur.post_url) {
          ev.preventDefault();
          window.open(cur.post_url, '_blank', 'noopener');
        }
      }
    }
  });
}

/* ---------------- 初始化 ---------------- */

function ensurePostSymbol() {
  if (document.getElementById('i-post')) return;
  var sprite = document.querySelector('svg.sprite');
  if (!sprite) return;
  var NS = 'http://www.w3.org/2000/svg';
  var sym = document.createElementNS(NS, 'symbol');
  sym.setAttribute('id', 'i-post');
  sym.setAttribute('viewBox', '0 0 24 24');
  sym.innerHTML = '<path d="M5 5h14v11H12l-4 3v-3H5Z"/><path d="M8.5 9h7M8.5 12.5h4.5"/>';
  sprite.appendChild(sym);
}

function cacheDom() {
  dom.scrollArea = document.getElementById('scrollArea');
  dom.page = document.getElementById('page');
  dom.lightbox = document.getElementById('lightbox');
  dom.lbImg = document.getElementById('lbImg');
  dom.lbLoading = document.getElementById('lbLoading');
  dom.lbBroken = document.getElementById('lbBroken');
  dom.lbCounter = document.getElementById('lbCounter');
  dom.lbCrumb = document.getElementById('lbCrumb');
  dom.lbTitle = document.getElementById('lbTitle');
  dom.lbMeta = document.getElementById('lbMeta');
  dom.lbFav = document.getElementById('lbFav');
  dom.lbDl = document.getElementById('lbDl');
  dom.lbOpen = document.getElementById('lbOpen');
  dom.lbPost = document.getElementById('lbPost');
  ensurePostSymbol();
  dom.lbClose = document.getElementById('lbClose');
  dom.lbPrev = document.getElementById('lbPrev');
  dom.lbNext = document.getElementById('lbNext');
  dom.drawer = document.getElementById('drawer');
  dom.drawerClose = document.getElementById('drawerClose');
  dom.menuBtn = document.getElementById('menuBtn');
  dom.mobilePage = document.getElementById('mobilePage');
  dom.modal = document.getElementById('modal');
  dom.modalOk = document.getElementById('modalOk');
  dom.modalCancel = document.getElementById('modalCancel');
  dom.modalTitle = document.getElementById('modalTitle');
  dom.modalMsg = document.getElementById('modalMsg');
  dom.toasts = document.getElementById('toasts');
  dom.healthDot = document.getElementById('healthDot');
  dom.healthText = document.getElementById('healthText');
  dom.drawerDot = document.getElementById('drawerDot');
  dom.drawerStatus = document.getElementById('drawerStatus');
  dom.drawerVer = document.getElementById('drawerVer');
  dom.footVer = document.getElementById('footVer');
}

async function init() {
  cacheDom();
  loadPrefs();
  bindGlobal();
  await loadMeta();
  loadHealth();
  loadFavoritesIndex();
  loadStats();
  if (!location.hash) {
    try {
      history.replaceState(null, '', '#/gallery');
    } catch (err) {
      location.hash = '#/gallery';
    }
  }
  onRoute(true);
  window.setInterval(loadHealth, 60000);
  window.setInterval(function () {
    if (state.route !== 'settings') loadStats();
  }, 60000);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
