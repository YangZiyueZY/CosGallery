import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { thumbUrl } from '@/api/client'
import { imageModeFor } from '@/lib/thumb'
import {
  clearFavorites,
  clearImages,
  deleteFavorite,
  deleteImage,
  getImage,
  listFavorites,
  listImages,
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

function isFavoriteRecord(value: unknown): value is FavoriteRecord {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return typeof record.url === 'string' && record.url.length > 0
}

export const useFavoritesStore = defineStore('favorites', () => {
  const items = ref<FavoriteRecord[]>([])
  const ready = ref(false)
  const error = ref('')
  const cachedKeys = ref<string[]>([])
  const cachedBytes = ref(0)
  const quotaBytes = ref(0)
  const objectUrls = ref<Record<string, string>>({})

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
    // 命中本地 blob 直接用（离线可用）；否则用缩略图，避免收藏页也拉原图
    // provider === 'x' 的图是 X-Proxy 地址，强制 direct（imageModeFor 内部判断）
    return objectUrls.value[url] || thumbUrl(url, imageModeFor(provider, mode))
  }

  async function refreshStats(): Promise<void> {
    try {
      const cached = await listImages()
      cachedKeys.value = cached.map((entry) => entry.key)
      cachedBytes.value = cached.reduce((sum, entry) => sum + (entry.size || entry.blob?.size || 0), 0)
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

  /** 缓存命中的图用 blob: URL 显示；被驱逐后自动回落远程 URL */
  async function hydrateBlobs(): Promise<void> {
    const next: Record<string, string> = {}
    for (const item of items.value) {
      if (cachedKeys.value.includes(item.key)) {
        try {
          const record = await getImage(item.key)
          if (record?.blob) next[item.key] = URL.createObjectURL(record.blob)
        } catch {
          /* 单张缓存读失败不影响其他图 */
        }
      }
    }
    for (const url of Object.values(objectUrls.value)) URL.revokeObjectURL(url)
    objectUrls.value = next
  }

  async function load(): Promise<void> {
    try {
      items.value = await listFavorites()
      error.value = ''
    } catch (cause) {
      items.value = []
      error.value = cause instanceof Error ? cause.message : '收藏读取失败'
    }
    ready.value = true
    await refreshStats()
    await hydrateBlobs()
  }

  /**
   * 图片 blob 尽力缓存。
   * 只缓存**缩略图**（约 30~40 KB），而不是 1~3 MB 的原图：
   * 收藏页展示只需要缩略图，原图仍可随时从源站下载，这样 IDB 占用能降两个数量级。
   * 米游社 / 库街区 CDN 带 ACAO 可直连；森空岛不支持缩放、HoYoLAB 无 ACAO，
   * 两家都改经 /api/image 同源中转（否则 fetch 读不到字节，收藏页就缓存不了）。
   */
  async function cacheImage(url: string, provider: string): Promise<boolean> {
    const relayOnly = provider === 'skland' || provider === 'hoyolab'
    try {
      const response = await fetch(
        // provider === 'x'：X-Proxy 自带 ACAO，imageModeFor 会强制 direct
        thumbUrl(url, imageModeFor(provider, relayOnly ? 'proxy' : 'direct')),
        { credentials: 'omit', referrerPolicy: 'no-referrer' }
      )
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
    if (!input.url) return false
    if (has(input.url)) return false
    const record: FavoriteRecord = {
      key: input.url,
      url: input.url,
      provider: input.provider,
      post_id: input.post_id,
      post_url: input.post_url,
      title: input.title,
      author: input.author,
      game: input.game,
      source: input.source,
      created_at: Date.now(),
      width: input.width ?? null,
      height: input.height ?? null
    }
    await putFavorite(record)
    items.value = [record, ...items.value]
    await refreshStats()
    const cached = await cacheImage(record.url, record.provider)
    if (cached) {
      await refreshStats()
      const blobRecord = await getImage(record.url)
      if (blobRecord?.blob) {
        objectUrls.value = { ...objectUrls.value, [record.url]: URL.createObjectURL(blobRecord.blob) }
      }
    }
    return true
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

  /** 导入 JSON：按 URL 去重，已存在计入 skipped */
  async function importJson(text: string): Promise<ImportResult> {
    const parsed: unknown = JSON.parse(text)
    const rawItems = Array.isArray(parsed)
      ? parsed
      : ((parsed as { items?: unknown })?.items as unknown[]) ?? []
    let added = 0
    let skipped = 0
    let invalid = 0
    for (const raw of rawItems) {
      if (!isFavoriteRecord(raw)) {
        invalid += 1
        continue
      }
      if (has(raw.url)) {
        skipped += 1
        continue
      }
      const record: FavoriteRecord = {
        key: raw.url,
        url: raw.url,
        provider: raw.provider ?? '',
        post_id: raw.post_id ?? '',
        post_url: raw.post_url ?? '',
        title: raw.title ?? '',
        author: raw.author ?? '',
        game: raw.game ?? '',
        source: raw.source ?? (raw as FavoriteRecord & { kind?: string }).kind ?? '',
        created_at: typeof raw.created_at === 'number' ? raw.created_at : Date.now(),
        width: raw.width ?? null,
        height: raw.height ?? null
      }
      await putFavorite(record)
      items.value = [record, ...items.value]
      added += 1
    }
    items.value = items.value.slice().sort((a, b) => b.created_at - a.created_at)
    await refreshStats()
    await hydrateBlobs()
    return { added, skipped, invalid }
  }

  function dispose(): void {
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
