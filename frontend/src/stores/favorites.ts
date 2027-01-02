import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { thumbStreamUrl, thumbUrl, thumbUrlFor } from '@/api/client'
import { relTime } from '@/lib/format'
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
  putFavorites,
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
  /** 作者头像原址（可选）：来自 group.author_info.avatar / 详情 author_info.avatar */
  author_avatar?: string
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

/**
 * 收藏元信息（dirty / 上次导出）单独存 localStorage：
 * 不塞进 `cosgallery:settings`（设置页保存是整包覆盖，会把元信息冲掉）。
 */
export const FAVORITES_META_KEY = 'cosgallery:favorites-meta:v1'
/** 元信息结构版本号：缺 `v` 视为 1（未来升版本时在 migrateFavoritesMeta 里分支） */
export const FAVORITES_META_VERSION = 1
/** 导出 JSON 的 version：保持 1（老版本 CosGallery 仍能读新文件，§5.1 护栏） */
export const EXPORT_VERSION = 1
/** 「仅本地」固定文案：云同步本轮不实现（只读 API + 无鉴权），不出现假的「同步中」 */
export const FAVORITES_LOCAL_ONLY_TEXT = '零账号 · 仅存储在本机'

/** 收藏页「仅本地 · 上次导出 …」状态行所需的本地元信息 */
export interface FavoritesMeta {
  /** 结构版本号 */
  v: number
  /** 是否存在尚未导出的本地变更（增 / 删 / 导入 / 清空） */
  dirty: boolean
  /** 上次导出时间（毫秒时间戳），0 = 从未导出 */
  lastExportedAt: number
  /** 上次导出条数 */
  lastExportedCount: number
}

export function defaultFavoritesMeta(): FavoritesMeta {
  return { v: FAVORITES_META_VERSION, dirty: false, lastExportedAt: 0, lastExportedCount: 0 }
}

/**
 * 元信息迁移 + 清洗：
 * - 缺 `v` / `version`（老的、未带版本号的写法）视为 v1，字段照收；
 * - 兼容下划线写法 `last_exported_at` / `last_exported_count`；
 * - 任何字段类型不对 → 该字段回落默认值，绝不抛错。
 */
export function migrateFavoritesMeta(raw: unknown): FavoritesMeta {
  const next = defaultFavoritesMeta()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return next
  const value = raw as Record<string, unknown>
  const at = value.lastExportedAt ?? value.last_exported_at
  const total = value.lastExportedCount ?? value.last_exported_count
  if (typeof value.dirty === 'boolean') next.dirty = value.dirty
  if (typeof at === 'number' && Number.isFinite(at) && at > 0) next.lastExportedAt = at
  if (typeof total === 'number' && Number.isFinite(total) && total >= 0) {
    next.lastExportedCount = Math.trunc(total)
  }
  return next
}

/** localStorage 原始字符串 → 元信息（坏 JSON / 空值一律回落默认值） */
export function parseFavoritesMeta(raw: string | null | undefined): FavoritesMeta {
  if (!raw) return defaultFavoritesMeta()
  try {
    return migrateFavoritesMeta(JSON.parse(raw))
  } catch {
    return defaultFavoritesMeta()
  }
}

/** 元信息 → 写入 localStorage 的字符串（带 v，便于下次判断是否需要迁移） */
export function serializeFavoritesMeta(meta: FavoritesMeta): string {
  const payload: FavoritesMeta = {
    v: FAVORITES_META_VERSION,
    dirty: meta.dirty === true,
    lastExportedAt: Number.isFinite(meta.lastExportedAt) && meta.lastExportedAt > 0 ? meta.lastExportedAt : 0,
    lastExportedCount:
      Number.isFinite(meta.lastExportedCount) && meta.lastExportedCount > 0
        ? Math.trunc(meta.lastExportedCount)
        : 0
  }
  return JSON.stringify(payload)
}

function isFiniteOrNull(value: unknown): boolean {
  return value === null || value === undefined || (typeof value === 'number' && Number.isFinite(value))
}

/**
 * 严格校验导入/读取的收藏记录字段类型与 URL 安全性。
 * 新增字段（dirty / exportedAt / author_avatar）是**可选**的：缺失 = 老记录，合法；
 * 但出现时类型必须正确、URL 必须仍过 safeHttpUrl，否则视为无效记录——不放松既有安全边界。
 */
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
  if (!isFiniteOrNull(record.width) || !isFiniteOrNull(record.height)) return false
  if (record.dirty !== undefined && typeof record.dirty !== 'boolean') return false
  if (
    record.exportedAt !== undefined &&
    record.exportedAt !== null &&
    !(typeof record.exportedAt === 'number' && Number.isFinite(record.exportedAt))
  ) {
    return false
  }
  // author_avatar 可选：缺失 / null = 老记录（合法）；出现时必须是字符串，且非空时仍须过 safeHttpUrl
  if (record.author_avatar !== undefined && record.author_avatar !== null) {
    if (typeof record.author_avatar !== 'string') return false
    if (record.author_avatar && !safeHttpUrl(record.author_avatar)) return false
  }
  return true
}

