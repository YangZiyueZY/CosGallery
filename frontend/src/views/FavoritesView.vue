<script setup lang="ts">
/**
 * FavoritesView —— 收藏夹（本机 IndexedDB）
 *
 * 方案 B 视觉：硬描边 + --panel-shadow 实体面板 + 非对称圆角（6px 20px，卡片本身由 PhotoCard 负责）。
 * 上下文条：复用 components/gallery/ContextBar.vue（mode=favorites），title / subtitle / count 由本页给出，
 *   count = 当前可见（筛选后）条数；退出＝返回画廊（有本地筛选时先清筛选）。
 * 同步状态：本轮不做云同步（只读 API + 零账号），顶部面板固定显示「仅本地」状态行——
 *   主行取 store 的 statusText（仅本地 · 上次导出 … · N 条待导出），并补「待导出条数 / 上次导出时间」两个事实；
 *   导出时 store 的 exportJson() 内部已调用 markExported()，所以状态行会同步刷新为「上次导出 刚刚」；
 *   导入的记录由 store 一律标为待导出（dirty），状态行随之显示「N 条待导出」，两端都不写假状态。
 * 本地筛选：?q= 只在内存里过滤标题 / 作者 / 游戏 / 来源，0 请求；关键词为空时展示全部收藏。
 * 返回顶部：全局 FAB（App.vue #backToTop）覆盖所有路由；列表较长时页尾另有内联「回到顶部」按钮。
 * ui_check 契约：.photo-card / .photo-card__remove button / .state / .state__title / h1 文案「收藏」。
 */
import { computed, onMounted, ref, watch } from 'vue'
import { RouterLink, useRoute, useRouter } from 'vue-router'
import { fmtBytes, fmtDateTime, pad3, relTime } from '@/lib/format'
import { downloadImage, saveBlob } from '@/lib/download'
import { useCleanup } from '@/composables/useCleanup'
import { FAVORITES_LOCAL_ONLY_TEXT, useFavoritesStore } from '@/stores/favorites'
import { useGalleryStore } from '@/stores/gallery'
import { useSettingsStore } from '@/stores/settings'
import { useToastStore } from '@/stores/toast'
import { useViewerStore } from '@/stores/viewer'
import type { ViewerItem } from '@/stores/viewer'
import ConfirmDialog from '@/components/ConfirmDialog.vue'
import ContextBar from '@/components/gallery/ContextBar.vue'
import PhotoCard from '@/components/PhotoCard.vue'
import SkeletonGrid from '@/components/SkeletonGrid.vue'
import StateBlock from '@/components/StateBlock.vue'

const favorites = useFavoritesStore()
const gallery = useGalleryStore()
const settings = useSettingsStore()
const viewer = useViewerStore()
const toast = useToastStore()
const route = useRoute()
const router = useRouter()
const cleanup = useCleanup()

const fileInput = ref<HTMLInputElement | null>(null)
const confirmClear = ref(false)

const providerNames = computed(() =>
  Object.fromEntries(gallery.providers.map((provider) => [provider.id, provider.name]))
)

function providerLabel(provider: string): string {
  return providerNames.value[provider] || provider || '未知来源'
}

function displayName(name: string): string {
  return providerNames.value[name] || name
}

/* ---------------- 本机筛选（?q=，纯前端，0 请求） ---------------- */

/** URL 里的筛选词（?q=）；空串＝未筛选 */
const localQuery = computed(() => {
  const raw = route.query.q
  const value = Array.isArray(raw) ? raw[0] : raw
  return typeof value === 'string' ? value.trim() : ''
})

/** 输入框草稿：回车 / 点「筛选」才写回 URL，避免每敲一个字就改路由 */
const searchDraft = ref(localQuery.value)

watch(localQuery, (value) => {
  searchDraft.value = value
})

