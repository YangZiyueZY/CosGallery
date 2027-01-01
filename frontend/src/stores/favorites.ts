import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { thumbStreamUrl, thumbUrl, thumbUrlFor } from '@/api/client'
import { imageModeFor, providerNeedsStream } from '@/lib/thumb'
import { safeHttpUrl } from '@/lib/url'
import {
  clearFavorites,
  clearImages,
  deleteFavorite,
  deleteImage,
  getImage,
  getImagesStats,
  listFavorites,
  putFavorite,
  putImage
} from '@/lib/idb'
import type { FavoriteRecord } from '@/lib/idb'

export interface FavoriteInput {
  url: string
  provider: string
  post_id: string
  post_url: string
  title: string
  author: string
  game: string
  source: string
  width?: number | null
  height?: number | null
}

export interface ImportResult {
  added: number
  skipped: number
  invalid: number
}

function isFiniteOrNull(value: unknown): boolean {
  return value === null || value === undefined || (typeof value === 'number' && Number.isFinite(value))
}

/** 严格校验导入/读取的收藏记录字段类型与 URL 安全性 */
export function isFavoriteRecord(value: unknown): value is FavoriteRecord {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  const stringsOk = ['key', 'provider', 'post_id', 'post_url', 'title', 'author', 'game', 'source'].every(
    (field) => typeof record[field] === 'string'
  )
  if (!stringsOk) return false
  if (typeof record.url !== 'string' || !safeHttpUrl(record.url)) return false
  const postUrl = record.post_url as string
  if (postUrl && !safeHttpUrl(postUrl)) return false
  if (typeof record.created_at !== 'number' || !Number.isFinite(record.created_at)) return false
  return isFiniteOrNull(record.width) && isFiniteOrNull(record.height)
}

/** 入库前清洗：仅保留已知字段并强制规范化 URL / 数值 */
function sanitizeRecord(raw: FavoriteRecord): FavoriteRecord {
  const url = safeHttpUrl(raw.url)
  const postUrl = raw.post_url ? safeHttpUrl(raw.post_url) : ''
  return {
    key: url,
    url,
    provider: typeof raw.provider === 'string' ? raw.provider : '',
    post_id: typeof raw.post_id === 'string' ? raw.post_id : '',
    post_url: postUrl || '',
    title: typeof raw.title === 'string' ? raw.title : '',
    author: typeof raw.author === 'string' ? raw.author : '',
    game: typeof raw.game === 'string' ? raw.game : '',
    source: typeof raw.source === 'string' ? raw.source : '',
    created_at: Number.isFinite(raw.created_at) ? raw.created_at : Date.now(),
    width: typeof raw.width === 'number' && Number.isFinite(raw.width) ? raw.width : null,
    height: typeof raw.height === 'number' && Number.isFinite(raw.height) ? raw.height : null
  }
}

