<script setup lang="ts">
/**
 * MediaSegmented —— 内容（媒体）类型筛选：全部 / 图文 / 视频
 *
 * 契约（GalleryView 按此 import 与传参，勿改名）：
 *   props : modelValue('all' | 'image' | 'video') / ariaLabel?
 *   emits : update:modelValue
 *
 * 与 SortSegmented 同排（header 第二行 channel-row）。取值是固定枚举，
 * 不是 /api/meta 的可选配置；图标全部来自内联精灵 IconSprite。
 */
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue'
import type { CSSProperties } from 'vue'
import { useCleanup } from '@/composables/useCleanup'

type MediaValue = 'all' | 'image' | 'video'

interface MediaOption {
  id: MediaValue
  label: string
  icon: string
}

const MEDIA_OPTIONS: readonly MediaOption[] = [
  { id: 'all', label: '全部', icon: 'i-grid' },
  { id: 'image', label: '图文', icon: 'i-image' },
  { id: 'video', label: '视频', icon: 'i-play' }
]

const props = withDefaults(
  defineProps<{
    modelValue: MediaValue
    ariaLabel?: string
  }>(),
  { ariaLabel: '内容类型筛选' }
)

const emit = defineEmits<{ 'update:modelValue': [value: MediaValue] }>()

const cleanup = useCleanup()
const rootEl = ref<HTMLElement | null>(null)
const pill = reactive({ x: 0, w: 0 })
const ready = ref(false)

const activeIndex = computed(() => MEDIA_OPTIONS.findIndex((option) => option.id === props.modelValue))
const pillStyle = computed<CSSProperties>(() => ({
  '--pill-x': `${pill.x}px`,
  '--pill-w': `${pill.w}px`
}))

function optionElements(): HTMLButtonElement[] {
  const root = rootEl.value
  if (!root) return []
  return Array.from(root.querySelectorAll<HTMLButtonElement>('.media-seg__btn'))
}

function measure(): void {
  const el = optionElements()[activeIndex.value]
  if (!el) {
    pill.w = 0
    return
  }
  pill.x = el.offsetLeft
  pill.w = el.offsetWidth
}

function select(id: MediaValue): void {
  if (id !== props.modelValue) emit('update:modelValue', id)
}

async function syncLayout(): Promise<void> {
  await nextTick()
  measure()
}

watch(
  () => props.modelValue,
  () => void syncLayout()
)

onMounted(() => {
  measure()
  // 首帧测量后再打开过渡，避免挂载瞬间滑块从最左侧滑进来
  cleanup.raf(() => {
    measure()
    ready.value = true
  })
  if (typeof ResizeObserver !== 'undefined') {
    const observer = new ResizeObserver(() => measure())
    if (rootEl.value) observer.observe(rootEl.value)
    cleanup.observe(observer)
  }
})
</script>

<template>
  <div
    ref="rootEl"
    class="media-seg"
    :class="{ 'is-ready': ready }"
    role="group"
    :aria-label="ariaLabel"
    data-media-seg
  >
    <span class="media-seg__pill" aria-hidden="true" :style="pillStyle" />
    <button
      v-for="(option, index) in MEDIA_OPTIONS"
      :key="option.id"
      type="button"
      class="media-seg__btn"
      :class="{ 'is-active': index === activeIndex }"
      :aria-pressed="index === activeIndex ? 'true' : 'false'"
      :data-media-id="option.id"
      @click="select(option.id)"
    >
      <svg class="ic" aria-hidden="true" focusable="false"><use :href="`#${option.icon}`" /></svg>
      <span>{{ option.label }}</span>
    </button>
  </div>
</template>

<style scoped>
.media-seg {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  overflow: hidden;
  background: var(--chip-bg);
  border: 1px solid var(--line-strong);
  border-radius: var(--r1);
  box-shadow: inset 1px 1px 0 var(--bevel-top);
}

.media-seg__pill {
  position: absolute;
  left: 0;
  top: 3px;
  bottom: 3px;
  z-index: 0;
  width: var(--pill-w, 0px);
  background: var(--accent);
  border-radius: 2px;
  transform: translate3d(var(--pill-x, 0px), 0, 0) skewX(var(--skew-slider));
  will-change: transform, width;
  pointer-events: none;
  opacity: 0;
}

.media-seg.is-ready .media-seg__pill {
  opacity: 1;
  transition: transform var(--dur-sheet) var(--ease-out), width var(--dur-sheet) var(--ease-out);
}

.media-seg__btn {
  position: relative;
  z-index: 1;
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-height: 32px;
  padding: 0 12px;
  font-size: var(--fs-label);
  font-weight: 600;
  letter-spacing: .08em;
  white-space: nowrap;
  color: var(--ink-2);
  transition: color var(--dur-2) var(--ease-out);
}

.media-seg__btn .ic {
  width: 13px;
  height: 13px;
}

.media-seg__btn.is-active {
  color: var(--on-accent);
}

@media (hover: hover) and (pointer: fine) {
  .media-seg__btn:not(.is-active):hover {
    color: var(--ink);
  }
}

@media (pointer: coarse) and (prefers-reduced-motion: no-preference) {
  .media-seg__btn:active {
    transform: scale(.95);
    transition: transform var(--dur-1) var(--ease-snappy);
  }
}

/* ≤960px 触屏命中区补偿：36px 本体 + 上下各 4px 伪元素 = 44px */
@media (max-width: 960px) {
  .media-seg__btn {
    min-height: 36px;
  }

  .media-seg__btn::after {
    content: '';
    position: absolute;
    left: 0;
    right: 0;
    top: -4px;
    bottom: -4px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .media-seg.is-ready .media-seg__pill,
  .media-seg__btn {
    transition: none;
  }
}
</style>
