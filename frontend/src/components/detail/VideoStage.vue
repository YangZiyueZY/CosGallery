<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useCleanup } from '@/composables/useCleanup'

/**
 * VideoStage —— 视频舞台（自研 HUD + 懒加载 hls.js）
 *
 * 从旧 LightboxPane.vue 的 1–443 段整体迁出，行为逐条保留：
 *   - 直链 mp4 直接给 <video>；m3u8 优先原生 HLS，否则懒加载 hls.js（带代次校验，丢弃过期的在途结果）；
 *   - destroyHls() 与卸载/切源成对出现，绝不留住上一段缓冲；
 *   - HUD：无操作 3s 变 is-idle；进度只写 transform:scaleX()（--played / --buffered），不动 width；
 *   - 键盘：空格/K 播放暂停、←/→ 快进快退 5s、M 静音、F 全屏；焦点在交互控件上时不抢键；
 *   - 焦点不在本组件时也只在「浮层打开 + 有直链 + 未失败」时接管键盘（与 App 的全局 ←/→ 不冲突）。
 */
interface Props {
  /** 浮层是否打开（false 时停播并卸载直链） */
  active: boolean
  /** 播放直链（mp4 / m3u8，或 /api/video?... 中转地址）；空串 = 还在加载 */
  src: string
  /** 封面图（imageMode 解析后的地址） */
  poster: string
  /** 详情还在拉 / 直链未到 */
  loading: boolean
  /** 无法内嵌播放（详情失败 / 无直链 / 播放报错） */
  failed: boolean
  /** 原帖链接（失败兜底外链；空串只给文案） */
  postLink: string
  /** 计数器文案（003 / 020） */
  counter: string
  /** 标题（给 video 的 aria-label 与空态说明用） */
  title: string
}

const props = defineProps<Props>()

const emit = defineEmits<{
  (event: 'prev'): void
  (event: 'next'): void
  (event: 'close'): void
  (event: 'end'): void
  (event: 'error'): void
  (event: 'duration', seconds: number): void
}>()

const cleanup = useCleanup()
const videoEl = ref<HTMLVideoElement | null>(null)
const playerEl = ref<HTMLDivElement | null>(null)
const progressEl = ref<HTMLDivElement | null>(null)
const volumeEl = ref<HTMLDivElement | null>(null)

/* ------------------------------------------------------------------ */
/* HLS 懒加载（代次校验 + 销毁成对）                                    */
/* ------------------------------------------------------------------ */
interface HlsLike {
  destroy(): void
  loadSource(url: string): void
  attachMedia(el: HTMLVideoElement): void
  on(event: string, callback: (event: string, data: { fatal?: boolean }) => void): void
}

let hlsPlayer: HlsLike | null = null
let attachSeq = 0

/** 只有转码出 HLS 的视频帖会给 m3u8（约两成），Chrome 需要 hls.js 才能播 */
const isHlsSource = computed(() => /\.m3u8(?:$|\?)/i.test(props.src))

/** 播放并吞掉自动播放被拦的 rejection（个别老 WebView / 测试环境 play() 不返回 Promise） */
function safePlay(el: HTMLVideoElement): void {
  try {
    const result = el.play() as Promise<void> | undefined
    if (result && typeof result.catch === 'function') void result.catch(() => undefined)
  } catch {
    /* 自动播放被拦：保留播放按钮，用户再点一次即可 */
  }
}

function destroyHls(): void {
  const player = hlsPlayer
  hlsPlayer = null
  if (!player) return
  try {
    player.destroy()
  } catch {
    /* 已销毁 / 未初始化完成，忽略 */
  }
}

