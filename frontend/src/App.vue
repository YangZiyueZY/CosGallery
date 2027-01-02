<script setup lang="ts">
import { defineAsyncComponent, onMounted, ref, watch } from 'vue'
import { RouterView, useRoute } from 'vue-router'
import IconSprite from '@/components/IconSprite.vue'
import MastheadBar from '@/components/MastheadBar.vue'
import DrawerNav from '@/components/DrawerNav.vue'
// 详情浮层按需加载：首屏 entry 只含壳层 + 画廊，浮层（含 detail/* 子组件）单独成 chunk，
// 首屏空闲后预取并挂载（见下方 warmLightbox）。挂载后保持常驻，关闭只 inert，语义与改造前一致。
const LightboxPane = defineAsyncComponent(() => import('@/components/LightboxPane.vue'))
import ToastHost from '@/components/ToastHost.vue'
import MorphLayer from '@/components/MorphLayer.vue'
// 本地性能浮层同样按需：默认关闭时连 chunk 都不下（见下面 perfOverlayOn）
const PerfOverlay = defineAsyncComponent(() => import('@/components/PerfOverlay.vue'))
import { fetchHealth } from '@/api'
import { perfOverlayEnabled } from '@/lib/perfOverlay'
import { useCleanup } from '@/composables/useCleanup'
import { useFavoritesStore } from '@/stores/favorites'
import { useGalleryStore } from '@/stores/gallery'
import { useViewerStore } from '@/stores/viewer'
import { useSettingsStore } from '@/stores/settings'

/**
 * App.vue —— 壳层编排（方案 B）：主题同步 / 健康检查 / 全局键位 / 浮层编排 /
 * 页头滚动隐藏（监听挂在 .scroll-area 上，passive:true，rAF 合帧）/ 返回顶部 FAB / 装饰层。
 *
 * 滚动模型（D2 已拍板）：保持 .scroll-area 为唯一滚动容器，不改成 window 滚动。
 *   - 页头仍是 .app 这个 flex 列的固定项，不写 position:sticky；
 *   - .scroll-area 上移一个页头高度（负 margin-top）并留出等量内边距，页头因此「压在内容之上」；
 *   - 页头收起只做一次 transform，不改变布局高度，所以内容不会跳（CLS = 0）。
 * 页头实测高度由 ResizeObserver 写进 --masthead-live-h（没量到之前用令牌 --masthead-h 兜底）。
 */
const route = useRoute()

/* ---------------- 本地性能浮层（默认关） ---------------- */
// flag 表 perfOverlay = true（?flags=perfOverlay / ?flags=all / localStorage）或 ?perf=1 才挂；
// 都没有时 PerfOverlay 组件不创建 → 没有 observer、没有定时器、没有 rAF。
const perfOverlayOn = perfOverlayEnabled()

const viewer = useViewerStore()
const gallery = useGalleryStore()
const favorites = useFavoritesStore()
const settings = useSettingsStore()
const cleanup = useCleanup()

/* ---------------- 详情浮层：首屏不加载，空闲后再挂载 ---------------- */
/** 是否已挂载 <LightboxPane />：空闲预取完成后置 true；若用户抢先打开详情也立刻置 true */
const lightboxReady = ref(false)

function warmLightbox(): void {
  lightboxReady.value = true
}

watch(
  () => viewer.open,
  (open) => {
    if (open) warmLightbox()
  }
)

/* ---------------- 主题：写 html[data-theme] 并同步 theme-color ---------------- */
watch(
  () => settings.theme,
  (theme) => {
    const mode = theme === 'dark' ? 'dark' : 'light'
    document.documentElement.dataset.theme = mode
    // index.html 里的两条 theme-color 带 media 属性（按系统配色挑），这里统一写成当前主题色，
    // 保证「应用内切主题」和浏览器地址栏颜色一致（暗 #000000 / 亮 #F5F1EA）
    const color = mode === 'dark' ? '#000000' : '#F5F1EA'
    document.querySelectorAll('meta[name="theme-color"]').forEach((meta) => meta.setAttribute('content', color))
  },
  { immediate: true }
)

/* ---------------- 抽屉 / 详情浮层 ---------------- */
const drawerOpen = ref(false)

/* ---------------- 健康检查 ---------------- */
const statusTone = ref<'pending' | 'ok' | 'down'>('pending')
const statusText = ref('连接中')
const version = ref('v1.0.0')