/** 把筛选词写回 hash 查询串（保留其它参数，空词即删除 q） */
function applyQuery(value: string): void {
  const next: Record<string, string> = {}
  for (const [key, raw] of Object.entries(route.query)) {
    const text = Array.isArray(raw) ? raw[0] : raw
    if (key !== 'q' && typeof text === 'string' && text) next[key] = text
  }
  const word = value.trim()
  if (word) next.q = word
  void router.replace({ path: route.path, query: next })
}

function submitLocalSearch(): void {
  applyQuery(searchDraft.value)
}

function clearLocalSearch(): void {
  searchDraft.value = ''
  applyQuery('')
}

/** 当前可见收藏（未筛选＝全部；筛选词按标题 / 作者 / 游戏 / 来源 / 来源中文名匹配，忽略大小写） */
const visibleItems = computed(() => {
  const word = localQuery.value.toLowerCase()
  if (!word) return favorites.items
  return favorites.items.filter((item) => {
    const haystack = [item.title, item.author, item.game, item.source, providerLabel(item.provider)]
      .join(' ')
      .toLowerCase()
    return haystack.includes(word)
  })
})

/* ---------------- 顶部上下文条（收藏夹上下文） ---------------- */

const contextTitle = computed(() => (localQuery.value ? `「${localQuery.value}」` : '收藏夹'))
const contextSubtitle = computed(() => {
  if (localQuery.value) {
    return `本地筛选命中 ${visibleItems.value.length} / ${favorites.count} 件`
  }
  return `本机 IndexedDB 存储 · ${FAVORITES_LOCAL_ONLY_TEXT}`
})
const contextCount = computed(() => visibleItems.value.length)

/** ContextBar 退出：有本地筛选先清筛选；否则返回画廊 */
function exitContext(): void {
  if (localQuery.value) {
    clearLocalSearch()
    return
  }
  void router.push('/gallery')
}

/* ---------------- 同步状态（仅本地 · 待导出 · 上次导出） ---------------- */

/** 相对时间靠分钟级 tick 刷新（不写任何存储；卸载时由 useCleanup 自动清掉） */
const clockTick = ref(Date.now())
cleanup.interval(() => {
  clockTick.value = Date.now()
}, 60_000)

const hasExport = computed(() => favorites.lastExportedAt > 0)
const lastExportExact = computed(() => (hasExport.value ? fmtDateTime(favorites.lastExportedAt) : '从未导出'))
const lastExportRelative = computed(() => {
  // 读一次 tick：让「3 分钟前」随时间推进重新求值
  void clockTick.value
  if (!hasExport.value) return '从未导出'
  return relTime(Math.floor(favorites.lastExportedAt / 1000))
})

/* ---------------- 卡片操作 ---------------- */

/** 列表较长时在页尾给一个内联「回到顶部」（全局 FAB 由 App.vue 提供） */
const showBackTop = computed(() => visibleItems.value.length > 8)

function backToTop(): void {
  const area = document.querySelector<HTMLElement>('.scroll-area')
  if (!area) return
  const reduce = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  area.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' })
}

function openFavorite(url: string): void {
  const list = visibleItems.value
  const viewerItems: ViewerItem[] = list.map((item, index) => ({
    url: item.url,
    title: item.title,
    author: item.author,
    post_url: item.post_url,
    provider: item.provider,
    post_id: item.post_id,
    game: item.game,
    source: item.source,
    width: item.width,
    height: item.height,
    index: index + 1,
    total: list.length,
    crumb: [displayName(item.provider), item.game, item.source].filter(Boolean).join(' · ')
  }))
  const index = list.findIndex((item) => item.url === url)
  viewer.show(viewerItems, index < 0 ? 0 : index)
}

async function downloadFavorite(url: string, provider: string): Promise<void> {
  try {
    const mode = await downloadImage(url, provider)
    toast.push(mode === 'relay' ? '已交给服务端中转下载' : '已开始下载')
  } catch (cause) {
    toast.push(cause instanceof Error ? cause.message : '下载失败', 'error')
  }
}

/* ---------------- 导出 / 导入 / 清空（行为与安全边界保持原样） ---------------- */

