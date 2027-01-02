#!/usr/bin/env node
/**
 * 本地 Mock API（仅用于前端联调 / UI 验收，不是产品代码）
 *
 * 按 docs/API-CONTRACT.md v1 的旧形状 + B 档「兼容加字段」的可选字段返回。
 * 画廊数据是真实米游社公开数据快照（图片直链指向真实 CDN，因此浏览器可真实解码）。
 * 森空岛 / 库街区条目复用同一批图片直链：只为验证前端的「多源 + 下载分流」逻辑，
 * 真实三源数据由 backend/ 负责。
 * Bilibili 用 tests/fixtures/bilibili.json（真实 hdslb.com 直链，覆盖 @640w.webp
 * 网格缩略图与灯箱原图两条路径）；其余源复用 feed 系 fixture。
 *
 * 两种响应形态（用于验证「字段齐全」与「字段缺失降级」两条路径）：
 *   · 默认（新字段）：数据来自 tests/fixtures/feed-v2.json。feed / posts 带
 *     author_info{uid,nickname,avatar,introduce,certification,level}、
 *     copyright{is_original,republish_authorization}、is_ai、stats.bookmarks、
 *     forum{id,name}；/api/meta 带 channels（根级 + games[].channels）。
 *   · --legacy（旧形状）：数据来自 tests/fixtures/feed.json，只返回契约 v1 的旧字段，
 *     用来验证前端在字段缺失（灰度期旧缓存）时不报错、走 unknown 分支。
 *   单次请求还能用 ?legacy=1（强制旧形状）/ ?legacy=0（强制新字段）临时覆盖默认形态。
 *
 * 分页语义（§ 每页都是新的 post_id）：每页按「整帖」切页 —— 同一帖不会被拆到两页，
 *   所以相邻两页的 post_id 集合不相交（前端把同帖图片合成一张卡片，旧实现把新图片
 *   挂回同一批 post_id，会让已渲染的卡片长高 400–1500px，放大「加载更多」CLS）。
 *   fixture 只有 50+ 张图，需要更多页时由 mock 克隆出新帖：post_id 形如 `<原 id>-r<周期>`、
 *   post_url 追加 `?mock_run=<周期>`、图片换成唯一的 /api/image?url=…&mock_idx=… 地址；
 *   /api/posts/<合成 id> 也能取到详情（同样克隆 post_url / 图片地址）。
 *   显式 `count=N` 仍是「单页精确返回 N 张」（与真实后端 flatten_images(limit) 的截断一致），
 *   因此 count 模式下不保证整帖 —— 但那种情形 has_more=false，不存在跨页重复。
 *
 * 图片模式（与数据形状正交，默认 cdn）：
 *   · 默认 cdn：feed 里的图片直链指向真实 CDN（米游社 / 库街区 / B 站），浏览器真实解码，
 *     但**受公网网络与代理影响**（首屏字节、LCP 都会带上网络抖动）。
 *   · --image-mode local（或 --local-images / MOCK_IMAGE_MODE=local，单次请求 ?local=1
 *     或 ?image_mode=local）：把 feed / posts / 头像里的图片地址换成本机托管的
 *     /mock-images/<file>@640w.webp（文件来自 tests/fixtures/local-images/，640w webp
 *     22~43 KB，尺寸与字节完全可控）。这样 B5（LCP）与 B7（首屏图片字节）测的是
 *     **应用自身**的渲染路径，而不是公网 CDN + 代理；ui_check 的默认行为不受影响。
 *     /mock-images/ 走本机回环 http，checkImageUrl 对这条路放行（仅 mock 自托管路径）。
 *
 * feed-v2.json 覆盖的样本（至少各 1 条）：is_ai=true 的 AI 样本、
 * republish_authorization=1 的禁止转载样本、以及新字段整体缺失的缺字段样本；
 * 头像统一走米游社公开头像直链（bbs-static.miyoushe.com，实测 200 且 14~79 KB）。
 *
 * 用法：
 *   node tests/mock-api.mjs --port 8974              # 默认：带新字段
 *   node tests/mock-api.mjs --port 8974 --legacy     # 旧形状（只返回旧字段）
 *   MOCK_LEGACY=1 node tests/mock-api.mjs --port 8974  # 同上，用环境变量
 *   node tests/mock-api.mjs --port 8974 --image-mode local   # 图片改由本机 /mock-images/ 托管
 *   curl 'http://127.0.0.1:8974/api/feed?provider=miyoushe&game=原神&legacy=1'
 *   curl 'http://127.0.0.1:8974/api/feed?provider=miyoushe&game=原神&local=1'
 *   API_TARGET=http://127.0.0.1:8974 pnpm preview --port 4173
 */

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE = path.join(HERE, 'fixtures', 'feed.json')
const FIXTURE_V2 = path.join(HERE, 'fixtures', 'feed-v2.json')
const BILIBILI_FIXTURE = path.join(HERE, 'fixtures', 'bilibili.json')
/** 本地图片模式用的测试图目录（640w webp，见 tests/fixtures/local-images/） */
const LOCAL_IMAGE_DIR = path.join(HERE, 'fixtures', 'local-images')
/** 本地图片的 URL 前缀（mock 自己托管；前端 withThumb 对未知主机原样返回，不会再加工） */
const MOCK_IMAGE_PREFIX = '/mock-images/'

