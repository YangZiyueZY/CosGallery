#!/usr/bin/env node
/**
 * 本地 Mock API（仅用于前端联调 / UI 验收，不是产品代码）
 *
 * 严格按 docs/API-CONTRACT.md v1 的形状返回；画廊数据来自 tests/fixtures/feed.json
 * （真实米游社公开数据快照，图片直链指向真实 CDN，因此浏览器可真实解码）。
 * 森空岛 / 库街区条目复用同一批图片直链：只为验证前端的「多源 + 下载分流」逻辑，
 * 真实三源数据由 backend/ 负责。
 *
 * 用法：
 *   node tests/mock-api.mjs --port 8974
 *   API_TARGET=http://127.0.0.1:8974 pnpm preview --port 4173
 */

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE = path.join(HERE, 'fixtures', 'feed.json')

const args = new Map()
for (let i = 2; i < process.argv.length; i += 2) {
  args.set(process.argv[i].replace(/^--/, ''), process.argv[i + 1])
}
const PORT = Number(args.get('port') || process.env.MOCK_PORT || 8974)
const PAGE_SIZE = Number(args.get('page-size') || 30)

const fixture = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'))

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
    }
  ],
  limits: { max_count: 500, default_count: null }
}

const IMAGE_HOSTS = [
  'upload-bbs.miyoushe.com',
  'upload-bbs.mihoyo.com',
  'bbs.hycdn.cn',
  'assets.skland.com',
  'prod-alicdn-community.kurobbs.com'
]

function allowedHost(hostname) {
  if (IMAGE_HOSTS.includes(hostname)) return true
  return (
    hostname.endsWith('.miyoushe.com') ||
    hostname.endsWith('.mihoyo.com') ||
    hostname.endsWith('.hycdn.cn') ||
    hostname.endsWith('.kurobbs.com')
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
  if (url.protocol !== 'https:') return '只允许 https 图片'
  if (url.username || url.password) return '图片地址不允许带用户信息'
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

/** 把 fixture 重贴到请求的 provider / game / source 上 */
function buildFeed(providerId, game, sourceId) {
  const providerName = META.providers.find((item) => item.id === providerId)?.name ?? providerId
  const posts = fixture.posts.map((post) => ({
    ...post,
    provider: providerId,
    images: post.images.map((image) => ({ ...image }))
  }))
  const images = fixture.images.map((image) => ({
    ...image,
    provider: providerId,
    title: providerName === '米游社' ? image.title : `[mock·${providerName}] ${image.title}`
  }))
  return { posts, images, game: game.id, source: sourceId, provider: providerId }
}

async function handleImage(req, res, query) {
  const raw = query.get('url') || ''
  const problem = checkImageUrl(raw)
  if (problem) return fail(res, 400, problem, 'bad_request')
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
  const problem = checkImageUrl(raw)
  if (problem) return fail(res, 400, problem, 'bad_request')
  try {
    const upstream = await fetch(raw, { headers: { Accept: 'image/*' } })
    if (!upstream.ok) return fail(res, 502, '上游图片获取失败', 'upstream_error')
    const buffer = Buffer.from(await upstream.arrayBuffer())
    if (buffer.length > 20 * 1024 * 1024) return fail(res, 413, '图片超过 20 MB', 'payload_too_large')
    const name = decodeURIComponent(new URL(raw).pathname.split('/').pop() || 'cos-image.jpg')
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
    return send(res, 200, META)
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
    const offset = cursor ? (Number(cursor) - 1) * PAGE_SIZE : 0
    const base = buildFeed(providerId, game, sourceId)
    const total = count && count > 0 ? Math.min(count, base.images.length) : base.images.length
    const slice = base.images.slice(offset, Math.min(offset + PAGE_SIZE, total))
    const nextOffset = offset + slice.length
    const hasMore = nextOffset < total
    const postIds = new Set(slice.map((image) => image.post_id))
    const posts = base.posts
      .filter((post) => postIds.has(post.post_id))
      .map((post) => ({
        ...post,
        images: post.images.filter((image) => slice.some((row) => row.url === image.url))
      }))
    return send(res, 200, {
      provider: providerId,
      game: game.id,
      source: sourceId,
      keyword: searchParams.get('keyword') || '',
      count: count && count > 0 ? count : null,
      cursor,
      next_cursor: hasMore ? String(Math.floor(nextOffset / PAGE_SIZE) + 1) : null,
      has_more: hasMore,
      fetched_at: new Date().toISOString(),
      cached: false,
      cache: 'MISS',
      posts,
      images: slice
    })
  }

  if (pathname.startsWith('/api/posts/')) {
    const postId = decodeURIComponent(pathname.replace('/api/posts/', ''))
    const providerId = searchParams.get('provider') || 'miyoushe'
    const post = fixture.posts.find((item) => String(item.post_id) === postId)
    if (!post) return fail(res, 404, '帖子不存在', 'not_found')
    return send(res, 200, {
      post_id: post.post_id,
      provider: providerId,
      post_url: post.post_url,
      title: post.title,
      author: post.author,
      created_at: post.created_at,
      content: post.images.map((image) => ({ type: 'image', ...image })),
      images: post.images,
      stats: { likes: 0, comments: 0, views: 0 },
      cached: false,
      cache: 'MISS'
    })
  }

  if (pathname === '/api/image') return handleImage(req, res, searchParams)
  if (pathname === '/api/download') return handleDownload(req, res, searchParams)

  return fail(res, 404, '接口不存在', 'not_found')
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[mock-api] http://127.0.0.1:${PORT} · fixture=${path.basename(FIXTURE)} · page-size=${PAGE_SIZE}`)
})