/**
 * 入库前清洗：仅保留已知字段并强制规范化 URL / 数值；老记录缺 dirty 视为「从未导出」。
 * author_avatar 走同一套 safeHttpUrl（javascript:/data: 等一律丢弃，缺失时不写这个键）。
 */
function sanitizeRecord(raw: FavoriteRecord): FavoriteRecord {
  const url = safeHttpUrl(raw.url)
  const postUrl = raw.post_url ? safeHttpUrl(raw.post_url) : ''
  const authorAvatar = typeof raw.author_avatar === 'string' ? safeHttpUrl(raw.author_avatar) : ''
  return {
    key: url,
    url,
    provider: typeof raw.provider === 'string' ? raw.provider : '',
    post_id: typeof raw.post_id === 'string' ? raw.post_id : '',
    post_url: postUrl || '',
    title: typeof raw.title === 'string' ? raw.title : '',
    author: typeof raw.author === 'string' ? raw.author : '',
    ...(authorAvatar ? { author_avatar: authorAvatar } : {}),
    game: typeof raw.game === 'string' ? raw.game : '',
    source: typeof raw.source === 'string' ? raw.source : '',
    created_at: Number.isFinite(raw.created_at) ? raw.created_at : Date.now(),
    width: typeof raw.width === 'number' && Number.isFinite(raw.width) ? raw.width : null,
    height: typeof raw.height === 'number' && Number.isFinite(raw.height) ? raw.height : null,
    dirty: raw.dirty !== false,
    exportedAt:
      typeof raw.exportedAt === 'number' && Number.isFinite(raw.exportedAt) && raw.exportedAt > 0
        ? raw.exportedAt
        : null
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
  /** 本地元信息：dirty / 上次导出时间（独立 localStorage 键，不写进 settings） */
  const meta = ref<FavoritesMeta>(defaultFavoritesMeta())

  /** 正在执行 add 的 URL，防同 URL 并发重复入库 */
  const pendingUrls = new Set<string>()
  /** 串行化 load / importJson，避免并发 hydrate 互相 revoke 正在使用的 URL */
  let serialQueue: Promise<unknown> = Promise.resolve()
  /** hydrate 代次：clear / 后续 hydrate 使旧的异步结果失效 */
  let hydrateSeq = 0

  const keys = computed(() => new Set(items.value.map((item) => item.key)))
  const count = computed(() => items.value.length)
  /**
   * 是否存在尚未导出的本地变更：元信息 dirty（覆盖删除 / 清空这类记录级看不到的改动）
   * 或任一条记录处于待导出（dirty !== false）。本地没有收藏时恒为 false。
   */
  const dirty = computed(() => {
    if (!items.value.length) return false
    if (meta.value.dirty) return true
    return items.value.some((item) => item.dirty !== false)
  })
  /** 记录级待导出条数（新增 / 导入的记录；纯删除不会计入） */
  const pendingCount = computed(() => items.value.filter((item) => item.dirty !== false).length)
  /** 上次导出时间（毫秒时间戳），0 = 从未导出 */
  const lastExportedAt = computed(() => meta.value.lastExportedAt)
  const lastExportedCount = computed(() => meta.value.lastExportedCount)
  /** 「仅本地」状态行文案：如「仅本地 · 上次导出 3 分钟前 · 2 条待导出」 */
  const statusText = computed(() => {
    const bits = ['仅本地']
    const at = meta.value.lastExportedAt
    bits.push(at ? `上次导出 ${relTime(Math.floor(at / 1000))}` : '从未导出')
    if (dirty.value) bits.push(pendingCount.value ? `${pendingCount.value} 条待导出` : '有未导出的变更')
    return bits.join(' · ')
  })
  const cachedCount = computed(() => cachedKeys.value.length)
  const cachedPercent = computed(() => {
    if (!quotaBytes.value) return 0
    return Math.min(100, Math.round((cachedBytes.value / quotaBytes.value) * 1000) / 10)
  })

  /** 读 localStorage 里的元信息原始串；不可用时返回 null（降级为内存态） */
  function readStoredMeta(): string | null {
    try {
      if (typeof window === 'undefined' || !window.localStorage) return null
      return window.localStorage.getItem(FAVORITES_META_KEY)
    } catch {
      return null
    }
  }

  function persistMeta(): void {
    try {
      if (typeof window === 'undefined' || !window.localStorage) return
      window.localStorage.setItem(FAVORITES_META_KEY, serializeFavoritesMeta(meta.value))
    } catch {
      /* localStorage 不可用：dirty 状态降级为仅内存，不抛错 */
    }
  }

  function setMetaDirty(flag: boolean): void {
    if (meta.value.dirty === flag) return
    meta.value = { ...meta.value, dirty: flag }
    persistMeta()
  }

  /** 从 localStorage 同步元信息；老用户升级路径：没有元信息键但本地已有收藏 → 视为「从未导出」 */
  function syncMetaFromStorage(): void {
    const raw = readStoredMeta()
    const parsed = parseFavoritesMeta(raw)
    if (raw === null && items.value.length) parsed.dirty = true
    meta.value = parsed
  }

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
    syncMetaFromStorage()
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
    const authorAvatar = typeof input.author_avatar === 'string' ? safeHttpUrl(input.author_avatar) : ''
    const record: FavoriteRecord = {
      key: url,
      url,
      provider: typeof input.provider === 'string' ? input.provider : '',
      post_id: typeof input.post_id === 'string' ? input.post_id : '',
      post_url: postUrl,
      title: typeof input.title === 'string' ? input.title : '',
      author: typeof input.author === 'string' ? input.author : '',
      ...(authorAvatar ? { author_avatar: authorAvatar } : {}),
      game: typeof input.game === 'string' ? input.game : '',
      source: typeof input.source === 'string' ? input.source : '',
      created_at: Date.now(),
      width: typeof input.width === 'number' && Number.isFinite(input.width) ? input.width : null,
      height: typeof input.height === 'number' && Number.isFinite(input.height) ? input.height : null,
      dirty: true,
      exportedAt: null
    }
    pendingUrls.add(url)
    try {
      await putFavorite(record)
      // putFavorite 期间可能已被并发 clear/remove（此时 has 为 false），再次确认未重复
      if (!items.value.some((item) => item.key === url)) {
        items.value = [record, ...items.value]
        setMetaDirty(true)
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
    setMetaDirty(true)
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
    setMetaDirty(false)
    await refreshStats()
  }

  /**
   * 导出 JSON：跨设备迁移 / 备份（不含图片字节）。
   * 同步返回，导出即视为「已备份」：内存态立即推进（dirty → false、exportedAt = 本次时间），
   * 记录批量落盘与元信息写入在后台完成，调用方无需改动。
   */
  function exportJson(): string {
    const now = Date.now()
    const snapshot = items.value.map((item) => ({ ...item, dirty: false, exportedAt: now }))
    const payload = {
      app: 'cosgallery',
      version: EXPORT_VERSION,
      exported_at: new Date(now).toISOString(),
      count: snapshot.length,
      items: snapshot
    }
    void markExported(now)
    return JSON.stringify(payload, null, 2)
  }

  /**
   * 标记导出完成：记录级 dirty → false、exportedAt = 导出时间；元信息（dirty=false + 上次导出时间）
   * 同步写 localStorage，记录批量落盘（单事务）。落盘失败只影响下次打开时的 dirty 判定，不影响导出文件。
   */
  function markExported(at?: number): Promise<void> {
    const stamp = typeof at === 'number' && Number.isFinite(at) && at > 0 ? at : Date.now()
    const stamped = items.value.map((item) => ({ ...item, dirty: false, exportedAt: stamp }))
    items.value = stamped
    meta.value = {
      ...meta.value,
      dirty: false,
      lastExportedAt: stamp,
      lastExportedCount: stamped.length
    }
    persistMeta()
    const snapshot = stamped.slice()
    return enqueueSerial(async () => {
      try {
        await putFavorites(snapshot)
      } catch {
        /* 落盘失败不阻塞导出结果；下次 load 会回落为「待导出」 */
      }
    })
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
        // 导入的记录一律视为「待导出」：导出历史只在本设备有意义（文件里的 dirty/exportedAt 不沿用）
        const record: FavoriteRecord = { ...sanitizeRecord(raw), dirty: true, exportedAt: null }
        if (has(record.url)) {
          skipped += 1
          continue
        }
        await putFavorite(record)
        items.value = [record, ...items.value]
        added += 1
      }
      items.value = items.value.slice().sort((a, b) => b.created_at - a.created_at)
      if (added > 0) setMetaDirty(true)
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
    dirty,
    pendingCount,
    lastExportedAt,
    lastExportedCount,
    statusText,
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
    markExported,
    importJson,
    refreshStats,
    dispose
  }
})