/** 宽松参数解析：`--port 8974` 取值；裸开关 `--legacy` 记为 true；也支持 `--legacy=0` 这种写法 */
const args = new Map()
for (let i = 2; i < process.argv.length; i += 1) {
  const raw = process.argv[i]
  if (!raw.startsWith('--')) continue
  const eq = raw.indexOf('=')
  if (eq > 0) {
    args.set(raw.slice(2, eq), raw.slice(eq + 1))
    continue
  }
  const key = raw.slice(2)
  const next = process.argv[i + 1]
  if (next === undefined || next.startsWith('--')) {
    args.set(key, true)
    continue
  }
  args.set(key, next)
  i += 1
}

/** 开关取值：裸开关（true）与 1/true/yes/on 为真；0/false/no/off 或空串为假 */
function parseFlag(value) {
  if (value === true) return true
  if (value === undefined || value === null) return false
  const text = String(value).trim().toLowerCase()
  if (text === '' || text === '0' || text === 'false' || text === 'no' || text === 'off') return false
  return true
}

const PORT = Number(args.get('port') || process.env.MOCK_PORT || 8974)
const PAGE_SIZE = Number(args.get('page-size') || 30)
/** 默认响应形态：`--legacy` 或环境变量 MOCK_LEGACY=1 时只返回旧字段 */
const LEGACY_DEFAULT = args.has('legacy') ? parseFlag(args.get('legacy')) : parseFlag(process.env.MOCK_LEGACY)

/** 单次请求是否走旧形状：?legacy=1 强制旧、?legacy=0 强制新，缺省跟启动参数 */
function isLegacyRequest(searchParams) {
  if (searchParams.has('legacy')) return parseFlag(searchParams.get('legacy') === '' ? '1' : searchParams.get('legacy'))
  return LEGACY_DEFAULT
}

/** 图片模式取值归一：local（本机托管）/ cdn（真实 CDN 直链）；无法识别返回 null */
function normalizeImageMode(value) {
  const text = String(value === true ? 'local' : value === undefined || value === null ? '' : value)
    .trim()
    .toLowerCase()
  if (!text) return null
  if (['local', 'mock', 'offline', 'fixture', 'fixtures'].includes(text)) return 'local'
  if (['cdn', 'remote', 'real', 'prod'].includes(text)) return 'cdn'
  return null
}

/** 启动时的默认图片模式：--image-mode local | --local-images | MOCK_IMAGE_MODE=local，缺省 cdn */
const IMAGE_MODE_DEFAULT =
  normalizeImageMode(args.get('image-mode')) ||
  normalizeImageMode(process.env.MOCK_IMAGE_MODE) ||
  (parseFlag(args.get('local-images')) ? 'local' : 'cdn')

/** 单次请求的图片模式：?image_mode=local|cdn 或 ?local=1|0 覆盖启动参数 */
function imageModeFor(searchParams) {
  if (searchParams.has('image_mode')) {
    const mode = normalizeImageMode(searchParams.get('image_mode'))
    if (mode) return mode
  }
  if (searchParams.has('local')) {
    const raw = searchParams.get('local')
    return parseFlag(raw === '' ? '1' : raw) ? 'local' : 'cdn'
  }
  return IMAGE_MODE_DEFAULT
}

/** tests/fixtures/local-images 下可用的本地图片（cos-* 是 640w 缩略图，avatar* 是头像） */
function listLocalImages() {
  let names = []
  try {
    names = fs
      .readdirSync(LOCAL_IMAGE_DIR)
      .filter((name) => /\.(webp|jpe?g|png)$/i.test(name))
      .sort()
  } catch {
    names = []
  }
  return {
    all: names,
    photos: names.filter((name) => name.startsWith('cos-')),
    avatar: names.find((name) => name.startsWith('avatar')) || null
  }
}
const LOCAL_IMAGES = listLocalImages()

/** 读 WebP 头里的宽高（VP8 / VP8L / VP8X）：本地图替换后要按真实文件回填 width/height */
function readWebpSize(buffer) {
  try {
    if (buffer.length < 30) return null
    if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WEBP') return null
    const chunk = buffer.toString('ascii', 12, 16)
    if (chunk === 'VP8 ') {
      return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff }
    }
    if (chunk === 'VP8L') {
      const bits = buffer.readUInt32LE(21)
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
    }
    if (chunk === 'VP8X') {
      const width = 1 + (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16))
      const height = 1 + (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16))
      return { width, height }
    }
  } catch {
    /* 解析失败按没有尺寸处理 */
  }
  return null
}

/** 本地图（cos-*）的实测尺寸，按 LOCAL_IMAGES.photos 同序；解析不到时该槽位为 null */
const LOCAL_IMAGE_DIMS = LOCAL_IMAGES.photos.map((name) => {
  try {
    return readWebpSize(fs.readFileSync(path.join(LOCAL_IMAGE_DIR, name)))
  } catch {
    return null
  }
})
/** 本地图片模式是否可用：没有 cos-* 图就退回 cdn（并在启动日志里说明） */
const LOCAL_IMAGES_READY = LOCAL_IMAGES.photos.length > 0

const fixture = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'))
const fixtureV2 = JSON.parse(fs.readFileSync(FIXTURE_V2, 'utf8'))
const bilibiliFixture = JSON.parse(fs.readFileSync(BILIBILI_FIXTURE, 'utf8'))

