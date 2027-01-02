<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'

/**
 * ZoomLayer —— 全屏看图灯箱（z100，点大图进入）
 *
 * 参考站 .ik-lightbox-overlay 的最小可用版：计数器 / 左右张 / 保存原图 / 关闭。
 * 约束：
 *   - 只在本组件内做视觉与焦点，切帧与关闭交给壳（键盘 ←/→ 由 App 全局键位统一处理，
 *     Esc 由壳的 useDialogA11y 关闭回调先关灯箱、再关浮层）；
 *   - 只用 opacity / transform 动效，≤960 实底不用 backdrop-filter；
 *   - 打开时把焦点收到「关闭」，卸载时交还给浮层的关闭按钮（不把焦点丢回 body）。
 */
interface Props {
  /** 原图地址（imageUrlFor）：灯箱是「看原图」的入口，这里一定给原图 */
  src: string
  /** 预览档地址（stageUrlFor）：先顶上，原图到了再换上去；空 / 等于 src 时直接用原图 */
  previewSrc?: string
  alt?: string
  /** 计数器文案（003 / 020） */
  counter?: string
  /** 保存原图进行中 */
  busy?: boolean
  canDownload?: boolean
  postLink?: string
}

const props = withDefaults(defineProps<Props>(), {
  previewSrc: '',
  alt: '',
  counter: '—',
  busy: false,
  canDownload: true,
  postLink: ''
})

const emit = defineEmits<{
  (event: 'close'): void
  (event: 'prev'): void
  (event: 'next'): void
  (event: 'download'): void
}>()

const closeEl = ref<HTMLButtonElement | null>(null)

/**
 * 渐进式加载（2027-01 C1）：微博原图 3–7 MB、森空岛 4333×6500 / 1.8 MB，
 * 直接上原图要点开空白等好几秒。改成：预览档立刻显示 → 原图在后台下好再换上去。
 * 换图时 <img> 会保留上一帧直到新图解码完（不会闪白）。
 * 原图加载失败就留在预览档（不报错、不重试），下载 / 新窗口仍然拿原图地址。
 */
const fullReady = ref(false)
const hasPreview = computed(() => props.previewSrc !== '' && props.previewSrc !== props.src)
const shownSrc = computed(() => (hasPreview.value && !fullReady.value ? props.previewSrc : props.src))
const loadingFull = computed(() => hasPreview.value && !fullReady.value)
let ticket = 0
let unmounted = false

watch(
  () => [props.src, props.previewSrc] as const,
  ([src]) => {
    const mine = ++ticket
    fullReady.value = false
    // 没有预览档（其它 provider）→ 直接用原图，保持既有行为，不额外预取
    if (!src || !hasPreview.value) {
      fullReady.value = true
      return
    }
    const probe = new Image()
    probe.decoding = 'async'
    probe.onload = () => {
      if (!unmounted && mine === ticket) fullReady.value = true
    }
    probe.src = src
  },
  { immediate: true }
)

function onBackdrop(event: MouseEvent): void {
  if (event.target === event.currentTarget) emit('close')
}

onMounted(() => {
  void nextTick(() => closeEl.value?.focus({ preventScroll: true }))
})

onBeforeUnmount(() => {
  unmounted = true
  // 归还焦点：优先回浮层关闭按钮，保证不落到 body
  const host = document.getElementById('lbClose')
  host?.focus({ preventScroll: true })
})
</script>

<template>
  <div
    class="zoom"
    id="zoomLayer"
    role="dialog"
    aria-modal="true"
    aria-label="原图灯箱"
    @click="onBackdrop"
  >
    <header class="zoom__top">
      <p class="zoom__counter mono">{{ props.counter }}</p>
      <div class="zoom__tools">
        <button
          v-if="props.canDownload"
          class="zoom__btn"
          type="button"
          :disabled="props.busy"
          :aria-busy="props.busy ? 'true' : 'false'"
          @click.stop="emit('download')"
        >
          <svg class="ic" aria-hidden="true"><use href="#i-download" /></svg>
          <span>保存原图</span>
        </button>
        <a
          v-if="props.postLink"
          class="zoom__btn"
          :href="props.postLink"
          target="_blank"
          rel="noopener noreferrer"
          @click.stop
        >
          <svg class="ic" aria-hidden="true"><use href="#i-post" /></svg>
          <span>原帖</span>
        </a>
        <button
          ref="closeEl"
          class="zoom__btn zoom__btn--icon"
          type="button"
          aria-label="关闭灯箱（Esc）"
          @click.stop="emit('close')"
        >
          <svg class="ic" aria-hidden="true"><use href="#i-x" /></svg>
        </button>
      </div>
    </header>

    <img
      class="zoom__img"
      :src="shownSrc"
      :alt="props.alt"
      decoding="async"
      referrerpolicy="no-referrer"
      @click.stop
    />

    <button
      class="zoom__nav zoom__nav--prev"
      type="button"
      aria-label="上一张（←）"
      @click.stop="emit('prev')"
    >
      <svg class="ic" aria-hidden="true"><use href="#i-chevron-left" /></svg>
    </button>
    <button
      class="zoom__nav zoom__nav--next"
      type="button"
      aria-label="下一张（→）"
      @click.stop="emit('next')"
    >
      <svg class="ic" aria-hidden="true"><use href="#i-chevron-right" /></svg>
    </button>

    <!-- 原图还在载入（先显示预览档）：贴底部居中，不占顶栏的横向空间（390 宽顶栏已满） -->
    <p v-if="loadingFull" class="zoom__hint mono" role="status">原图载入中…</p>
  </div>
