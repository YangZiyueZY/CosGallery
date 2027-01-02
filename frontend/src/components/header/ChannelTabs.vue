<script setup lang="ts">
/**
 * ChannelTabs —— 频道 / 来源横向滚动 tabs + 滑动指示块（方案 B 黄黑工业风）
 *
 * 契约（GalleryView 按此 import 与传参，勿改名）：
 *   props : tabs[{ id, label, accent? }] / modelValue / ariaLabel?
 *   emits : update:modelValue
 *
 * 要点：
 *   - 根元素本身就是 role=tablist 的横向滚动容器（父级传的 id / class / style 直接落在
 *     滚动元素上，scrollLeft 可直接断言）；内容溢出时右侧 34px 渐隐（mask）。
 *     溢出判定只在尺寸 / 数据变化时算一次，滚动过程零样式改动，避免逐帧重绘 mask。
 *   - 指示块走 transform + width 过渡（will-change: transform, width），几何取自
 *     活动 tab 的 offsetLeft / offsetWidth；data-edge 处理首尾圆角被滚动容器裁切。
 *   - ≤960px 用伪元素把命中区撑到 44px（tab 本体 36px + 上下各 4px）。
 *   - 键盘：roving tabindex + 左右方向键 / Home / End 自动激活。
 */
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue'
import type { CSSProperties } from 'vue'
import { useCleanup } from '@/composables/useCleanup'

interface ChannelTabOption {
  /** 唯一键（来自 /api/meta，前端不硬编码） */
  id: string
  /** 用户可见名称 */
  label: string
  /** 可选频道色：指示块底色 + 光晕；缺失回落 --accent */
  accent?: string
}

/** start = 活动项在首位（左圆角被裁）；end = 末位；only = 只有一个 tab；mid = 中间 */
type PillEdge = 'start' | 'end' | 'only' | 'mid'

const props = withDefaults(
  defineProps<{
    tabs: ChannelTabOption[]
    modelValue: string
    ariaLabel?: string
  }>(),
  { ariaLabel: '频道切换' }
)

const emit = defineEmits<{ 'update:modelValue': [value: string] }>()

const cleanup = useCleanup()
const scrollEl = ref<HTMLElement | null>(null)
/** 指示块几何（像素，内容坐标；x 走 transform，不改 left 以免触发布局） */
const pill = reactive({ x: 0, w: 0 })
/** 首帧测量完成前不上过渡，避免挂载瞬间指示块从左上角滑过来 */
const ready = ref(false)
/** 内容溢出 → 启用右侧渐隐 */
const overflowing = ref(false)

const activeIndex = computed(() => props.tabs.findIndex((tab) => tab.id === props.modelValue))
/** 没有任何命中项时把第一项作为 Tab 键落点，避免整个 tablist 不可聚焦 */
const tabStopIndex = computed(() => (activeIndex.value >= 0 ? activeIndex.value : 0))
const activeAccent = computed(() => props.tabs[activeIndex.value]?.accent || 'var(--accent)')
const edge = computed<PillEdge>(() => {
  if (props.tabs.length <= 1) return 'only'
  if (activeIndex.value <= 0) return 'start'
  if (activeIndex.value === props.tabs.length - 1) return 'end'
  return 'mid'
})
const pillStyle = computed<CSSProperties>(() => ({
  '--pill-x': `${pill.x}px`,
  '--pill-w': `${pill.w}px`,
  '--pill-accent': activeAccent.value
}))

function tabElements(): HTMLButtonElement[] {
  const root = scrollEl.value
  if (!root) return []
  return Array.from(root.querySelectorAll<HTMLButtonElement>('.chan-tabs__tab'))
}

function measure(): void {
  const root = scrollEl.value
  if (!root) return
  overflowing.value = root.scrollWidth - root.clientWidth > 2
  const el = tabElements()[activeIndex.value]
  if (!el) {
    pill.w = 0
    return
  }
  pill.x = el.offsetLeft
  pill.w = el.offsetWidth
}

/** 键盘 / 外部切换后把活动项滚进可视区；已完整可见时什么都不做 */
function revealActive(): void {
  const root = scrollEl.value
  const el = tabElements()[activeIndex.value]
  if (!root || !el) return
  const left = el.offsetLeft
  const right = left + el.offsetWidth
  const viewLeft = root.scrollLeft
  const viewRight = viewLeft + root.clientWidth
  const margin = 12
  let target: number | null = null
  if (left - margin < viewLeft) target = Math.max(0, left - margin)
  else if (right + margin > viewRight) target = right - root.clientWidth + margin
  if (target === null) return
  const reduce =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  if (typeof root.scrollTo === 'function') root.scrollTo({ left: target, behavior: reduce ? 'auto' : 'smooth' })
  else root.scrollLeft = target
}

function select(id: string): void {
  if (id !== props.modelValue) emit('update:modelValue', id)
}

function onKeydown(event: KeyboardEvent, index: number): void {
  const count = props.tabs.length
  if (!count) return
  let next = index
  if (event.key === 'ArrowRight') next = index + 1
  else if (event.key === 'ArrowLeft') next = index - 1
  else if (event.key === 'Home') next = 0
  else if (event.key === 'End') next = count - 1
  else return
  event.preventDefault()
  next = Math.max(0, Math.min(count - 1, next))
  const target = props.tabs[next]
  if (!target) return
  tabElements()[next]?.focus()
  select(target.id)
}