/** 按直链类型挂播放源：mp4 直接给 video，m3u8 优先原生 HLS，否则懒加载 hls.js */
async function attachVideoSource(): Promise<void> {
  const token = ++attachSeq
  const el = videoEl.value
  const url = props.src
  if (!el || !url || !props.active) return
  destroyHls()
  if (!isHlsSource.value) {
    el.src = url
    safePlay(el)
    return
  }
  if (el.canPlayType('application/vnd.apple.mpegurl')) {
    el.src = url
    safePlay(el)
    return
  }
  try {
    const { default: Hls } = await import('hls.js')
    // 在途懒加载期间切帧 / 关浮层 / 换源：代次、url 或元素任一不匹配则直接丢弃
    if (token !== attachSeq || props.src !== url || videoEl.value !== el || !props.active) return
    if (!Hls.isSupported()) {
      el.src = url
      return
    }
    destroyHls()
    const player = new Hls({ enableWorker: true }) as unknown as HlsLike
    if (token !== attachSeq || props.src !== url || videoEl.value !== el) {
      try {
        player.destroy()
      } catch {
        /* 忽略 */
      }
      return
    }
    hlsPlayer = player
    player.on(Hls.Events.ERROR, (_event, data) => {
      if (data?.fatal) {
        destroyHls()
        emit('error')
      }
    })
    player.on(Hls.Events.MANIFEST_PARSED, () => {
      if (token !== attachSeq || props.src !== url) return
      if (el) safePlay(el)
    })
    player.loadSource(url)
    player.attachMedia(el)
  } catch {
    if (token === attachSeq && props.src === url) emit('error')
  }
}

watch(
  [() => props.src, videoEl, () => props.active],
  () => {
    void nextTick(attachVideoSource)
  },
  { flush: 'post' }
)

/* ------------------------------------------------------------------ */
/* 自绘播放器状态                                                      */
/* ------------------------------------------------------------------ */
const playing = ref(false)
const ended = ref(false)
const buffering = ref(false)
const currentTime = ref(0)
const duration = ref(0)
const bufferedEnd = ref(0)
const muted = ref(false)
const volume = ref(1)
const scrubbing = ref(false)
const scrubTime = ref(0)
const controlsVisible = ref(true)
const isFullscreen = ref(false)
const rate = ref(1)

/** 倍速档位：循环切换（0.75 → 1 → 1.25 → 1.5 → 2） */
const RATE_STEPS: readonly number[] = [0.75, 1, 1.25, 1.5, 2]

let hideTimer = 0

const displayTime = computed(() => (scrubbing.value ? scrubTime.value : currentTime.value))
const progressRatio = computed(() => {
  const total = duration.value
  if (!Number.isFinite(total) || total <= 0) return 0
  return Math.min(1, Math.max(0, displayTime.value / total))
})
const bufferedRatio = computed(() => {
  const total = duration.value
  if (!Number.isFinite(total) || total <= 0) return 0
  return Math.min(1, Math.max(0, bufferedEnd.value / total))
})
const volumeRatio = computed(() => (muted.value ? 0 : Math.min(1, Math.max(0, volume.value))))
const timeLabel = computed(() => formatTime(displayTime.value))
const durationLabel = computed(() => formatTime(duration.value))
const progressAria = computed(() => Math.round(displayTime.value) + ' 秒，共 ' + Math.round(duration.value) + ' 秒')
const progressPercent = computed(() => (progressRatio.value * 100).toFixed(2) + '%')
const bufferedPercent = computed(() => (bufferedRatio.value * 100).toFixed(2) + '%')
const volumePercent = computed(() => (volumeRatio.value * 100).toFixed(2) + '%')
const volumeLabel = computed(() => (muted.value || volume.value === 0 ? '取消静音（M）' : '静音（M）'))
const rateLabel = computed(() => {
  const value = rate.value
  return (Number.isInteger(value) ? String(value) : String(value.toFixed(2).replace(/0$/, ''))) + 'x'
})

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/** 秒 -> mm:ss（超过一小时带 h:mm:ss） */
function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '00:00'
  const total = Math.floor(seconds)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const rest = total % 60
  return hours > 0 ? hours + ':' + pad2(minutes) + ':' + pad2(rest) : pad2(minutes) + ':' + pad2(rest)
}

function clearHideTimer(): void {
  if (hideTimer) {
    cleanup.clearTimeout(hideTimer)
    hideTimer = 0
  }
}

/** 任意用户活动：显示 HUD 并重置 3s idle 计时（只在播放中且未拖动时倒计时） */
function revealControls(): void {
  controlsVisible.value = true
  clearHideTimer()
  if (playing.value && !scrubbing.value) {
    hideTimer = cleanup.timeout(() => {
      hideTimer = 0
      if (playing.value && !scrubbing.value) controlsVisible.value = false
    }, 3000)
  }
}

function hideControlsSoon(): void {
  if (playing.value && !scrubbing.value) controlsVisible.value = false
}