/** Bilibili：与 X / 微博一致的 10 个分区，每个分区 热门 / 最新 / 搜索 三个来源 */
const BILIBILI_GAMES = [
  ['原神', '原神', ['OP', '原']],
  ['绝区零', '绝区零', ['ZZZ']],
  ['星穹铁道', '星穹铁道', ['SR']],
  ['鸣潮', '鸣潮', ['MC']],
  ['终末地', '终末地', ['EF']],
  ['白银之城', '白银之城', ['BSZC']],
  ['异环', '异环', ['YH']],
  ['蔚蓝档案', '蔚蓝档案', ['BA']],
  ['明日方舟', '明日方舟', ['AK']],
  ['cosplay', 'Cosplay 综合', []]
].map(([id, name, aliases]) => ({
  id,
  name,
  aliases,
  sources: [
    { id: 'hot', label: '热门' },
    { id: 'latest', label: '最新' },
    { id: 'search', label: '搜索' }
  ]
}))

const META = {
  app: 'Cos 画廊',
  version: '1.0.0-mock',
  api_version: '1',
  providers: [
    {
      id: 'miyoushe',
      name: '米游社',
      games: [
        {
          id: '原神',
          name: '原神',
          aliases: ['OP', '原'],
          sources: [
            { id: 'hot', label: '热门' },
            { id: 'latest', label: '最新' },
            { id: 'daily', label: '日榜' },
            { id: 'weekly', label: '周榜' },
            { id: 'monthly', label: '月榜' },
            { id: 'search', label: '搜索' }
          ]
        },
        {
          id: '崩坏3',
          name: '崩坏3',
          aliases: ['BH3'],
          sources: [
            { id: 'hot', label: '热门' },
            { id: 'latest', label: '最新' }
          ]
        },
        {
          id: '星穹铁道',
          name: '星穹铁道',
          aliases: ['SR'],
          sources: [
            { id: 'hot', label: '热门' },
            { id: 'latest', label: '最新' }
          ]
        },
        {
          id: '大别野',
          name: '大别野',
          aliases: ['DBY'],
          sources: [
            { id: 'hot', label: '热门' },
            { id: 'latest', label: '最新' }
          ]
        },
        {
          id: '绝区零',
          name: '绝区零',
          aliases: ['ZZZ'],
          sources: [
            { id: 'hot', label: '热门' },
            { id: 'latest', label: '最新' }
          ]
        }
      ]
    },
    {
      id: 'skland',
      name: '森空岛',
      games: [
        {
          id: '明日方舟',
          name: '明日方舟',
          aliases: ['AK'],
          sources: [
            { id: 'hot', label: '推荐' },
            { id: 'latest', label: '最新' }
          ]
        },
        {
          id: '终末地',
          name: '终末地',
          aliases: ['EF'],
          sources: [
            { id: 'hot', label: '推荐' },
            { id: 'latest', label: '最新' }
          ]
        }
      ]
    },
    {
      id: 'kuro',
      name: '库街区',
      games: [
        {
          id: '鸣潮',
          name: '鸣潮',
          aliases: ['MC'],
          sources: [
            { id: 'hot', label: '推荐' },
            { id: 'latest', label: '最新' }
          ]
        }
      ]
    },
    {
      id: 'bilibili',
      name: 'Bilibili',
      games: BILIBILI_GAMES
    }
  ],
  limits: { max_count: 500, default_count: null }
}

/**
 * 分区枚举（G-01，B 档兼容加字段）。只有米游社透出分区：id 取自
 * backend/cosgallery/providers/miyoushe.py 的 _GAME_ARGS forum_id，原神 49 号分区在上游
 * （_probe/miyoushe.json）里的名称是 COS；其余数据源没有分区概念，games[].channels 给空数组，
 * 前端按「未提供」降级（不渲染分区行）。
 */
const MIYOUSHE_GAME_CHANNELS = {
  原神: [{ id: 49, label: 'COS' }],
  崩坏3: [{ id: 4, label: 'COS' }],
  星穹铁道: [{ id: 62, label: 'COS' }],
  大别野: [{ id: 47, label: 'COS' }],
  绝区零: [{ id: 65, label: 'COS' }]
}
/** 根级 channels：跨源并集，当前只有米游社的 COS 分区（原神 49） */
const ROOT_CHANNELS = [{ id: 49, label: 'COS' }]

/** 默认（新字段）形态的 /api/meta：根级与每个游戏的 games[].channels 都带上分区枚举 */
function buildMetaV2() {
  return {
    ...META,
    channels: ROOT_CHANNELS.map((item) => ({ ...item })),
    providers: META.providers.map((provider) => ({
      ...provider,
      games: provider.games.map((game) => ({
        ...game,
        channels: (provider.id === 'miyoushe' ? MIYOUSHE_GAME_CHANNELS[game.id] ?? [] : []).map((item) => ({ ...item }))
      }))
    }))
  }
}
const META_V2 = buildMetaV2()

const IMAGE_HOSTS = [
  'upload-bbs.miyoushe.com',
  'upload-bbs.mihoyo.com',
  'bbs.hycdn.cn',
  'assets.skland.com',
  'prod-alicdn-community.kurobbs.com',
  'i0.hdslb.com',
  'i1.hdslb.com',
  'i2.hdslb.com',
  'i3.hdslb.com'
]

function allowedHost(hostname) {
  if (IMAGE_HOSTS.includes(hostname)) return true
  return (
    hostname.endsWith('.miyoushe.com') ||
    hostname.endsWith('.mihoyo.com') ||
    hostname.endsWith('.hycdn.cn') ||
    hostname.endsWith('.kurobbs.com') ||
    hostname.endsWith('.hdslb.com')
  )
}