async function checkHealth(): Promise<void> {
  try {
    const health = await fetchHealth()
    statusTone.value = health.status === 'ok' ? 'ok' : 'down'
    statusText.value = health.status === 'ok' ? '服务正常' : '服务异常'
    version.value = `v${health.version}`
  } catch {
    statusTone.value = 'down'
    statusText.value = '服务离线'
  }
}

/* ---------------- 页头滚动隐藏 + 返回顶部 ---------------- */
/** 向下累计 ≥24px：收起页头 */
const HEAD_HIDE_DOWN = 24
/** 向上累计 ≥28px：展开页头 */
const HEAD_SHOW_UP = 28
/** 距顶 ≤48px：一律展开（回到顶部立刻可见） */
const HEAD_TOP_GUARD = 48
/** 返回顶部 FAB 出现阈值 */
const FAB_THRESHOLD = 520

const appEl = ref<HTMLElement | null>(null)
const scrollArea = ref<HTMLElement | null>(null)
const scrolled = ref(false)
const collapsed = ref(false)
const showFab = ref(false)

let headerEl: HTMLElement | null = null
let resizeObserver: ResizeObserver | null = null
let rafId = 0
let lastY = 0
let downAccum = 0
let upAccum = 0
/** 焦点在页头内（例如搜索框聚焦）时强制展开，避免边输入边收起 */
let headerFocused = false

/** 把页头实测高度写进 --masthead-live-h（.scroll-area 的负上边距与顶部内边距都用它） */
function syncHeaderHeight(): void {
  if (!appEl.value || !headerEl) return
  const height = Math.round(headerEl.getBoundingClientRect().height)
  if (height > 0) appEl.value.style.setProperty('--masthead-live-h', `${height}px`)
}

/** 真正的滚动处理：一次读取 scrollTop，按累计位移决定是否收起页头 */
function handleScroll(): void {
  const el = scrollArea.value
  if (!el) return
  const y = el.scrollTop
  const delta = y - lastY
  lastY = y

  scrolled.value = y > 16
  showFab.value = y > FAB_THRESHOLD

  if (y <= HEAD_TOP_GUARD || headerFocused) {
    downAccum = 0
    upAccum = 0
    collapsed.value = false
    return
  }
  if (delta > 0) {
    downAccum += delta
    upAccum = 0
    if (!collapsed.value && downAccum >= HEAD_HIDE_DOWN) {
      collapsed.value = true
      downAccum = 0
    }
  } else if (delta < 0) {
    upAccum += -delta
    downAccum = 0
    if (collapsed.value && upAccum >= HEAD_SHOW_UP) {
      collapsed.value = false
      upAccum = 0
    }
  }
}

/** scroll 事件 → rAF 合帧（一帧最多一次读取 + 一次状态写入） */
function onScrollEvent(): void {
  if (rafId) return
  rafId = cleanup.raf(() => {
    rafId = 0
    handleScroll()
  })
}

function onFocusIn(event: FocusEvent): void {
  const target = event.target
  headerFocused = target instanceof Element && !!target.closest('.masthead')
  if (headerFocused && collapsed.value) {
    collapsed.value = false
    downAccum = 0
  }
}

function onFocusOut(event: FocusEvent): void {
  const next = event.relatedTarget
  headerFocused = next instanceof Element && !!next.closest('.masthead')
}

/** 返回顶部：尊重 prefers-reduced-motion（直接跳，不做平滑滚动） */
function backToTop(): void {
  const el = scrollArea.value
  if (!el) return
  const reduce = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  el.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' })
}

/* ---------------- 页头快捷操作 ---------------- */
function refreshFeed(): void {
  // 刷新必须带 refresh: true，否则 90s 内会命中 client 的内存缓存（页面数据不会真的更新）
  void gallery.reload({ refresh: true })
}

/**
 * 自动连播：状态源是 settings.autoplay（由设置页任务新增）。
 * 灰度期该字段可能还不存在：用鸭子类型读写——存在就 save（持久化），不存在只改本地 ref，
 * 不新增存储键、不改 SettingsState 类型。
 */
const autoplay = ref(false)

function syncAutoplay(): void {
  const raw = (settings as unknown as { autoplay?: unknown }).autoplay
  autoplay.value = raw === true
}

function toggleAutoplay(): void {
  const next = !autoplay.value
  autoplay.value = next
  const store = settings as unknown as {
    autoplay?: unknown
    save?: (patch: Record<string, unknown>) => boolean
  }
  if (typeof store.autoplay === 'boolean' && typeof store.save === 'function') {
    store.save({ autoplay: next })
  }
}