function exportJson(): void {
  if (!favorites.items.length) {
    toast.push('还没有收藏可导出', 'error')
    return
  }
  const stamp = new Date().toISOString().slice(0, 10)
  // exportJson() 内部已调用 markExported()：记录 dirty → false、上次导出时间 / 条数写 localStorage，
  // 所以上面的「仅本地」状态行会立刻从「N 条待导出」切到「上次导出 刚刚」。
  saveBlob(
    new Blob([favorites.exportJson()], { type: 'application/json' }),
    `cosgallery-favorites-${stamp}.json`
  )
  toast.push(`已导出 ${favorites.count} 条收藏`)
}

function pickImport(): void {
  fileInput.value?.click()
}

async function onFileChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  try {
    const text = await file.text()
    const result = await favorites.importJson(text)
    const bits = [`导入 ${result.added} 条`]
    if (result.skipped) bits.push(`已存在 ${result.skipped} 条`)
    if (result.invalid) bits.push(`无效 ${result.invalid} 条`)
    toast.push(bits.join(' · '))
    // 导入的记录由 store 标为「待导出」→ statusText / pendingCount 自动刷新，无需再手动标记
  } catch {
    toast.push('导入失败：文件不是合法的收藏 JSON', 'error')
  }
}

async function removeFavorite(url: string): Promise<void> {
  try {
    await favorites.remove(url)
    toast.push('已取消收藏')
  } catch {
    toast.push('操作失败：存储不可用或空间不足', 'error')
  }
}

async function doClear(): Promise<void> {
  confirmClear.value = false
  try {
    await favorites.clear()
    toast.push('已清空收藏')
  } catch {
    toast.push('操作失败：存储不可用或空间不足', 'error')
  }
}

onMounted(async () => {
  await gallery.ensureMeta()
  try {
    await favorites.load()
  } catch {
    toast.push('操作失败：存储不可用或空间不足', 'error')
  }
})
</script>