async function togglePlay(): Promise<void> {
  const el = videoEl.value
  if (!el || props.failed) return
  revealControls()
  if (el.paused) {
    if (el.ended || ended.value) el.currentTime = 0
    ended.value = false
    try {
      await el.play()
    } catch {
      /* 自动播放被拦：保留播放按钮，用户再点一次即可 */
    }
  } else {
    el.pause()
  }
}

function toggleMute(): void {
  const el = videoEl.value
  if (!el) return
  el.muted = !el.muted
  revealControls()
}

function cycleRate(): void {
  const el = videoEl.value
  const index = RATE_STEPS.indexOf(rate.value)
  const next = RATE_STEPS[(index + 1) % RATE_STEPS.length]
  rate.value = next
  if (el) el.playbackRate = next
  revealControls()
}

function toggleFullscreen(): void {
  const target = playerEl.value
  if (!target) return
  if (document.fullscreenElement) {
    void document.exitFullscreen().catch(() => undefined)
  } else {
    void target.requestFullscreen?.().catch(() => undefined)
  }
}

function onFullscreenChange(): void {
  isFullscreen.value = Boolean(document.fullscreenElement)
  if (isFullscreen.value) revealControls()
}

/** 指针在轨道上的比例（0~1），同时处理触摸拖拽 */
function ratioOf(event: PointerEvent, el: HTMLElement | null): number {
  if (!el) return 0
  const rect = el.getBoundingClientRect()
  if (rect.width <= 0) return 0
  return Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width))
}

function onScrubStart(event: PointerEvent): void {
  if (!duration.value) return
  scrubbing.value = true
  scrubTime.value = ratioOf(event, progressEl.value) * duration.value
  ;(event.currentTarget as HTMLElement | null)?.setPointerCapture?.(event.pointerId)
  revealControls()
}

function onScrubMove(event: PointerEvent): void {
  if (!scrubbing.value) return
  scrubTime.value = ratioOf(event, progressEl.value) * duration.value
}

function onScrubEnd(): void {
  if (!scrubbing.value) return
  const target = scrubTime.value
  scrubbing.value = false
  const el = videoEl.value
  if (el && Number.isFinite(target)) {
    try {
      el.currentTime = target
    } catch {
      /* 直播流 / 流未就绪时忽略 */
    }
  }
  currentTime.value = target
  revealControls()
}

function seekBy(delta: number): void {
  const el = videoEl.value
  if (!el) return
  const total = Number.isFinite(el.duration) ? el.duration : duration.value
  if (!Number.isFinite(total) || total <= 0) return
  const next = Math.min(total, Math.max(0, el.currentTime + delta))
  el.currentTime = next
  currentTime.value = next
  revealControls()
}

function onProgressKeydown(event: KeyboardEvent): void {
  if (event.key === 'ArrowLeft') {
    event.preventDefault()
    event.stopPropagation()
    seekBy(-5)
  } else if (event.key === 'ArrowRight') {
    event.preventDefault()
    event.stopPropagation()
    seekBy(5)
  } else if (event.key === 'Home') {
    event.preventDefault()
    seekBy(-duration.value)
  } else if (event.key === 'End') {
    event.preventDefault()
    seekBy(duration.value)
  }
}

function onVolumeStart(event: PointerEvent): void {
  const el = videoEl.value
  if (!el) return
  const next = ratioOf(event, volumeEl.value)
  el.volume = next
  el.muted = next === 0
  ;(event.currentTarget as HTMLElement | null)?.setPointerCapture?.(event.pointerId)
}

function onVolumeMove(event: PointerEvent): void {
  const el = videoEl.value
  if (!el || !volumeEl.value) return
  if ((event.buttons & 1) === 0) return
  el.volume = ratioOf(event, volumeEl.value)
  el.muted = el.volume === 0
}

function onVolumeKeydown(event: KeyboardEvent): void {
  const el = videoEl.value
  if (!el) return
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    event.preventDefault()
    event.stopPropagation()
    const delta = event.key === 'ArrowLeft' ? -0.1 : 0.1
    el.volume = Math.min(1, Math.max(0, el.volume + delta))
    el.muted = el.volume === 0
  }
}

function syncDuration(seconds: number): void {
  duration.value = seconds
  emit('duration', seconds)
}