function checkImageUrl(raw) {
  if (!raw || raw.length > 2048) return '图片地址非法'
  let url
  try {
    url = new URL(raw)
  } catch {
    return '图片地址非法'
  }
  if (url.username || url.password) return '图片地址不允许带用户信息'
  // 本地图片模式：mock 自托管的 /mock-images/ 走本机回环 http（仅本地 mock，不是生产契约）
  if (
    url.protocol === 'http:' &&
    (url.hostname === '127.0.0.1' || url.hostname === 'localhost') &&
    url.pathname.startsWith(MOCK_IMAGE_PREFIX)
  ) {
    return null
  }
  if (url.protocol !== 'https:') return '只允许 https 图片'
  if (url.port && url.port !== '443') return '图片地址端口必须是 443'
  if (!allowedHost(url.hostname)) return '图片域名不在白名单'
  return null
}

function requestId() {
  return Math.random().toString(36).slice(2, 10)
}

function send(res, status, body, extraHeaders = {}) {
  const payload = body === undefined ? '' : JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Request-ID': requestId(),
    'X-API-Version': '1',
    'X-Cache': 'MISS',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Expose-Headers': 'X-Request-ID, X-API-Version, X-Cache',
    'Cache-Control': 'no-store',
    ...extraHeaders
  })
  res.end(payload)
}

function fail(res, status, detail, code) {
  send(res, status, { detail, code, request_id: requestId() })
}

function findGame(providerId, gameId) {
  const provider = META.providers.find((item) => item.id === providerId)
  if (!provider) return null
  return provider.games.find((game) => game.id === gameId || game.aliases.includes(gameId)) ?? provider.games[0]
}

/** Bilibili 的新字段补齐表（真实 B 站源没有分区字段，故不补 forum；版权按可规范转载 mock） */
const BILIBILI_AUTHOR_EXTRAS = {
  'bili-mock-a': { uid: '20811001', avatar: 'https://i0.hdslb.com/bfs/static/jinkela/long/images/512.png', introduce: 'Bilibili mock 作者 A', certification: null, level: 12, likes: 128, bookmarks: 24, comments: 6, views: 3200 },
  'bili-mock-b': { uid: '20811002', avatar: 'https://i1.hdslb.com/bfs/static/jinkela/long/images/512.png', introduce: 'Bilibili mock 作者 B', certification: 'UP 主', level: 15, likes: 264, bookmarks: 41, comments: 12, views: 5100 },
  'bili-mock-c': { uid: '20811003', avatar: 'https://i2.hdslb.com/bfs/static/jinkela/long/images/512.png', introduce: 'Bilibili mock 作者 C', certification: null, level: 9, likes: 96, bookmarks: 17, comments: 4, views: 2080 }
}

/**
 * 在内存里给 bilibili.json 补上新字段（fixture 文件本身保持旧形状不动，
 * 这样「旧形状」回归能力与 hdslb 缩略图/原图两条路径都还在）
 */
function withNewFieldsForBilibili(source) {
  const extraFor = (author) => BILIBILI_AUTHOR_EXTRAS[author] ?? BILIBILI_AUTHOR_EXTRAS['bili-mock-a']
  const authorInfoFor = (author) => {
    const extra = extraFor(author)
    return {
      uid: extra.uid,
      nickname: author,
      avatar: extra.avatar,
      introduce: extra.introduce,
      certification: extra.certification,
      level: extra.level
    }
  }
  const copyright = () => ({ is_original: 1, republish_authorization: 2 })
  const posts = source.posts.map((post) => {
    const extra = extraFor(post.author)
    return {
      ...post,
      author_info: authorInfoFor(post.author),
      copyright: copyright(),
      is_ai: false,
      stats: { likes: extra.likes, bookmarks: extra.bookmarks, comments: extra.comments, views: extra.views }
    }
  })
  const authorById = new Map(source.posts.map((post) => [post.post_id, post.author]))
  const images = source.images.map((image) => ({
    ...image,
    author_info: authorInfoFor(authorById.get(image.post_id) ?? image.author),
    copyright: copyright(),
    is_ai: false
  }))
  return { ...source, posts, images }
}
const bilibiliFixtureV2 = withNewFieldsForBilibili(bilibiliFixture)

/**
 * 各 provider 的 fixture：Bilibili 用真实的 hdslb 直链，其余复用米游社快照；
 * 旧形状（legacy）用 feed.json / bilibili.json，新字段形态用 feed-v2.json / 内存补齐的 bilibili
 */
function fixtureFor(providerId, legacy) {
  if (providerId === 'bilibili') return legacy ? bilibiliFixture : bilibiliFixtureV2
  return legacy ? fixture : fixtureV2
}

/** 只挑出记录上确实存在的可选新字段：缺失就整个键不出现，模拟灰度期旧缓存 */
function pickOptional(record, keys) {
  const out = {}
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(record, key)) out[key] = record[key]
  }
  return out
}

/** 把 fixture 重贴到请求的 provider / game / source 上 */
function buildFeed(providerId, game, sourceId, legacy, ctx) {
  const providerName = META.providers.find((item) => item.id === providerId)?.name ?? providerId
  const sourceFixture = fixtureFor(providerId, legacy)
  const posts = sourceFixture.posts.map((post) => ({
    ...post,
    provider: providerId,
    images: post.images.map((image) => ({ ...image }))
  }))
  const images = sourceFixture.images.map((image) => ({
    ...image,
    provider: providerId,
    title: providerName === '米游社' ? image.title : `[mock·${providerName}] ${image.title}`
  }))
  const feed = { posts, images, game: game.id, source: sourceId, provider: providerId }
  // 本地图片模式：图片直链换成本机 /mock-images/ 托管（不改 fixture 文件本身）
  return ctx ? applyLocalImages(feed, ctx) : feed
}