<template>
  <div class="fav-page">
    <header class="page-head">
      <div class="page-head__main">
        <p class="page-head__eyebrow eyebrow">ARCHIVE / FAVORITES</p>
        <h1 class="page-head__title">收藏</h1>
        <p class="page-head__sub">
          收藏保存在这台设备的浏览器里（IndexedDB），图片尽量缓存成 blob；缓存被浏览器回收时自动回落到远程地址。
        </p>
      </div>
      <div class="page-head__aside">
        <p class="head-stat">
          <span class="head-stat__num">{{ pad3(favorites.count) }}</span>
          <span class="head-stat__label">ITEMS</span>
        </p>
        <p class="head-stat">
          <span class="head-stat__num">{{ pad3(favorites.cachedCount) }}</span>
          <span class="head-stat__label">CACHED</span>
        </p>
      </div>
    </header>

    <ContextBar
      mode="favorites"
      :title="contextTitle"
      :subtitle="contextSubtitle"
      :count="contextCount"
      @exit="exitContext"
    />

    <div v-if="!favorites.ready" class="page-body">
      <SkeletonGrid :count="6" />
    </div>

    <template v-else>
      <!-- 本机筛选：只在内存里过滤，不改数据、不发请求 -->
      <form class="fav-search" role="search" @submit.prevent="submitLocalSearch">
        <svg class="ic" aria-hidden="true"><use href="#i-search" /></svg>
        <input
          id="favSearchInput"
          class="fav-search__input"
          type="search"
          :value="searchDraft"
          placeholder="在本机收藏里筛选：标题 / 作者 / 游戏 / 来源…"
          aria-label="在本机收藏里筛选"
          enterkeyhint="search"
          @input="searchDraft = ($event.target as HTMLInputElement).value"
        />
        <button class="btn btn--ghost fav-search__btn" type="submit">筛选</button>
        <button
          v-if="localQuery || searchDraft"
          class="btn btn--ghost fav-search__btn"
          type="button"
          @click="clearLocalSearch"
        >
          清除
        </button>
      </form>

      <!-- 同步状态：仅本地（本轮不做云同步，不出现假的「同步中」） -->
      <section class="fav-panel fav-sync" aria-label="收藏同步状态">
        <p class="fav-sync__eyebrow">SYNC / 仅本地</p>
        <p class="fav-sync__line" role="status" aria-live="polite">{{ favorites.statusText }}</p>
        <dl class="fav-sync__facts">
          <div class="fav-sync__fact">
            <dt>待导出</dt>
            <dd :class="{ 'is-dirty': favorites.dirty }">{{ favorites.pendingCount }} 条</dd>
          </div>
          <div class="fav-sync__fact">
            <dt>上次导出</dt>
            <dd :title="lastExportExact">{{ lastExportRelative }}</dd>
          </div>
          <div class="fav-sync__fact">
            <dt>上次导出条数</dt>
            <dd>{{ favorites.lastExportedCount }} 条</dd>
          </div>
        </dl>
        <p class="fav-sync__note">
          {{ FAVORITES_LOCAL_ONLY_TEXT }} · 云同步本轮不做，导出 JSON 即为备份；导入的条目一律计为「待导出」。
        </p>
        <p v-if="favorites.error" class="fav-sync__error" role="alert">
          收藏读取失败：{{ favorites.error }}
        </p>
      </section>

      <!-- 备份与清理：导出 / 导入按钮位置与行为保持不变 -->
      <section class="fav-panel fav-tools" aria-label="收藏备份与清理">
        <div class="fav-tools__actions">
          <button class="btn btn--ghost" type="button" @click="exportJson">
            <svg class="ic" aria-hidden="true"><use href="#i-download" /></svg>导出 JSON
          </button>
          <button class="btn btn--ghost" type="button" @click="pickImport">
            <svg class="ic" aria-hidden="true"><use href="#i-upload" /></svg>导入 JSON
          </button>
          <button
            class="btn btn--ghost"
            type="button"
            :disabled="!favorites.count"
            @click="confirmClear = true"
          >
            <svg class="ic" aria-hidden="true"><use href="#i-trash" /></svg>清空收藏
          </button>
          <input
            ref="fileInput"
            class="sr-only"
            type="file"
            accept="application/json,.json"
            aria-label="选择收藏 JSON 文件"
            @change="onFileChange"
          />
        </div>
        <p class="fav-tools__note mono">
          占用 {{ fmtBytes(favorites.cachedBytes) }} / 配额 {{ fmtBytes(favorites.quotaBytes) }}
        </p>
      </section>

      <div class="stats fav-stats">
        <div class="stat">
          <span class="stat__num">{{ favorites.count }}</span>
          <span class="stat__label">收藏 / ITEMS</span>
        </div>
        <div class="stat">
          <span class="stat__num">{{ favorites.cachedCount }}</span>
          <span class="stat__label">缓存图片 / CACHED</span>
        </div>
        <div class="stat">
          <span class="stat__num">{{ fmtBytes(favorites.cachedBytes) }}</span>
          <span class="stat__label">占用 / USAGE</span>
        </div>
        <div class="stat">
          <span class="stat__num">{{ favorites.cachedPercent }}%</span>
          <span class="stat__label">配额占比 / QUOTA</span>
        </div>
      </div>

      <!-- 空态：虚线框 + 主 CTA（去画廊）与次 CTA（导入备份） -->
      <StateBlock
        v-if="!favorites.items.length"
        class="fav-state"
        eyebrow="ARCHIVE / 空"
        title="还没有收藏"
        text="在画廊点击照片右下角的心形，就能把作品留在这里；也可以把之前导出的 JSON 备份导进来。"
      >
        <RouterLink class="btn btn--accent" to="/gallery">去画廊看看</RouterLink>
        <button class="btn btn--ghost" type="button" @click="pickImport">导入 JSON 备份</button>
      </StateBlock>

      <StateBlock
        v-else-if="!visibleItems.length"
        class="fav-state"
        eyebrow="FILTER / 无匹配"
        :title="'没有匹配「' + localQuery + '」的收藏'"
        text="筛选只在已收藏的作品里找标题 / 作者 / 游戏 / 来源；清掉关键词即可看到全部收藏。"
      >
        <button class="btn btn--accent" type="button" @click="clearLocalSearch">清除筛选</button>
      </StateBlock>

      <div v-else id="favGrid" class="masonry masonry--fav">
        <PhotoCard
          v-for="(item, index) in visibleItems"
          :key="item.key"
          :src="favorites.displayUrl(item.url, item.provider, settings.imageMode)"
          :original-url="item.url"
          :title="item.title"
          :author="item.author"
          :author-avatar="item.author_avatar || ''"
          :provider="item.provider"
          :image-mode="settings.imageMode"
          :post-url="item.post_url"
          :no="pad3(index + 1)"
          :meta="providerLabel(item.provider) + ' · ' + fmtDateTime(item.created_at)"
          :enter-index="index"
          info
          mode="fav"
          @open="openFavorite(item.url)"
          @download="downloadFavorite(item.url, item.provider)"
          @favorite="removeFavorite(item.url)"
          @unfavorite="removeFavorite(item.url)"
        />
      </div>

      <!-- 页尾：长列表给内联回到顶部（全局 FAB 仍由 App.vue 提供） -->
      <div v-if="showBackTop" class="fav-tail">
        <p class="fav-tail__note">共 {{ visibleItems.length }} 件收藏</p>
        <button class="btn btn--ghost fav-tail__btn" type="button" @click="backToTop">
          <svg class="ic" aria-hidden="true" viewBox="0 0 24 24"><path d="M12 20V5m0 0-6.5 6.5M12 5l6.5 6.5" /></svg>
          回到顶部
        </button>
      </div>
    </template>

    <ConfirmDialog
      :open="confirmClear"
      title="清空收藏"
      :message="'将删除本机浏览器里的 ' + favorites.count + ' 条收藏与已缓存的图片，无法撤销。'"
      confirm-label="清空"
      @confirm="doClear"
      @cancel="confirmClear = false"
    />
  </div>