function onLoadedMetadata(): void {
  const el = videoEl.value
  if (!el) return
  syncDuration(Number.isFinite(el.duration) ? el.duration : 0)
  volume.value = el.volume
  muted.value = el.muted
  if (el.playbackRate) rate.value = el.playbackRate
  bufferedEnd.value = el.buffered.length ? el.buffered.end(el.buffered.length - 1) : 0
}

function onDurationChange(): void {
  const el = videoEl.value
  if (!el) return
  syncDuration(Number.isFinite(el.duration) ? el.duration : 0)
}

function onTimeUpdate(): void {
  if (scrubbing.value) return
  const el = videoEl.value
  if (!el) return
  currentTime.value = el.currentTime
}

function onProgress(): void {
  const el = videoEl.value
  if (!el || !el.buffered.length) return
  bufferedEnd.value = el.buffered.end(el.buffered.length - 1)
}

function onPlay(): void {
  playing.value = true
  ended.value = false
  buffering.value = false
  revealControls()
}

function onPause(): void {
  playing.value = false
  buffering.value = false
  controlsVisible.value = true
  clearHideTimer()
}

function onWaiting(): void {
  buffering.value = true
}

function onPlaying(): void {
  buffering.value = false
  playing.value = true
}

function onEnded(): void {
  playing.value = false
  ended.value = true
  controlsVisible.value = true
  clearHideTimer()
  emit('end')
}

function onVolumeChange(): void {
  const el = videoEl.value
  if (!el) return
  volume.value = el.volume
  muted.value = el.muted
}

function onVideoError(): void {
  emit('error')
}

/** 视频帧下接管键盘：空格播放/暂停、←/→ 快退快进、M 静音、F 全屏；焦点在交互控件上时不抢键 */
function onPlayerKeydown(event: KeyboardEvent): void {
  if (!props.active || !props.src || props.failed) return
  const target = event.target as Element | null
  if (
    target &&
    typeof target.closest === 'function' &&
    target.closest('button, a, input, textarea, select, [contenteditable="true"], [role="slider"]')
  ) {
    return
  }
  if (event.metaKey || event.ctrlKey || event.altKey) return
  if (event.key === ' ' || event.key === 'k' || event.key === 'K') {
    event.preventDefault()
    event.stopImmediatePropagation()
    void togglePlay()
  } else if (event.key === 'ArrowLeft') {
    event.preventDefault()
    event.stopImmediatePropagation()
    seekBy(-5)
  } else if (event.key === 'ArrowRight') {
    event.preventDefault()
    event.stopImmediatePropagation()
    seekBy(5)
  } else if (event.key === 'm' || event.key === 'M') {
    event.preventDefault()
    toggleMute()
  } else if (event.key === 'f' || event.key === 'F') {
    event.preventDefault()
    toggleFullscreen()
  }
}

/** 点在播放器 / 箭头 / 计数器以外的舞台空白处 = 关闭浮层（沿用旧行为） */
function onStageClick(event: MouseEvent): void {
  const target = event.target as HTMLElement | null
  if (!target) return
  if (target.closest('video, button, a, .lb__player, .lb__counter')) return
  emit('close')
}

/** 停播并卸载直链（切帧 / 关浮层 / 卸载时调用，避免旧视频继续播） */
function stopVideo(): void {
  attachSeq += 1
  destroyHls()
  const el = videoEl.value
  if (el) {
    el.pause()
    el.removeAttribute('src')
    el.load()
  }
  playing.value = false
  ended.value = false
  buffering.value = false
  currentTime.value = 0
  duration.value = 0
  bufferedEnd.value = 0
  scrubbing.value = false
  controlsVisible.value = true
  clearHideTimer()
  emit('duration', 0)
}

watch(
  () => props.active,
  (active, was) => {
    if (was && !active) stopVideo()
  }
)

onMounted(() => {
  cleanup.on(window, 'keydown', onPlayerKeydown as EventListener)
  cleanup.on(document, 'fullscreenchange', onFullscreenChange as EventListener)
})

onBeforeUnmount(() => {
  stopVideo()
  if (typeof document !== 'undefined' && document.fullscreenElement) {
    void document.exitFullscreen().catch(() => undefined)
  }
})
</script>