watch(() => (settings as unknown as { autoplay?: unknown }).autoplay, syncAutoplay, { immediate: true })

/* ---------------- 全局键位 ---------------- */
function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    if (viewer.open) {
      viewer.close()
      return
    }
    if (drawerOpen.value) drawerOpen.value = false
    return
  }
  if (!viewer.open) return
  // 视频播放源已就绪时 LightboxPane 会拦截 ←/→ 快退/快进并 stopImmediatePropagation；
  // 只有未就绪 / 播放失败 / 非视频时才走到这里切换帧
  if (event.key === 'ArrowRight') {
    event.preventDefault()
    viewer.step(1)
  } else if (event.key === 'ArrowLeft') {
    event.preventDefault()
    viewer.step(-1)
  }
}

watch(
  () => route.fullPath,
  () => {
    drawerOpen.value = false
    viewer.close()
  }
)

onMounted(() => {
  void checkHealth()
  // 首屏空闲后再挂载详情浮层：把 LightboxPane + detail/* 的下载/求值挪出关键路径。
  // 之后每次打开都与改造前完全一致（组件已常驻，open 只是切 is-open / inert）。
  if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(warmLightbox, { timeout: 1500 })
  } else {
    window.setTimeout(warmLightbox, 600)
  }
  cleanup.interval(() => void checkHealth(), 60_000)
  void favorites.load().catch(() => undefined)
  void gallery.ensureMeta()
  cleanup.on(window, 'keydown', onKeydown as EventListener)
  cleanup.on(document, 'focusin', onFocusIn as EventListener)
  cleanup.on(document, 'focusout', onFocusOut as EventListener)

  const area = scrollArea.value
  headerEl = document.getElementById('masthead')
  if (area) {
    lastY = area.scrollTop
    cleanup.on(area, 'scroll', onScrollEvent, { passive: true })
  }
  syncHeaderHeight()
  if (headerEl && typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(syncHeaderHeight)
    resizeObserver.observe(headerEl)
    cleanup.observe(resizeObserver)
  }
  cleanup.on(window, 'resize', syncHeaderHeight)
})
</script>

<template>
  <IconSprite />

  <!-- 装饰层（纸纹扫描线 + 光斑）不再是独立 DOM/合成层，直接画在 .app 的 background 上，见样式区注释 -->

  <div ref="appEl" class="app">
    <MastheadBar
      :status-text="statusText"
      :status-tone="statusTone"
      :drawer-open="drawerOpen"
      :collapsed="collapsed"
      :scrolled="scrolled"
      :favorites-count="favorites.count"
      :autoplay="autoplay"
      @menu="drawerOpen = !drawerOpen"
      @refresh="refreshFeed"
      @toggle-autoplay="toggleAutoplay"
    >
      <!-- 第二行挂载点：频道 tabs + 排序分段由页面 Teleport 进来；空的时候整行不占高度 -->
      <template #sub>
        <div class="mh-sub__slot" id="mastheadSub" />
      </template>
    </MastheadBar>

    <div
      ref="scrollArea"
      class="scroll-area"
      id="scrollArea"
      :class="{ 'is-locked': viewer.open || drawerOpen }"
    >
      <main
        class="page"
        id="page"
        tabindex="-1"
        :class="'page--' + String(route.name || 'gallery')"
      >
        <RouterView />
      </main>

      <footer class="site-foot">
        <div class="site-foot__inner">
          <p class="site-foot__copy">
            COS 档案 · 多源 Cos 画廊 <span class="mono">{{ version }}</span>
          </p>
          <p class="site-foot__note">
            图像版权归原作者所有 · 数据来自米游社 / 森空岛 / 库街区 / QQ 频道 / 微博 / Bilibili / HoYoLAB 公开接口
          </p>
          <p class="site-foot__hint mono">← → 切换 · ESC 关闭 · 点击作品查看大图</p>
        </div>
      </footer>
    </div>

    <!-- 返回顶部 FAB：44px，滚动超过 520px 才出现（z45，恒在浮层之下） -->
    <button
      class="fab-top"
      id="backToTop"
      type="button"
      aria-label="返回顶部"
      title="返回顶部"
      :class="{ 'is-visible': showFab }"
      :tabindex="showFab ? 0 : -1"
      @click="backToTop"
    >
      <svg class="ic" aria-hidden="true" viewBox="0 0 24 24">
        <path d="M12 20V5m0 0-6.5 6.5M12 5l6.5 6.5" />
      </svg>
    </button>
  </div>

  <DrawerNav
    :open="drawerOpen"
    :status-text="statusText"
    :version="version"
    :status-tone="statusTone"
    @close="drawerOpen = false"
    @navigate="drawerOpen = false"
  />
  <ToastHost />
  <LightboxPane v-if="lightboxReady" />
  <!-- 一镜到底飞行层（z130）：全站只挂一次，ghost 由 lib/morph.ts 建好后 append 进来 -->
  <MorphLayer />
  <!-- 本地性能浮层（z140）：默认不挂，诊断时用 ?perf=1 或 ?flags=perfOverlay 打开 -->
  <PerfOverlay v-if="perfOverlayOn" :route="String(route.fullPath)" />