</template>

<style scoped>
/* ==========================================================================
   收藏页 · 方案 B 视觉（黄黑工业风 / 暗色为默认视觉）
   - 面板：非对称圆角 6px 20px + 硬描边 + --panel-shadow（实体面板质感）
   - 颜色 / 阴影 / 网点 / 动效全部走 tokens.css 变量，本文件不写死颜色
   - 空态：3px 虚线框 + 主次 CTA；长列表页尾给内联「回到顶部」
   - ui_check 依赖的既有 class 全保留：.page-head / .head-stat / .fav-tools /
     .fav-tools__actions / .fav-tools__note / .stats / .stat / .state / .masonry
   - 同时生效的选择器一律带 .fav-page 前缀（叠加 scoped 属性后优先级高过全局同名类）
   ========================================================================== */

.fav-page {
  min-width: 0;
  padding-bottom: var(--s6);
}

/* ---------------- 通用面板 ---------------- */

.fav-page .fav-panel {
  position: relative;
  margin-top: var(--s4);
  padding: 14px 16px 16px;
  background: var(--surface);
  border: var(--card-border-w) solid var(--line-card);
  border-left: 3px solid var(--accent);
  border-radius: var(--r-card-asym);
  box-shadow: var(--panel-shadow);
}

/* 上下文条与内容区对齐（ContextBar 自身不带上外边距） */
.fav-page .ctx-bar {
  margin-top: var(--s4);
}

/* ---------------- 本机筛选 ---------------- */

.fav-page .fav-search {
  display: flex;
  align-items: center;
  gap: var(--s2);
  margin-top: var(--s4);
  padding: 8px 10px 8px 12px;
  background: var(--surface);
  border: var(--card-border-w) solid var(--line-card);
  border-radius: var(--r-card-asym);
  box-shadow: var(--shadow-card);
}

.fav-page .fav-search > .ic {
  width: 16px;
  height: 16px;
  color: var(--muted);
}