<template>
  <div class="lb__stage" id="lbStage" @click="onStageClick">
    <button
      class="lb__nav lb__nav--prev"
      id="lbPrev"
      type="button"
      aria-label="上一张（←）"
      @click.stop="emit('prev')"
    >
      <svg class="ic" aria-hidden="true"><use href="#i-chevron-left" /></svg>
    </button>

    <figure class="lb__figure">
      <div
        v-if="props.src"
        ref="playerEl"
        class="lb__player"
        :class="{ 'is-idle': !controlsVisible, 'is-fullscreen': isFullscreen }"
        @pointermove="revealControls"
        @pointerleave="hideControlsSoon"
        @focusin="revealControls"
      >
        <video
          ref="videoEl"
          class="lb__video"
          id="lbVideo"
          playsinline
          autoplay
          preload="metadata"
          referrerpolicy="no-referrer"
          :poster="props.poster"
          :aria-label="props.title ? '视频：' + props.title : '视频'"
          @click="togglePlay"
          @error="onVideoError"
          @loadedmetadata="onLoadedMetadata"
          @durationchange="onDurationChange"
          @timeupdate="onTimeUpdate"
          @progress="onProgress"
          @play="onPlay"
          @pause="onPause"
          @waiting="onWaiting"
          @playing="onPlaying"
          @ended="onEnded"
          @volumechange="onVolumeChange"
        />
        <button
          v-show="!playing || buffering"
          class="lbv__big"
          type="button"
          :aria-label="ended ? '重播' : playing ? '暂停' : '播放'"
          @click="togglePlay"
        >
          <span v-if="buffering" class="lbv__spinner" aria-hidden="true"></span>
          <svg v-else class="ic" aria-hidden="true"><use href="#i-play" /></svg>
        </button>

        <div class="lbv__ui" id="videoHud" :class="{ 'is-hidden': !controlsVisible }">
          <div
            ref="progressEl"
            class="lbv__scrub"
            role="slider"
            tabindex="0"
            aria-label="播放进度"
            aria-valuemin="0"
            :aria-valuemax="Math.round(duration)"
            :aria-valuenow="Math.round(displayTime)"
            :aria-valuetext="progressAria"
            :style="{ '--played': progressPercent, '--buffered': bufferedPercent }"
            @pointerdown="onScrubStart"
            @pointermove="onScrubMove"
            @pointerup="onScrubEnd"
            @pointercancel="onScrubEnd"
            @keydown="onProgressKeydown"
          >
            <span class="lbv__scrub-track">
              <span class="lbv__scrub-buffered"></span>
              <span class="lbv__scrub-played"></span>
              <span class="lbv__scrub-handle"></span>
            </span>
          </div>
          <div class="lbv__row">
            <button
              class="lbv__btn"
              type="button"
              :aria-label="playing ? '暂停（空格）' : '播放（空格）'"
              @click="togglePlay"
            >
              <svg class="ic" aria-hidden="true"><use :href="playing ? '#i-pause' : '#i-play'" /></svg>
            </button>
            <span class="lbv__time">
              <b>{{ timeLabel }}</b>
              <span class="lbv__time-sep">/</span>
              {{ durationLabel }}
            </span>
            <span class="lbv__spacer"></span>
            <span class="lbv__tag mono">视频</span>
            <button class="lbv__btn" id="videoRate" type="button" aria-label="倍速" @click="cycleRate">
              <span class="lbv__rate mono">{{ rateLabel }}</span>
            </button>
            <div class="lbv__volume">
              <button class="lbv__btn" type="button" :aria-label="volumeLabel" @click="toggleMute">
                <svg class="ic" aria-hidden="true">
                  <use :href="muted || volume === 0 ? '#i-volume-x' : '#i-volume'" />
                </svg>
              </button>
              <div
                ref="volumeEl"
                class="lbv__vol"
                role="slider"
                tabindex="0"
                aria-label="音量"
                aria-valuemin="0"
                aria-valuemax="100"
                :aria-valuenow="Math.round(volumeRatio * 100)"
                :style="{ '--vol': volumePercent }"
                @pointerdown="onVolumeStart"
                @pointermove="onVolumeMove"
                @keydown="onVolumeKeydown"
              >
                <span class="lbv__vol-track"><span class="lbv__vol-played"></span></span>
              </div>
            </div>
            <button
              class="lbv__btn"
              type="button"
              :aria-label="isFullscreen ? '退出全屏（F）' : '全屏（F）'"
              @click="toggleFullscreen"
            >
              <svg class="ic" aria-hidden="true">
                <use :href="isFullscreen ? '#i-contract' : '#i-expand'" />
              </svg>
            </button>
          </div>
        </div>
      </div>

      <img
        v-else
        class="lb__video-cover"
        :src="props.poster || undefined"
        :alt="props.title || ''"
        decoding="async"
        referrerpolicy="no-referrer"
      />

      <p v-if="props.loading && !props.src && !props.failed" class="lb__loading mono" role="status">
        视频加载中…
      </p>
      <p v-if="props.failed" class="lb__video-note mono" role="status">
        <a v-if="props.postLink" :href="props.postLink" target="_blank" rel="noopener noreferrer">
          视频无法内嵌播放，打开原帖
        </a>
        <span v-else>视频无法内嵌播放</span>
      </p>
    </figure>

    <button
      class="lb__nav lb__nav--next"
      id="lbNext"
      type="button"
      aria-label="下一张（→）"
      @click.stop="emit('next')"
    >
      <svg class="ic" aria-hidden="true"><use href="#i-chevron-right" /></svg>
    </button>
    <p class="lb__counter mono" id="lbCounter">{{ props.counter }}</p>
  </div>