/**
 * 把 feed 按帖聚合成组（组顺序 = 图片首次出现顺序，组内图片保持 feed 顺序）。
 * 分页按组切页，避免同一帖跨页；缺 post_id 的图片按同一个空组兜底。
 */
function groupPostImages(feed) {
  const postById = new Map(feed.posts.map((post) => [String(post.post_id ?? ''), post]))
  const groups = []
  const byId = new Map()
  for (const image of feed.images) {
    const id = String(image.post_id ?? '')
    let group = byId.get(id)
    if (!group) {
      group = { id, post: postById.get(id) ?? null, images: [] }
      byId.set(id, group)
      groups.push(group)
    }
    group.images.push(image)
  }
  return groups
}

/** 合成帖的 post_url：保留真实原帖地址，只追加周期参数（不伪造 404 的帖子路径） */
function appendCycle(url, cycle) {
  const text = String(url ?? '')
  if (!text) return ''
  return text + (text.includes('?') ? '&' : '?') + 'mock_run=' + cycle
}

/**
 * 克隆图片 URL：本地图片模式直接复用本机托管图（按池内序号唯一），
 * CDN 模式走 /api/image 302 + mock_idx（与旧实现一致，浏览器仍能真实解码）。
 */
function cloneImageUrl(image, index, ctx) {
  if (ctx) return localPhotoUrl(ctx, index)
  const clean = String(image.url).split('#')[0]
  return `/api/image?url=${encodeURIComponent(clean)}&mock_idx=${index}`
}

/** 克隆一帖（页数超过 fixture 时用）：新 post_id / post_url，作者 / 分区 / 版权等元信息照抄，图片 URL 唯一化 */
function cloneGroup(group, cycle, ctx, startIndex) {
  const source = group.post ?? {}
  const sourceId = String(source.post_id ?? group.id)
  const postId = `${sourceId}-r${cycle}`
  const postUrl = group.post ? appendCycle(source.post_url, cycle) : ''
  const images = group.images.map((image, offset) => ({
    ...image,
    url: cloneImageUrl(image, startIndex + offset, ctx),
    ...(ctx ? localPhotoDims(startIndex + offset) : null),
    post_id: postId,
    post_url: postUrl || image.post_url
  }))
  const post = group.post
    ? {
        ...source,
        post_id: postId,
        post_url: postUrl,
        cover: images[0]?.url ?? source.cover,
        images: images.map((image) => ({ url: image.url, width: image.width ?? null, height: image.height ?? null }))
      }
    : null
  return { id: postId, post, images }
}

/**
 * 扩展池：先把 fixture 的整帖按原顺序铺完，再按周期克隆出新的帖（每帖新 post_id + 新图片 URL），
 * 直到图片总数 >= targetImages。分页时相邻页 post_id 集合天然不相交。
 */
function extendPool(base, targetImages, ctx) {
  const baseGroups = groupPostImages(base).map((group) => ({
    ...group,
    images: group.images.map((image) => ({ ...image, url: String(image.url).split('#')[0] }))
  }))
  if (!baseGroups.length) return []
  const groups = baseGroups.slice()
  let total = groups.reduce((sum, group) => sum + group.images.length, 0)
  let cursorIndex = total
  let cycle = 1
  // 每个周期至少加 baseGroups 张图（组内图片数 >= 1），total 严格递增 → 必然收敛，不需要轮次上限
  // （曾用 64 轮兜底，但 bilibili fixture 只有 7 张图/周期，count=500 时会被截成 455 张）
  while (total < targetImages) {
    for (const group of baseGroups) {
      if (total >= targetImages) break
      const cloned = cloneGroup(group, cycle, ctx, cursorIndex)
      cursorIndex += cloned.images.length
      total += cloned.images.length
      groups.push(cloned)
    }
    cycle += 1
  }
  return groups
}

/**
 * 按整帖切页：一页尽量装满 pageSize 张，但绝不把一帖拆到两页
 * （单帖图片数 > pageSize 的极端情况该页就只有这一帖，保证 post_id 不跨页重复）。
 */
function paginateGroups(groups, pageSize) {
  const pages = []
  let current = []
  let size = 0
  for (const group of groups) {
    const count = group.images.length
    if (current.length && size + count > pageSize) {
      pages.push(current)
      current = []
      size = 0
    }
    current.push(group)
    size += count
  }
  if (current.length) pages.push(current)
  return pages
}

/** 合成帖 id（`<原 id>-r<周期>`）→ { baseId, cycle }；非合成分页 id 返回 null */
function parseClonedPostId(postId) {
  const match = /^(.*)-r(\d+)$/.exec(String(postId ?? ''))
  if (!match || !match[1]) return null
  const cycle = Number(match[2])
  if (!Number.isFinite(cycle) || cycle < 1) return null
  return { baseId: match[1], cycle: Math.floor(cycle) }
}

/**
 * 本地图片模式的上下文：origin 取请求的 Host（走 preview 代理时也能拼出浏览器可访问的地址），
 * urlMap 记录「原图直链 → 本地 URL」，让 posts[].images 与 images[] 拿到同一个 URL（不重复下载）。
 */