.fav-page .fav-search__input {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 34px;
  padding: 0 var(--s1);
  border: 0;
  border-radius: var(--r1);
  background: transparent;
  font-family: var(--sans);
  font-size: var(--fs-meta);
  line-height: 1.4;
  color: var(--ink);
  -webkit-appearance: none;
  appearance: none;
}

.fav-page .fav-search__input::placeholder { color: var(--placeholder); }

.fav-page .fav-search__btn {
  flex: 0 0 auto;
  min-height: 34px;
  padding: 6px 12px;
  font-size: 12px;
}

/* ---------------- 同步状态（仅本地） ---------------- */

.fav-page .fav-sync {
  display: grid;
  gap: 8px;
}

.fav-page .fav-sync__eyebrow {
  margin: 0;
  font-family: var(--mono);
  font-size: var(--fs-label-sm);
  font-weight: 500;
  letter-spacing: .18em;
  text-transform: uppercase;
  color: var(--accent);
}

.fav-page .fav-sync__line {
  margin: 0;
  font-size: var(--fs-body);
  font-weight: 600;
  line-height: 1.4;
  color: var(--ink);
  overflow-wrap: anywhere;
}

.fav-page .fav-sync__facts {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 20px;
  margin: 0;
}

.fav-page .fav-sync__fact {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
}

.fav-page .fav-sync__fact dt {
  font-family: var(--mono);
  font-size: var(--fs-label);
  letter-spacing: .12em;
  color: var(--muted);
}

.fav-page .fav-sync__fact dd {
  margin: 0;
  font-family: var(--mono);
  font-size: var(--fs-meta);
  font-variant-numeric: tabular-nums;
  color: var(--ink-2);
}

/* 有待导出时用强调色提示（不是错误，不占用 danger） */
.fav-page .fav-sync__fact dd.is-dirty { color: var(--accent); }

.fav-page .fav-sync__note {
  margin: 0;
  font-size: var(--fs-meta);
  line-height: 1.55;
  color: var(--muted);
  overflow-wrap: anywhere;
}

.fav-page .fav-sync__error {
  margin: 0;
  font-size: var(--fs-meta);
  color: var(--danger);
}

/* ---------------- 备份 / 清理工具条 ---------------- */

.fav-page .fav-tools {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--s2) var(--s3);
  padding: 12px 14px;
}

.fav-page .fav-tools__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.fav-page .fav-tools__actions .btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 36px;
  padding: 7px 13px;
  font-size: 12px;
}

.fav-page .fav-tools__actions .btn .ic {
  width: 14px;
  height: 14px;
}

.fav-page .fav-tools__note {
  margin: 0;
  font-family: var(--mono);
  font-size: 11.5px;
  letter-spacing: .02em;
  color: var(--muted);
}

/* ---------------- 统计格 ---------------- */

.fav-page .fav-stats {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
  margin-top: var(--s4);
  border: 0;
}

.fav-page .fav-stats .stat {
  display: grid;
  gap: 4px;
  min-width: 0;
  padding: 12px 14px;
  background: var(--surface);
  border: var(--card-border-w) solid var(--line-card);
  border-left: 3px solid var(--accent);
  border-radius: var(--r-card-asym);
  box-shadow: var(--shadow-card);
}

.fav-page .fav-stats .stat__num {
  font-family: var(--mono);
  font-size: 19px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--ink);
}

.fav-page .fav-stats .stat__label {
  margin-top: 0;
  font-family: var(--sans);
  font-size: var(--fs-label);
  letter-spacing: .04em;
  color: var(--muted);
}

/* ---------------- 空态：虚线框 + CTA ---------------- */

.fav-page .fav-state {
  margin-top: var(--s4);
  padding: 56px 24px 48px;
  background: var(--surface);
  border: 3px dashed var(--line-strong);
  border-radius: var(--r-card-asym);
}

/* ---------------- 列表与页尾 ---------------- */

.fav-page .masonry--fav { margin-top: var(--s4); }

.fav-page .fav-tail {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--s2) var(--s3);
  margin-top: var(--s5);
  padding-top: var(--s4);
  border-top: 1px solid var(--line);
}