</template>

<style scoped>
/* ---------- 壳层：保持 .scroll-area 为唯一滚动容器 ---------- */
.app {
  /*
   * 装饰层（纸纹 + 光斑）直接作为 .app 自己的 background，不再用 position:fixed 的
   * .bg-layer 独立元素：那样会多出 1 个 1440x900 的独立合成层（compositingReasons =
   * Viewport + OverflowScrolling，drawsContent=true），软件合成下每帧多 blend 1.3M 像素。
   * .app 是 height:100dvh 的 flex 列、自身不滚动（滚动只发生在 .scroll-area 里），
   * 所以画在 .app 背景上与画在 fixed 全屏层上视觉等价（纸纹/光斑都不随内容滚动）。
   * 底色仍交给 html / body（.app 保持透明），主题令牌不变：--hatch / --accent-10。
   * 层序：background-image 里**第一个在最上层** → 光斑在上、纸纹在下，
   * 与原先 DOM 里 grain 在前、orbs 在后的叠放顺序一致。
   */
  background-color: transparent;
  background-image:
    radial-gradient(46% 36% at 6% -6%, var(--accent-10), transparent 68%),
    radial-gradient(40% 34% at 102% 4%, var(--accent-10), transparent 70%),
    var(--hatch);
}

/* 旧噪点层停用：纸纹已由 .app 的 background-image 承担 */
.app::after { content: none; }

/*
 * 页头是 flex 固定项（不是 sticky）：这里把滚动容器上移一个页头高度、
 * 顶部留等量内边距，页头就压在内容之上；页头收起时内容自然顶上去，无空缝也不跳版。
 */
.scroll-area {
  margin-top: calc(-1 * var(--masthead-live-h, var(--masthead-h)));
  padding-top: var(--masthead-live-h, var(--masthead-h));
  /* 锚点 / 聚焦滚动时给页头留位：聚焦的元素不会被压在上方页头下面（页头高度随持仓同步） */
  scroll-padding-top: calc(var(--masthead-live-h, var(--masthead-h)) + 12px);
}

/* 第二行挂载点：没人 Teleport 进来时是空的 → 不占高度 */
.mh-sub__slot { display: none; }
.mh-sub__slot:not(:empty) {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  padding: 2px 0 8px;
}

@media (max-width: 720px) {
  .mh-sub__slot:not(:empty) { padding: 0 0 6px; }
}

/* ---------- 返回顶部 FAB ---------- */
.fab-top {
  position: fixed;
  /* FAB 同时避让底部 Home 指示条与横屏刘海（安全区） */
  right: calc(clamp(14px, 2.6vw, 30px) + env(safe-area-inset-right));
  bottom: calc(22px + env(safe-area-inset-bottom));
  z-index: var(--z-fab);
  display: grid;
  place-items: center;
  width: 44px;
  height: 44px;
  border-radius: 50%;
  border: 2.5px solid var(--accent);
  background: var(--surface-2);
  color: var(--accent-ink);
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transform: scale(.82);
  transition: opacity var(--dur-3) var(--ease-out), transform var(--dur-3) var(--ease-out),
    visibility 0s linear var(--dur-3);
}

.fab-top.is-visible {
  opacity: 1;
  visibility: visible;
  pointer-events: auto;
  transform: none;
  transition: opacity var(--dur-3) var(--ease-out), transform var(--dur-3) var(--ease-out),
    visibility 0s linear 0s;
}

.fab-top .ic { width: 20px; height: 20px; }

@media (hover: hover) and (pointer: fine) {
  .fab-top.is-visible:hover { background: var(--accent); color: var(--on-accent); }
}

@media (pointer: coarse) and (prefers-reduced-motion: no-preference) {
  .fab-top:active { transform: scale(.94); }
}
</style>