export const useFavoritesStore = defineStore('favorites', () => {
  const items = ref<FavoriteRecord[]>([])
  const ready = ref(false)
  const error = ref('')
  const cachedKeys = ref<string[]>([])
  const cachedBytes = ref(0)
  const quotaBytes = ref(0)
  const objectUrls = ref<Record<string, string>>({})

  /** 正在执行 add 的 URL，防同 URL 并发重复入库 */
  const pendingUrls = new Set<string>()
  /** 串行化 load / importJson，避免并发 hydrate 互相 revoke 正在使用的 URL */
  let serialQueue: Promise<unknown> = Promise.resolve()
  /** hydrate 代次：clear / 后续 hydrate 使旧的异步结果失效 */
  let hydrateSeq = 0

  const keys = computed(() => new Set(items.value.map((item) => item.key)))
  const count = computed(() => items.value.length)
  const cachedCount = computed(() => cachedKeys.value.length)
  const cachedPercent = computed(() => {
    if (!quotaBytes.value) return 0
    return Math.min(100, Math.round((cachedBytes.value / quotaBytes.value) * 1000) / 10)
  })

  function has(url: string): boolean {
    return keys.value.has(url)
  }

  function displayUrl(url: string, provider: string, mode: 'direct' | 'proxy'): string {
    // weibo 图床有防盗链（无 Referer 403、无 ACAO）→ thumbUrlFor 内部强制 /api/image?stream=1
    return objectUrls.value[url] || thumbUrlFor(url, provider, mode)
  }

  async function refreshStats(): Promise<void> {
    try {
      const stats = await getImagesStats()
      cachedKeys.value = stats.keys
      cachedBytes.value = stats.bytes
    } catch {
      cachedKeys.value = []
      cachedBytes.value = 0
    }
    try {
      const estimate = await navigator.storage?.estimate?.()
      quotaBytes.value = estimate?.quota ?? 0
    } catch {
      quotaBytes.value = 0
    }
  }

  /** 缓存命中的图分批（每批 20 个）并发读取并生成 blob: URL；被驱逐后回落远程 URL */
  async function hydrateBlobs(): Promise<void> {
    const ticket = ++hydrateSeq
    const source = items.value.slice()
    const cachedSet = new Set(cachedKeys.value)
    const next: Record<string, string> = {}
    const batchSize = 20
    for (let i = 0; i < source.length; i += batchSize) {
      if (ticket !== hydrateSeq) return
      const batch = source.slice(i, i + batchSize)
      await Promise.all(
        batch.map(async (item) => {
          if (!cachedSet.has(item.key)) return
          try {
            const record = await getImage(item.key)
            if (record?.blob) {
              const created = URL.createObjectURL(record.blob)
              if (ticket !== hydrateSeq || !items.value.some((cur) => cur.key === item.key)) {
                URL.revokeObjectURL(created)
                return
              }
              next[item.key] = created
            }
          } catch {
            /* 单张缓存读失败不影响其他图 */
          }
        })
      )
    }
    if (ticket !== hydrateSeq) {
      for (const url of Object.values(next)) URL.revokeObjectURL(url)
      return
    }
    const previous = Object.values(objectUrls.value)
    objectUrls.value = next
    for (const url of previous) {
      if (!Object.values(next).includes(url)) URL.revokeObjectURL(url)
    }
  }

  function enqueueSerial<T>(task: () => Promise<T>): Promise<T> {
    const run = serialQueue.then(task, task)
    serialQueue = run.then(() => undefined, () => undefined)
    return run
  }

  async function loadNow(): Promise<void> {
    try {
      const rows = await listFavorites()
      items.value = rows.filter(isFavoriteRecord).map(sanitizeRecord)
      error.value = ''
    } catch (cause) {
      items.value = []
      error.value = cause instanceof Error ? cause.message : '收藏读取失败'
    }
    ready.value = true
    await refreshStats()
    await hydrateBlobs()
  }

  function load(): Promise<void> {
    return enqueueSerial(loadNow)
  }

  async function cacheImage(url: string, provider: string): Promise<boolean> {
    const relayOnly =
      provider === 'skland' || provider === 'hoyolab' || providerNeedsStream(provider)
    try {
      // skland / hoyolab 的 CDN 无 CORS，需 Worker 返回字节流（stream=1）；
      // weibo 图床更严格：无 Referer 直接 403 且无 ACAO，连显示都必须 stream=1。
      // 普通显示走 /api/image 默认 302 即可，但 fetch 读 blob 必须强制流式。
      const target = relayOnly
        ? thumbStreamUrl(url)
        : thumbUrl(url, imageModeFor(provider, 'direct'))
      const response = await fetch(target, { credentials: 'omit', referrerPolicy: 'no-referrer' })
      if (!response.ok) return false
      const blob = await response.blob()
      if (!blob.size) return false
      await putImage(url, blob)
      return true
    } catch {
      return false
    }
  }

  async function add(input: FavoriteInput): Promise<boolean> {
    const url = safeHttpUrl(input?.url)
    if (!url) return false
    if (has(url) || pendingUrls.has(url)) return false
    const postUrl = input.post_url ? safeHttpUrl(input.post_url) : ''
    const record: FavoriteRecord = {
      key: url,
      url,
      provider: typeof input.provider === 'string' ? input.provider : '',
      post_id: typeof input.post_id === 'string' ? input.post_id : '',
      post_url: postUrl,
      title: typeof input.title === 'string' ? input.title : '',
      author: typeof input.author === 'string' ? input.author : '',
      game: typeof input.game === 'string' ? input.game : '',
      source: typeof input.source === 'string' ? input.source : '',
      created_at: Date.now(),
      width: typeof input.width === 'number' && Number.isFinite(input.width) ? input.width : null,
      height: typeof input.height === 'number' && Number.isFinite(input.height) ? input.height : null
    }
    pendingUrls.add(url)
    try {
      await putFavorite(record)
      // putFavorite 期间可能已被并发 clear/remove（此时 has 为 false），再次确认未重复
      if (!items.value.some((item) => item.key === url)) {
        items.value = [record, ...items.value]
      }
      const cached = await cacheImage(record.url, record.provider)
      // await 之后必须确认记录仍存在（未被 remove / clear 删掉）
      const stillPresent = items.value.some((item) => item.key === record.key)
      if (cached && stillPresent) {
        try {
          const blobRecord = await getImage(record.key)
          if (blobRecord?.blob && items.value.some((item) => item.key === record.key)) {
            const created = URL.createObjectURL(blobRecord.blob)
            const stale = objectUrls.value[record.key]
            objectUrls.value = { ...objectUrls.value, [record.key]: created }
            if (stale && stale !== created) URL.revokeObjectURL(stale)
          }
        } catch {
          /* 读取刚写入的缓存失败时回落远程 URL */
        }
      }
      await refreshStats()
      return stillPresent
    } finally {
      pendingUrls.delete(url)
    }
  }

  async function remove(url: string): Promise<void> {
    await deleteFavorite(url)
    try {
      await deleteImage(url)
    } catch {
      /* 没有缓存图也无所谓 */
    }
    items.value = items.value.filter((item) => item.key !== url)
    const stale = objectUrls.value[url]
    if (stale) {
      URL.revokeObjectURL(stale)
      const next = { ...objectUrls.value }
      delete next[url]
      objectUrls.value = next
    }
    await refreshStats()
  }

  async function clear(): Promise<void> {
    hydrateSeq += 1
    await clearFavorites()
    await clearImages()
    for (const url of Object.values(objectUrls.value)) URL.revokeObjectURL(url)
    objectUrls.value = {}
    items.value = []
    await refreshStats()
  }

  /** 导出 JSON：跨设备迁移 / 备份（不含图片字节） */
  function exportJson(): string {
    const payload = {
      app: 'cosgallery',
      version: 1,
      exported_at: new Date().toISOString(),
      count: items.value.length,
      items: items.value
    }
    return JSON.stringify(payload, null, 2)
  }

  function importJson(text: string): Promise<ImportResult> {
    return enqueueSerial(async () => {
      const parsed: unknown = JSON.parse(text)
      const rawItems = Array.isArray(parsed)
        ? parsed
        : ((parsed as { items?: unknown })?.items as unknown[]) ?? []
      if (!Array.isArray(rawItems)) {
        throw new Error('无效的收藏 JSON 格式')
      }
      let added = 0
      let skipped = 0
      let invalid = 0
      for (const raw of rawItems) {
        if (!isFavoriteRecord(raw)) {
          invalid += 1
          continue
        }
        const record = sanitizeRecord(raw)
        if (has(record.url)) {
          skipped += 1
          continue
        }
        await putFavorite(record)
        items.value = [record, ...items.value]
        added += 1
      }
      items.value = items.value.slice().sort((a, b) => b.created_at - a.created_at)
      await refreshStats()
      await hydrateBlobs()
      return { added, skipped, invalid }
    })
  }

  function dispose(): void {
    hydrateSeq += 1
    for (const url of Object.values(objectUrls.value)) URL.revokeObjectURL(url)
    objectUrls.value = {}
  }

  return {
    items,
    ready,
    error,
    cachedKeys,
    cachedBytes,
    quotaBytes,
    cachedCount,
    cachedPercent,
    count,
    keys,
    has,
    displayUrl,
    load,
    add,
    remove,
    clear,
    exportJson,
    importJson,
    refreshStats,
    dispose
  }
})