</template>

<style scoped>
.zoom {
  position: fixed;
  inset: 0;
  z-index: var(--z-lightbox);
  display: flex;
  flex-direction: column;
  /* 四边都让安全区（横屏刘海/底部手势条） */
  padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom)
    env(safe-area-inset-left);
  background: #050505;
  background-image: var(--hatch);
  color: #f5f2ea;
  /* 入场只动 opacity / transform */
  animation: zoom-in var(--dur-2) var(--ease-out) both;
}

@keyframes zoom-in {
  from { opacity: 0; }
  to { opacity: 1; }
}

.zoom__top {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 14px;
  background: rgba(0, 0, 0, 0.72);
  border-bottom: 1px solid rgba(255, 255, 255, 0.12);
}

.zoom__counter {
  margin: 0;
  font-size: 12px;
  letter-spacing: 0.12em;
  font-variant-numeric: tabular-nums;
  color: #d8fa00;
}

.zoom__hint {
  position: absolute;
  left: 50%;
  bottom: calc(10px + env(safe-area-inset-bottom));
  z-index: 3;
  margin: 0;
  padding: 4px 12px;
  border-radius: var(--r-chip);
  background: rgba(0, 0, 0, 0.62);
  border: 1px solid rgba(255, 255, 255, 0.16);
  font-size: 11px;
  letter-spacing: 0.1em;
  color: rgba(255, 255, 255, 0.78);
  white-space: nowrap;
  transform: translateX(-50%);
  pointer-events: none;
}

.zoom__tools {
  display: flex;
  align-items: center;
  gap: 8px;
}

.zoom__btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  min-height: 44px;
  padding: 0 14px;
  border-radius: var(--r-chip);
  border: 2px solid rgba(255, 255, 255, 0.3);
  background: #1a1a1a;
  color: #ffffff;
  font-family: var(--sans);
  font-size: 12.5px;
  text-decoration: none;
  transition: background var(--dur-2) var(--ease-out), border-color var(--dur-2) var(--ease-out);
}

.zoom__btn:disabled { opacity: 0.55; }
.zoom__btn .ic { width: 17px; height: 17px; }
.zoom__btn--icon { width: 44px; padding: 0; }

.zoom__img {
  flex: 1 1 auto;
  min-height: 0;
  width: 100%;
  height: 100%;
  object-fit: contain;
  padding: 8px 0;
  box-sizing: border-box;
  animation: zoom-img var(--dur-3) var(--ease-out) both;
}

@keyframes zoom-img {
  from { opacity: 0; transform: scale(0.97); }
  to { opacity: 1; transform: none; }
}

.zoom__nav {
  position: absolute;
  top: 50%;
  display: grid;
  place-items: center;
  width: 44px;
  height: 44px;
  border-radius: var(--r-chip);
  border: 2px solid rgba(255, 255, 255, 0.3);
  background: #1a1a1a;
  color: #ffffff;
  transform: translateY(-50%);
  transition: background var(--dur-2) var(--ease-out), border-color var(--dur-2) var(--ease-out);
}

.zoom__nav .ic { width: 20px; height: 20px; }
.zoom__nav--prev { left: 12px; }
.zoom__nav--next { right: 12px; }

@media (hover: hover) and (pointer: fine) {
  .zoom__btn:not(:disabled):hover,
  .zoom__nav:hover {
    border-color: var(--accent);
    background: #262626;
    color: var(--accent);
  }
}

@media (pointer: coarse) {
  .zoom__nav:active,
  .zoom__btn:not(:disabled):active { transform: scale(0.95); }
}

/* ≤960：实底禁用 blur，动效只保留极短的淡入 */
@media (max-width: 960px) {
  .zoom__top { padding: 8px 10px; }
  /* 移动端同样给左右切帧按钮（44×44 命中区，半透底不挡图）；全屏大图里没有别的切帧入口 */
  .zoom__nav {
    display: grid;
    width: 44px;
    height: 44px;
    background: rgba(0, 0, 0, 0.5);
    border-color: rgba(255, 255, 255, 0.28);
  }
  .zoom__nav--prev { left: 6px; }
  .zoom__nav--next { right: 6px; }
  .zoom__btn { padding: 0 12px; }
}
</style>
