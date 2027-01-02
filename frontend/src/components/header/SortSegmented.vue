<script setup lang="ts">
/**
 * SortSegmented —— 排序分段控件（热门 / 最新），斜切滑块
 *
 * 契约（GalleryView 按此 import 与传参，勿改名）：
 *   props : options[{ id, label }] / modelValue / ariaLabel?
 *   emits : update:modelValue
 *
 * 只放「热门 / 最新」这类少量项（日 / 周 / 月榜不是排序，留在来源行）；
 * 选项全部来自 /api/meta，组件内不硬编码任何项。
 * 滑块用 transform + width 过渡（--dur-sheet），skewX(var(--skew-slider)) 做斜切；
 * 容器 overflow: hidden 负责裁掉斜切后的尖角。
 */
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue'
import type { CSSProperties } from 'vue'
import { useCleanup } from '@/composables/useCleanup'

interface SortOption {
  id: string
  label: string
}

const props = withDefaults(
  defineProps<{
    options: SortOption[]
    modelValue: string
    ariaLabel?: string
  }>(),
  { ariaLabel: '排序方式' }
)

const emit = defineEmits<{ 'update:modelValue': [value: string] }>()

const cleanup = useCleanup()
const rootEl = ref<HTMLElement | null>(null)
const pill = reactive({ x: 0, w: 0 })
const ready = ref(false)

const activeIndex = computed(() => props.options.findIndex((option) => option.id === props.modelValue))
const pillStyle = computed<CSSProperties>(() => ({
  '--pill-x': `${pill.x}px`,
  '--pill-w': `${pill.w}px`
}))

function optionElements(): HTMLButtonElement[] {
  const root = rootEl.value
  if (!root) return []
  return Array.from(root.querySelectorAll<HTMLButtonElement>('.sort-seg__btn'))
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

function select(id: string): void {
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
watch(
  () => props.options.map((option) => `${option.id}\u0001${option.label}`).join('\u0001'),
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
    class="sort-seg"
    :class="{ 'is-ready': ready }"
    role="group"
    :aria-label="ariaLabel"
    data-sort-seg
  >
    <span class="sort-seg__pill" aria-hidden="true" :style="pillStyle" />
    <button
      v-for="(option, index) in options"
      :key="option.id"
      type="button"
      class="sort-seg__btn"
      :class="{ 'is-active': index === activeIndex }"
      :aria-pressed="index === activeIndex ? 'true' : 'false'"
      :data-sort-id="option.id"
      @click="select(option.id)"
    >
      {{ option.label }}
    </button>
  </div>
</template>

<style scoped>
.sort-seg {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  /* 裁掉斜切滑块的尖角；同时让内外圆角一致 */
  overflow: hidden;
  background: var(--chip-bg);
  border: 1px solid var(--line-strong);
  border-radius: var(--r1);
  box-shadow: inset 1px 1px 0 var(--bevel-top);
}

.sort-seg__pill {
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

.sort-seg.is-ready .sort-seg__pill {
  opacity: 1;
  transition: transform var(--dur-sheet) var(--ease-out), width var(--dur-sheet) var(--ease-out);
}

.sort-seg__btn {
  position: relative;
  z-index: 1;
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 32px;
  padding: 0 14px;
  font-size: var(--fs-label);
  font-weight: 600;
  letter-spacing: .08em;
  white-space: nowrap;
  color: var(--ink-2);
  transition: color var(--dur-2) var(--ease-out);
}

.sort-seg__btn.is-active {
  color: var(--on-accent);
}

@media (hover: hover) and (pointer: fine) {
  .sort-seg__btn:not(.is-active):hover {
    color: var(--ink);
  }
}

@media (pointer: coarse) and (prefers-reduced-motion: no-preference) {
  .sort-seg__btn:active {
    transform: scale(.95);
    transition: transform var(--dur-1) var(--ease-snappy);
  }
}

/* ≤960px 触屏命中区补偿：36px 本体 + 上下各 4px 伪元素 = 44px */
@media (max-width: 960px) {
  .sort-seg__btn {
    min-height: 36px;
  }

  .sort-seg__btn::after {
    content: '';
    position: absolute;
    left: 0;
    right: 0;
    top: -4px;
    bottom: -4px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .sort-seg.is-ready .sort-seg__pill,
  .sort-seg__btn {
    transition: none;
  }
}
</style>