</template>

<style scoped>
/* 舞台外壳与 PhotoStage 对齐（同样保留 #lbStage 契约） */
.lb__stage {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  display: grid;
  place-items: center;
  padding: 16px 64px;
  overflow: hidden;
  background: var(--photo-bg);
  touch-action: none;
  overscroll-behavior: contain;
}

.lb__figure {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  min-height: 0;
  margin: 0;
}

/* 未拿到直链时的封面占位（contain + 压暗，避免误以为是可播画面） */
.lb__video-cover {
  display: block;
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  border-radius: 4px;
  opacity: 0.72;
}

.lb__video-note,
.lb__loading {
  position: absolute;
  left: 50%;
  top: 50%;
  margin: 0;
  transform: translate(-50%, -50%);
  padding: 6px 12px;
  border-radius: var(--r-chip);
  background: var(--badge-bg);
  border: 1px solid var(--badge-line);
  font-size: 11px;
  letter-spacing: 0.1em;
  color: var(--badge-ink);
  white-space: nowrap;
}

.lb__video-note a {
  color: var(--accent-ink);
  text-decoration: underline;
}

.lb__nav {
  position: absolute;
  top: 50%;
  z-index: 2;
  display: grid;
  place-items: center;
  width: 44px;
  height: 44px;
  border-radius: var(--r-chip);
  color: var(--ink);
  background: var(--surface-3);
  border: 2px solid var(--line-strong);
  transform: translateY(-50%);
  transition: background var(--dur-2) var(--ease-out), border-color var(--dur-2) var(--ease-out);
}

.lb__nav .ic { width: 20px; height: 20px; }

/* 倍速按钮：等宽数字，切换档位时宽度不跳 */
.lbv__rate {
  font-size: 11px;
  letter-spacing: 0.04em;
  font-variant-numeric: tabular-nums;
}
.lb__nav--prev { left: 14px; }
.lb__nav--next { right: 14px; }

.lb__counter {
  position: absolute;
  left: 16px;
  bottom: 12px;
  z-index: 2;
  margin: 0;
  padding: 3px 10px;
  border-radius: var(--r-chip);
  font-size: 11px;
  letter-spacing: 0.12em;
  font-variant-numeric: tabular-nums;
  color: var(--badge-ink);
  background: var(--badge-bg);
  border: 1px solid var(--badge-line);
}

@media (hover: hover) and (pointer: fine) {
  .lb__nav:hover {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--on-accent);
  }
}

@media (max-width: 960px) {
  .lb__stage {
    padding: 8px 8px 48px;
    background: var(--room-bg);
  }

  .lb__nav { width: 40px; height: 40px; background: var(--surface-2); }
  .lb__nav--prev { left: 4px; }
  .lb__nav--next { right: 4px; }
  .lb__counter { left: 10px; bottom: 8px; }
}
</style>