.fav-page .fav-tail__note {
  margin: 0;
  font-family: var(--mono);
  font-size: var(--fs-label);
  letter-spacing: .12em;
  color: var(--muted);
}

.fav-page .fav-tail__btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 36px;
  padding: 6px 14px;
  font-size: 12px;
}

.fav-page .fav-tail__btn .ic {
  width: 14px;
  height: 14px;
}

/* ---------------- 响应式（断点登记在 tokens.css §7：960 / 600） ---------------- */

@media (max-width: 960px) {
  .fav-page .fav-stats {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 720px) {
  /* 页头精简：标题小一号、统计并排、副标题截断（与画廊 / 设置同一套口径） */
  .fav-page .page-head { gap: 8px; padding-bottom: 8px; }
  .fav-page .page-head__title { font-size: 21px; line-height: 1.12; }
  .fav-page .page-head__eyebrow { margin-bottom: 3px; font-size: 9px; letter-spacing: .1em; }
  .fav-page .page-head__sub {
    margin-top: 3px;
    max-width: 24ch;
    font-size: 11px;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .fav-page .page-head__aside { gap: 10px; padding-bottom: 1px; }
  .fav-page .head-stat__num { font-size: 15px; }
  .fav-page .head-stat__label { margin-top: 1px; font-size: 8.5px; letter-spacing: .08em; }
}

@media (max-width: 600px) {
  /* 窄屏角回收：与卡片一致的 5px 16px */
  .fav-page .fav-panel,
  .fav-page .fav-search,
  .fav-page .fav-stats .stat,
  .fav-page .fav-state {
    border-radius: 5px 16px;
  }

  .fav-page .fav-panel {
    padding: 12px 12px 14px;
  }

  .fav-page .fav-search {
    padding: 8px 8px 8px 10px;
  }

  .fav-page .fav-search__btn {
    padding: 6px 10px;
  }

  .fav-page .fav-tools__actions {
    width: 100%;
    gap: 6px;
  }

  /* 三个按钮一行放得下：缩小内边距 / 字号 / 图标，文字强制单行（原先「导出 JSON」被挤成两行） */
  .fav-page .fav-tools__actions .btn {
    flex: 1 1 0;
    min-width: 0;
    gap: 4px;
    justify-content: center;
    min-height: 40px;
    padding: 7px 6px;
    font-size: 11px;
    letter-spacing: .04em;
    white-space: nowrap;
  }

  .fav-page .fav-tools__actions .btn .ic {
    width: 12px;
    height: 12px;
  }

  .fav-page .fav-tools__note {
    width: 100%;
  }

  /* 本机筛选条：按钮撑到 40px 命中区，输入框字号不低于 14px 防 iOS 聚焦放大 */
  .fav-page .fav-search__input { font-size: 14px; }
  .fav-page .fav-search__btn { min-height: 40px; padding: 6px 10px; }

  /* 同步状态事实行在 360px 折成两列，避免 3 个 fact 挤成一条 */
  .fav-page .fav-sync__facts { gap: 4px 14px; }
  .fav-page .fav-stats { gap: 8px; }
  .fav-page .fav-stats .stat { padding: 10px 10px; }
  .fav-page .fav-stats .stat__num { font-size: 17px; }

  .fav-page .fav-state {
    padding: 40px 16px 36px;
  }
}

/* 触屏按压反馈只给 coarse 指针；hover 一律留给鼠标设备（沿用全局 .btn 规则） */
@media (pointer: coarse) and (prefers-reduced-motion: no-preference) {
  .fav-page .fav-tools__actions .btn:active,
  .fav-page .fav-search__btn:active,
  .fav-page .fav-tail__btn:active {
    transform: scale(.96);
    transition: transform var(--dur-1) var(--ease-snappy);
  }
}

@media (prefers-reduced-motion: reduce) {
  .fav-page .fav-tools__actions .btn,
  .fav-page .fav-search__btn,
  .fav-page .fav-tail__btn {
    transition: none;
  }
}
</style>