async function syncLayout(): Promise<void> {
  await nextTick()
  measure()
  revealActive()
}

watch(
  () => props.modelValue,
  () => void syncLayout()
)
watch(
  // tab 集合 / 文案变化（换供应商 / 换游戏时整体替换）→ 重量一次
  () => props.tabs.map((tab) => `${tab.id}\u0001${tab.label}`).join('\u0001'),
  () => void syncLayout()
)

onMounted(() => {
  measure()
  // 首帧测量后再打开过渡，避免挂载瞬间指示块从 0 位移过来
  cleanup.raf(() => {
    measure()
    ready.value = true
  })
  if (typeof ResizeObserver !== 'undefined') {
    const observer = new ResizeObserver(() => measure())
    if (scrollEl.value) observer.observe(scrollEl.value)
    cleanup.observe(observer)
  }
})
</script>

<template>
  <div
    ref="scrollEl"
    class="chan-tabs"
    :class="{ 'is-ready': ready, 'is-overflowing': overflowing }"
    role="tablist"
    :aria-label="ariaLabel"
    aria-orientation="horizontal"
    data-channel-tabs
  >
    <span class="chan-tabs__pill" aria-hidden="true" :data-edge="edge" :style="pillStyle" />
    <button
      v-for="(tab, index) in tabs"
      :key="tab.id"
      type="button"
      role="tab"
      class="chan-tabs__tab"
      :class="{ 'is-active': index === activeIndex }"
      :aria-selected="index === activeIndex ? 'true' : 'false'"
      :tabindex="index === tabStopIndex ? 0 : -1"
      :data-tab-id="tab.id"
      @click="select(tab.id)"
      @keydown="onKeydown($event, index)"
    >
      {{ tab.label }}
    </button>
  </div>
</template>

<style scoped>
/* 根元素 = 横向滚动容器 = 指示块的定位上下文（position: relative） */
.chan-tabs {
  position: relative;
  display: flex;
  align-items: center;
  flex: 0 1 auto;
  gap: 4px;
  min-width: 0;
  max-width: 100%;
  padding: 4px 0;
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
  -webkit-overflow-scrolling: touch;
  overscroll-behavior-x: contain;
}

.chan-tabs::-webkit-scrollbar {
  display: none;
}

/* 右侧 34px 渐隐：只在溢出状态成立时挂上，滚动过程中不切换任何样式 */
.chan-tabs.is-overflowing {
  -webkit-mask-image: linear-gradient(90deg, #000 0, #000 calc(100% - 34px), transparent 100%);
  mask-image: linear-gradient(90deg, #000 0, #000 calc(100% - 34px), transparent 100%);
}

.chan-tabs__pill {
  position: absolute;
  left: 0;
  top: 50%;
  z-index: 0;
  width: var(--pill-w, 0px);
  height: 30px;
  margin-top: -15px;
  border-radius: var(--r-sm);
  background: var(--pill-accent, var(--accent));
  box-shadow: 0 0 0 2px var(--keyline), 0 0 12px -4px var(--pill-accent, var(--accent));
  transform: translate3d(var(--pill-x, 0px), 0, 0);
  will-change: transform, width;
  pointer-events: none;
  opacity: 0;
}

/* 首尾圆角被滚动容器裁切时贴平，避免出现「半个圆角」 */
.chan-tabs__pill[data-edge='start'] {
  border-top-left-radius: 0;
  border-bottom-left-radius: 0;
}

.chan-tabs__pill[data-edge='end'] {
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
}

.chan-tabs__pill[data-edge='only'] {
  border-radius: 0;
}

.chan-tabs.is-ready .chan-tabs__pill {
  opacity: 1;
  transition: transform var(--dur-slider) var(--ease-out), width var(--dur-slider) var(--ease-out);
}

.chan-tabs__tab {
  position: relative;
  z-index: 1;
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 36px;
  padding: 0 14px;
  border-radius: var(--r-sm);
  font-size: var(--fs-meta);
  font-weight: 600;
  letter-spacing: .04em;
  white-space: nowrap;
  color: var(--ink-2);
  transition: color var(--dur-2) var(--ease-out);
}

.chan-tabs__tab.is-active {
  color: var(--on-accent);
}

@media (hover: hover) and (pointer: fine) {
  .chan-tabs__tab:not(.is-active):hover {
    color: var(--ink);
    background: var(--accent-10);
  }
}

@media (pointer: coarse) and (prefers-reduced-motion: no-preference) {
  .chan-tabs__tab:active {
    transform: scale(.95);
    transition: transform var(--dur-1) var(--ease-snappy);
  }
}

/* ≤960px 触屏命中区补偿：36px 本体 + 上下各 4px 伪元素 = 44px */
@media (max-width: 960px) {
  .chan-tabs__tab::after {
    content: '';
    position: absolute;
    left: 0;
    right: 0;
    top: -4px;
    bottom: -4px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .chan-tabs.is-ready .chan-tabs__pill,
  .chan-tabs__tab {
    transition: none;
  }
}
</style>