function localImageContext(req) {
  if (!LOCAL_IMAGES_READY) return null
  const host = (req && req.headers && req.headers.host) || '127.0.0.1:' + PORT
  return { origin: 'http://' + host, urlMap: new Map(), dimsMap: new Map() }
}

/** 本地 640w 缩略图 URL：cos-* 按序号轮转；?n= 让每张图的 URL 唯一（前端按 URL 去重，避免被合并） */
function localPhotoUrl(ctx, index) {
  const file = LOCAL_IMAGES.photos[index % LOCAL_IMAGES.photos.length]
  return ctx.origin + MOCK_IMAGE_PREFIX + file + '?n=' + index
}

/** 本地图实际尺寸（假装 feed 的 width/height 与托管图一致；解析不到返回空对象） */
function localPhotoDims(index) {
  const dims = LOCAL_IMAGE_DIMS[index % LOCAL_IMAGE_DIMS.length]
  return dims ? { width: dims.width, height: dims.height } : {}
}

/** 本地头像 URL（作者头像也走本机，避免公网头像请求干扰 LCP / 首屏字节记账） */
function localAvatarUrl(ctx) {
  const file = LOCAL_IMAGES.avatar || LOCAL_IMAGES.photos[0]
  return ctx.origin + MOCK_IMAGE_PREFIX + file + '?n=avatar'
}

/** 把 feed 里的图片直链与作者头像换成本地 mock 图片（原地改内存副本） */
function applyLocalImages(feed, ctx) {
  const avatar = localAvatarUrl(ctx)
  feed.images.forEach((image, index) => {
    const original = String(image.url).split('#')[0]
    const local = localPhotoUrl(ctx, index)
    const dims = localPhotoDims(index)
    ctx.urlMap.set(original, local)
    if (dims.width) ctx.dimsMap.set(original, dims)
    image.url = local
    if (dims.width) {
      image.width = dims.width
      image.height = dims.height
    }
    if (image.author_info) image.author_info = { ...image.author_info, avatar }
  })
  for (const post of feed.posts) {
    if (post.author_info) post.author_info = { ...post.author_info, avatar }
    post.images = post.images.map((image) => {
      const original = String(image.url).split('#')[0]
      const mapped = ctx.urlMap.get(original)
      const dims = ctx.dimsMap.get(original)
      return {
        ...image,
        ...(mapped ? { url: mapped } : {}),
        ...(dims ? { width: dims.width, height: dims.height } : {}),
        ...(image.author_info ? { author_info: { ...image.author_info, avatar } } : {})
      }
    })
  }
  return feed
}

async function handleImage(req, res, query) {
  const raw = query.get('url') || ''
  if (query.get('mock_idx') !== null && raw) {
    // mock 扩展页：直接重定向到原始图片地址，绕过图片直链 URL 去重与同名下载覆盖
    res.writeHead(302, { Location: raw, 'Cache-Control': 'public, max-age=86400' })
    return res.end()
  }
  const problem = checkImageUrl(raw)
  if (problem) return fail(res, 400, problem, 'bad_request')
  // 与生产契约一致：默认 302 到源站；stream=1 才由服务端流式透传
  if (query.get('stream') !== '1') {
    res.writeHead(302, {
      Location: raw,
      'Cache-Control': 'public, max-age=86400',
      'Referrer-Policy': 'no-referrer',
      'Access-Control-Allow-Origin': '*'
    })
    return res.end()
  }
  try {
    const upstream = await fetch(raw, { headers: { Accept: 'image/*' } })
    if (!upstream.ok) return fail(res, 502, '上游图片获取失败', 'upstream_error')
    const buffer = Buffer.from(await upstream.arrayBuffer())
    res.writeHead(200, {
      'Content-Type': upstream.headers.get('content-type') || 'image/jpeg',
      'Content-Length': buffer.length,
      'Cache-Control': 'public, max-age=86400',
      'Access-Control-Allow-Origin': '*'
    })
    res.end(buffer)
  } catch {
    fail(res, 502, '上游图片获取失败', 'upstream_error')
  }
}

async function handleDownload(req, res, query) {
  const raw = query.get('url') || ''
  // 同源代理图片 URL（/api/image?url=...）解码出上游原图地址
  if (raw.startsWith('/api/image?')) {
    const inner = new URL(raw, 'http://127.0.0.1').searchParams.get('url')
    if (inner) query = new URLSearchParams({ url: inner })
  }
  const targetUrl = query.get('url') || ''
  const problem = checkImageUrl(targetUrl)
  if (problem) return fail(res, 400, problem, 'bad_request')
  try {
    const upstream = await fetch(targetUrl, { headers: { Accept: 'image/*' } })
    if (!upstream.ok) return fail(res, 502, '上游图片获取失败', 'upstream_error')
    const buffer = Buffer.from(await upstream.arrayBuffer())
    if (buffer.length > 20 * 1024 * 1024) return fail(res, 413, '图片超过 20 MB', 'payload_too_large')
    const rawName = decodeURIComponent(new URL(targetUrl).pathname.split('/').pop() || 'cos-image.jpg')
    const dot = rawName.lastIndexOf('.')
    const ext = dot > 0 ? rawName.slice(dot) : '.jpg'
    const stem = dot > 0 ? rawName.slice(0, dot) : rawName
    const name = `${stem.slice(0, 32)}-${Buffer.from(targetUrl).toString('hex').slice(0, 8)}${ext}`
    res.writeHead(200, {
      'Content-Type': upstream.headers.get('content-type') || 'application/octet-stream',
      'Content-Length': buffer.length,
      'Content-Disposition': `attachment; filename="${name}"`,
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=86400'
    })
    res.end(buffer)
  } catch {
    fail(res, 502, '上游图片获取失败', 'upstream_error')
  }
}

/**
 * 本地图片模式：把 tests/fixtures/local-images 下的图直接发给浏览器。
 * 带 Content-Length 与 Cache-Control（一次首屏只下一次），并回 X-Mock-Image: local 便于排查。
 */
function serveMockImage(res, pathname) {
  let name = ''
  try {
    name = decodeURIComponent(pathname.slice(MOCK_IMAGE_PREFIX.length))
  } catch {
    return fail(res, 400, '图片名非法', 'bad_request')
  }
  if (!name || name.startsWith('.') || name.includes('/') || name.includes('\\')) {
    return fail(res, 404, '图片不存在', 'not_found')
  }
  const file = path.join(LOCAL_IMAGE_DIR, name)
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    return fail(res, 404, '图片不存在', 'not_found')
  }
  const buffer = fs.readFileSync(file)
  const ext = path.extname(name).toLowerCase()
  const type = ext === '.webp' ? 'image/webp' : ext === '.png' ? 'image/png' : 'image/jpeg'
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': buffer.length,
    'Cache-Control': 'public, max-age=86400',
    'Access-Control-Allow-Origin': '*',
    'X-Mock-Image': 'local'
  })
  return res.end(buffer)
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`)
  const { pathname, searchParams } = url

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Allow-Methods': 'GET,OPTIONS',
      'Access-Control-Expose-Headers': 'X-Request-ID, X-API-Version, X-Cache'
    })
    return res.end()
  }

  if (pathname === '/api/health') {
    return send(res, 200, {
      status: 'ok',
      version: '1.0.0-mock',
      api_version: '1',
      now: new Date().toISOString(),
      uptime: process.uptime()
    })
  }

  if (pathname === '/api/meta') {
    // 旧形状不带 channels；默认形态下根级与 games[].channels 都带分区枚举
    return send(res, 200, isLegacyRequest(searchParams) ? META : META_V2)
  }

  if (pathname === '/api/docs.md') {
    const docPath = path.resolve(HERE, '../../docs/API.md')
    const body = fs.readFileSync(docPath, 'utf8')
    res.writeHead(200, {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
      'Access-Control-Allow-Origin': '*'
    })
    return res.end(body)
  }

  if (pathname === '/api/feed') {
    const providerId = searchParams.get('provider') || 'miyoushe'
    const provider = META.providers.find((item) => item.id === providerId)
    if (!provider) return fail(res, 400, '未知数据源', 'bad_request')
    const game = findGame(providerId, searchParams.get('game') || '')
    if (!game) return fail(res, 400, '未知游戏', 'bad_request')
    const sourceId = searchParams.get('source') || 'hot'
    if (!game.sources.some((source) => source.id === sourceId)) {
      return fail(res, 400, '该游戏不支持这个来源', 'bad_request')
    }
    if (sourceId === 'search' && !(searchParams.get('keyword') || '').trim()) {
      return fail(res, 400, '搜索需要 keyword', 'bad_request')
    }
    const countRaw = searchParams.get('count')
    const count = countRaw ? Number(countRaw) : null
    if (countRaw && (!Number.isFinite(count) || count < 0)) {
      return fail(res, 400, 'count 非法', 'bad_request')
    }
    const cursor = searchParams.get('cursor')
    /** 显式 count：单页精确截断 N 张（has_more=false）；缺省 / 0：按整帖分页（每页都是新 post_id） */
    const requestedCount = count && count > 0 ? Math.floor(count) : null
    const pageSize = requestedCount ?? PAGE_SIZE
    const imageMode = imageModeFor(searchParams)
    const ctx = imageMode === 'local' ? localImageContext(req) : null
    const base = buildFeed(providerId, game, sourceId, isLegacyRequest(searchParams), ctx)
    // 池子的图片总数：显式 count = count；否则「全部」= 至少 4 页（fixture 图更多时以 fixture 为准）
    const targetImages = requestedCount ?? Math.max(PAGE_SIZE * 4, base.images.length)
    // 超过 fixture 的部分克隆成新的帖（新 post_id + 新图片 URL），不再把新图片挂回同一批 post_id
    const pool = extendPool(base, targetImages, ctx)
    let picked = []
    let hasMore = false
    let nextCursor = null
    if (requestedCount) {
      // 单页精确 N 张：允许截断在某帖中间（与真实后端 flatten_images(limit) 一致；此时 has_more=false）
      let remain = requestedCount
      for (const group of pool) {
        if (remain <= 0) break
        if (group.images.length <= remain) {
          picked.push(group)
          remain -= group.images.length
        } else {
          picked.push({ ...group, images: group.images.slice(0, remain) })
          remain = 0
        }
      }
    } else {
      const pages = paginateGroups(pool, pageSize)
      const cursorNumber = cursor === null ? 1 : Number(cursor)
      const pageNumber = Number.isFinite(cursorNumber) && cursorNumber >= 1 ? Math.floor(cursorNumber) : 1
      picked = pages[pageNumber - 1] ?? []
      hasMore = pageNumber < pages.length
      nextCursor = hasMore ? String(pageNumber + 1) : null
    }
    const slice = picked.flatMap((group) => group.images)
    const posts = picked.map((group) => group.post).filter(Boolean)
    return send(res, 200, {
      provider: providerId,
      game: game.id,
      source: sourceId,
      keyword: searchParams.get('keyword') || '',
      count: requestedCount,
      cursor,
      next_cursor: nextCursor,
      has_more: hasMore,
      fetched_at: new Date().toISOString(),
      cached: false,
      cache: 'MISS',
      image_mode: imageMode,
      posts,
      images: slice
    })
  }

  if (pathname.startsWith('/api/posts/')) {
    const requestedPostId = decodeURIComponent(pathname.replace('/api/posts/', ''))
    const providerId = searchParams.get('provider') || 'miyoushe'
    const legacy = isLegacyRequest(searchParams)
    const imageMode = imageModeFor(searchParams)
    const ctx = imageMode === 'local' ? localImageContext(req) : null
    // 分页克隆出来的合成帖（`<原 id>-r<周期>`）解析回原帖
    const cloned = parseClonedPostId(requestedPostId)
    const postId = cloned ? cloned.baseId : requestedPostId
    const post =
      fixtureFor(providerId, legacy).posts.find((item) => String(item.post_id) === postId) ??
      fixture.posts.find((item) => String(item.post_id) === postId) ??
      bilibiliFixture.posts.find((item) => String(item.post_id) === postId)
    if (!post) return fail(res, 404, '帖子不存在', 'not_found')
    const postUrl = cloned ? appendCycle(post.post_url, cloned.cycle) : post.post_url
    // 合成帖：图片 URL / post_url 与 feed 分页里的克隆图保持一致（同一个池内序号 → 同一个地址）
    let rawImages = post.images
    if (cloned) {
      const sourceImages = fixtureFor(providerId, legacy).images
      const siblings = sourceImages.filter((image) => String(image.post_id) === String(post.post_id))
      const firstIndex = sourceImages.findIndex((image) => String(image.post_id) === String(post.post_id))
      if (firstIndex >= 0 && siblings.length) {
        const start = sourceImages.length * cloned.cycle + firstIndex
        rawImages = siblings.map((image, offset) => ({
          ...image,
          url: cloneImageUrl(image, start + offset, ctx),
          ...(ctx ? localPhotoDims(start + offset) : null),
          post_id: requestedPostId,
          post_url: postUrl
        }))
      }
    }
    // 旧形状：stats 保持 v1 的 0 值三件套、不带任何新字段；新字段形态：透出详情层统计与 B 档字段
    const stats = legacy
      ? { likes: 0, comments: 0, views: 0 }
      : {
          likes: post.stats?.likes ?? 0,
          comments: post.stats?.comments ?? 0,
          views: post.stats?.views ?? 0,
          ...(post.stats && Object.prototype.hasOwnProperty.call(post.stats, 'bookmarks')
            ? { bookmarks: post.stats.bookmarks }
            : {})
        }
    const avatar = ctx ? localAvatarUrl(ctx) : null
    const postImages = ctx
      ? rawImages.map((image, index) => ({
          ...image,
          url: cloned ? image.url : localPhotoUrl(ctx, index),
          ...(cloned ? null : localPhotoDims(index)),
          ...(image.author_info ? { author_info: { ...image.author_info, avatar } } : {})
        }))
      : rawImages
    return send(res, 200, {
      post_id: requestedPostId,
      provider: providerId,
      post_url: postUrl,
      title: post.title,
      author: post.author,
      created_at: post.created_at,
      content: postImages.map((image) => ({ type: 'image', ...image })),
      images: postImages,
      stats,
      cached: false,
      cache: 'MISS',
      ...(legacy ? {} : pickOptional(post, ['author_info', 'copyright', 'is_ai', 'forum']))
    })
  }

  if (pathname.startsWith(MOCK_IMAGE_PREFIX)) return serveMockImage(res, pathname)
  if (pathname === '/api/image') return handleImage(req, res, searchParams)
  if (pathname === '/api/download') return handleDownload(req, res, searchParams)

  return fail(res, 404, '接口不存在', 'not_found')
})

server.listen(PORT, '127.0.0.1', () => {
  const mode = LEGACY_DEFAULT ? 'legacy（只返回旧字段）' : 'v2（带新字段）'
  const fixtureName = LEGACY_DEFAULT ? path.basename(FIXTURE) : path.basename(FIXTURE_V2)
  const imageMode = IMAGE_MODE_DEFAULT === 'local' && LOCAL_IMAGES_READY
    ? `local（/mock-images/ 托管 ${LOCAL_IMAGES.photos.length} 张 640w webp）`
    : IMAGE_MODE_DEFAULT === 'local'
      ? 'cdn（tests/fixtures/local-images 里没有 cos-* 图，本地模式不可用，已退回 cdn）'
      : 'cdn（真实 CDN 直链）'
  console.log(`[mock-api] http://127.0.0.1:${PORT} · mode=${mode} · fixture=${fixtureName} · page-size=${PAGE_SIZE} · images=${imageMode}`)
  console.log('[mock-api] 单次请求可用 ?local=1（本地图片）/ ?image_mode=local|cdn 临时覆盖图片模式')
  console.log('[mock-api] 单次请求可用 ?legacy=1（旧形状）/ ?legacy=0（新字段）临时覆盖默认形态')
})
