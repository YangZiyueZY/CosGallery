<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { apiUrl, fetchPost } from '@/api'
import { imageUrlFor, thumbUrlFor } from '@/api/client'
import type { PostDetailResponse } from '@/api'
import type { ViewerItem } from '@/stores/viewer'
import { useFavoritesStore } from '@/stores/favorites'
import { useSettingsStore } from '@/stores/settings'
import { useToastStore } from '@/stores/toast'
import { useViewerStore } from '@/stores/viewer'
import { downloadImage } from '@/lib/download'
import { safeHttpUrl } from '@/lib/url'
import { useDialogA11y } from '@/lib/dialog'

const viewer = useViewerStore()
const settings = useSettingsStore()
const favorites = useFavoritesStore()
const toast = useToastStore()

const broken = ref(false)
const busy = ref(false)

/** 视频帧：详情里拿到的直链（mp4 或 m3u8）；空串 = 还没拿到 / 上游解析失败 */
const videoSrc = ref('')
const videoLoading = ref(false)
const videoFailed = ref(false)
const videoEl = ref<HTMLVideoElement | null>(null)
let videoController: AbortController | null = null

/** 视频直链必须经本站 /api/video 中转的 provider（上游要求 Referer / 拒绝跨源直连） */
const VIDEO_RELAY_PROVIDERS: ReadonlySet<string> = new Set(['qq', 'weibo'])

/** 只有转码出 HLS 的视频帖会给 m3u8（约两成），Chrome 需要 hls.js 才能播 */
const isHls = computed(() => /\.m3u8(?:$|\?)/i.test(videoSrc.value))

interface HlsLike {
  destroy(): void
  loadSource(url: string): void
  attachMedia(el: HTMLVideoElement): void
  on(event: string, callback: (event: string, data: { fatal?: boolean }) => void): void
}
let hlsPlayer: HlsLike | null = null
let attachSeq = 0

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

/** 按直链类型挂播放源：mp4 直接给 <video>，m3u8 优先原生 HLS，否则懒加载 hls.js */
async function attachVideoSource(): Promise<void> {
  const token = ++attachSeq
  const el = videoEl.value
  const url = videoSrc.value
  if (!el || !url) return
  destroyHls()
  if (!isHls.value) {
    el.src = url
    void el.play().catch(() => undefined)
    return
  }
  if (el.canPlayType('application/vnd.apple.mpegurl')) {
    el.src = url
    void el.play().catch(() => undefined)
    return
  }
  try {
    const { default: Hls } = await import('hls.js')
    // 在途懒加载期间切帧 / 关灯箱 / 换源：代次、url 或元素任一不匹配则直接丢弃
    if (token !== attachSeq || videoSrc.value !== url || videoEl.value !== el) return
    if (!Hls.isSupported()) {
      el.src = url
      return
    }
    destroyHls()
    const player = new Hls({ enableWorker: true }) as unknown as HlsLike
    if (token !== attachSeq || videoSrc.value !== url || videoEl.value !== el) {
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
        onVideoError()
      }
    })
    player.on(Hls.Events.MANIFEST_PARSED, () => {
      if (token !== attachSeq || videoSrc.value !== url) return
      if (el) void el.play().catch(() => undefined)
    })
    player.loadSource(url)
    player.attachMedia(el)
  } catch {
    if (token === attachSeq && videoSrc.value === url) onVideoError()
  }
}

watch([videoSrc, videoEl], () => {
  void nextTick(attachVideoSource)
}, { flush: 'post' })

// ---------------------------------------------------------------------------
// 自绘播放器：不依赖浏览器默认 controls，外观跟站点「纸 / 墨 / 等宽标签」一致
// ---------------------------------------------------------------------------
const playerEl = ref<HTMLDivElement | null>(null)
const progressEl = ref<HTMLDivElement | null>(null)
const volumeEl = ref<HTMLDivElement | null>(null)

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
const progressAria = computed(() => `${Math.round(displayTime.value)} 秒，共 ${Math.round(duration.value)} 秒`)
const progressPercent = computed(() => `${(progressRatio.value * 100).toFixed(2)}%`)
const bufferedPercent = computed(() => `${(bufferedRatio.value * 100).toFixed(2)}%`)
const volumePercent = computed(() => `${(volumeRatio.value * 100).toFixed(2)}%`)
const volumeLabel = computed(() => (muted.value || volume.value === 0 ? '取消静音（M）' : '静音（M）'))
const metaLabel = computed(() => {
  const target = item.value
  if (!target) return '—'
  const bits: string[] = []
  if (target.author) bits.push(target.author)
  if (isVideo.value) {
    bits.push('视频')
    if (duration.value > 0) bits.push(formatTime(duration.value))
  } else {
    bits.push(`第 ${target.index} / ${target.total} 张`)
  }
  return bits.join(' · ')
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
  return hours > 0 ? `${hours}:${pad2(minutes)}:${pad2(rest)}` : `${pad2(minutes)}:${pad2(rest)}`
}

function revealControls(): void {
  controlsVisible.value = true
  window.clearTimeout(hideTimer)
  if (playing.value && !scrubbing.value) {
    hideTimer = window.setTimeout(() => {
      if (playing.value && !scrubbing.value) controlsVisible.value = false
    }, 2400)
  }
}

function hideControlsSoon(): void {
  if (playing.value && !scrubbing.value) controlsVisible.value = false
}

async function togglePlay(): Promise<void> {
  const el = videoEl.value
  if (!el || videoFailed.value) return
  revealControls()
  if (el.paused) {
    if (el.ended || ended.value) {
      el.currentTime = 0
    }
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

function toggleFullscreen(): void {
  const target = playerEl.value
  if (!target) return
  if (document.fullscreenElement) {
    void document.exitFullscreen().catch(() => undefined)
  } else {
    void target.requestFullscreen?.().catch(() => undefined)
  }
}

function syncFullscreen(): void {
  isFullscreen.value = Boolean(document.fullscreenElement)
}

function onFullscreenChange(): void {
  syncFullscreen()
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

function onLoadedMetadata(): void {
  const el = videoEl.value
  if (!el) return
  duration.value = Number.isFinite(el.duration) ? el.duration : 0
  volume.value = el.volume
  muted.value = el.muted
  bufferedEnd.value = el.buffered.length ? el.buffered.end(el.buffered.length - 1) : 0
}

function onDurationChange(): void {
  const el = videoEl.value
  if (!el) return
  duration.value = Number.isFinite(el.duration) ? el.duration : 0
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
  window.clearTimeout(hideTimer)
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
}

function onVolumeChange(): void {
  const el = videoEl.value
  if (!el) return
  volume.value = el.volume
  muted.value = el.muted
}

/** 视频帧下接管键盘：空格播放/暂停、←/→ 快退快进、M 静音、F 全屏；焦点在交互控件上时不抢键 */
function onPlayerKeydown(event: KeyboardEvent): void {
  if (!viewer.open || !isVideo.value || !videoSrc.value || videoFailed.value) return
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

onMounted(() => {
  window.addEventListener('keydown', onPlayerKeydown)
  document.addEventListener('fullscreenchange', onFullscreenChange)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onPlayerKeydown)
  document.removeEventListener('fullscreenchange', onFullscreenChange)
  if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined)
})

const item = computed(() => viewer.current)
const imgSrc = computed(() =>
  item.value ? imageUrlFor(item.value.url, item.value.provider, settings.imageMode) : ''
)
const faved = computed(() => (item.value ? favorites.has(item.value.url) : false))
/** 视频帖的封面帧：feed 里 video_id 非空（老接口没有该字段 → 一律按图片处理） */
const isVideo = computed(() => Boolean(item.value?.video_id))
/** 帧标识：切帧 / 换帖 / 开关灯箱都会变，用它驱动视频请求的建立与中止 */
const frameKey = computed(() => {
  const current = item.value
  if (!current) return ''
  return [current.provider, current.post_id, current.video_id ?? '', current.url].join('|')
})

watch(imgSrc, () => {
  broken.value = false
})

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** 详情里取播放直链：优先 detail.video.url，其次 content 里的 video 块 */
function pickVideoUrl(detail: PostDetailResponse): string {
  const direct = asText(detail.video?.url)
  if (direct) return direct
  for (const block of detail.content ?? []) {
    if (block.type === 'video') {
      const url = asText(block.url)
      if (url) return url
    }
  }
  return ''
}

/** 中止在途请求并清空播放源（切帧 / 关闭灯箱 / 卸载时调用，避免旧视频继续播） */
function stopVideo(): void {
  attachSeq += 1
  videoController?.abort()
  videoController = null
  destroyHls()
  const el = videoEl.value
  if (el) {
    el.pause()
    el.removeAttribute('src')
    el.load()
  }
  videoSrc.value = ''
  videoLoading.value = false
  videoFailed.value = false
  playing.value = false
  ended.value = false
  buffering.value = false
  currentTime.value = 0
  duration.value = 0
  bufferedEnd.value = 0
  scrubbing.value = false
  controlsVisible.value = true
  window.clearTimeout(hideTimer)
}

/** 懒加载详情取直链：先显示封面 + 「视频加载中…」，拿到 url 再切到 <video> */
async function loadVideo(target: ViewerItem): Promise<void> {
  videoController?.abort()
  const controller = new AbortController()
  videoController = controller
  videoSrc.value = ''
  videoFailed.value = false
  videoLoading.value = true
  try {
    const detail = await fetchPost(target.post_id, target.provider, controller.signal)
    if (controller.signal.aborted) return
    const url = pickVideoUrl(detail)
    if (url) {
      // QQ 视频 CDN 对第三方 Referer/跨源直连返回 404；微博 f.video.weibocdn.com 必须带
      // Referer: https://weibo.com/ 且无 ACAO。两者都走本站 /api/video 去 Referer + Range 流式中转。
      videoSrc.value = VIDEO_RELAY_PROVIDERS.has(target.provider)
        ? apiUrl('/api/video', { url })
        : url
    }
    else videoFailed.value = true
  } catch (cause) {
    if (controller.signal.aborted) return
    if (cause instanceof DOMException && cause.name === 'AbortError') return
    videoFailed.value = true
  } finally {
    if (videoController === controller) videoLoading.value = false
  }
}

/** 直链 403 / 断流等：退回封面图，并给出打开原帖的提示 */
function onVideoError(): void {
  videoSrc.value = ''
  videoFailed.value = true
  videoLoading.value = false
}

watch(
  frameKey,
  () => {
    stopVideo()
    broken.value = false
    const target = item.value
    if (viewer.open && target?.video_id) void loadVideo(target)
  },
  { immediate: true }
)

watch(
  () => viewer.open,
  (open) => {
    if (!open) {
      stopVideo()
      return
    }
    const target = item.value
    if (target?.video_id && !videoSrc.value && !videoLoading.value && !videoFailed.value) {
      void loadVideo(target)
    }
  }
)

onBeforeUnmount(stopVideo)

async function toggleFavorite(): Promise<void> {
  const target = item.value
  if (!target) return
  try {
    if (favorites.has(target.url)) {
      await favorites.remove(target.url)
      toast.push('已取消收藏')
      return
    }
    const added = await favorites.add({
      url: target.url,
      provider: target.provider,
      post_id: target.post_id,
      post_url: target.post_url,
      title: target.title,
      author: target.author,
      game: target.game,
      source: target.source,
      width: target.width,
      height: target.height
    })
    toast.push(added ? '已收藏' : '已在收藏中')
  } catch {
    toast.push('操作失败：存储不可用或空间不足', 'error')
  }
}

const lightboxRoot = ref<HTMLElement | null>(null)
useDialogA11y(computed(() => viewer.open), lightboxRoot, () => viewer.close())
const postLink = computed(() => safeHttpUrl(item.value?.post_url))
const openImageLink = computed(() => safeHttpUrl(item.value?.url))

interface FilmFrame {
  key: string
  index: number
  src: string
  active: boolean
}

const filmstrip = computed<FilmFrame[]>(() => {
  const current = item.value
  if (!current || viewer.items.length < 2) return []
  const all = viewer.items.map((entry, index) => ({ entry, index }))
  const samePost = all.filter(
    (row) => row.entry.post_id === current.post_id && row.entry.provider === current.provider
  )
  const chosen = samePost.length > 1 ? samePost : all
  return chosen.slice(0, 48).map(({ entry, index }) => ({
    key: entry.url + '#' + index,
    index,
    src: thumbUrlFor(entry.url, entry.provider, settings.imageMode, 160),
    active: index === viewer.index
  }))
})

function jumpToFrame(globalIndex: number): void {
  if (globalIndex !== viewer.index) viewer.step(globalIndex - viewer.index)
}

function onLightboxBackdropClick(event: MouseEvent): void {
  const target = event.target as HTMLElement | null
  if (target && (target.classList.contains('lightbox') || target.classList.contains('lb__stage') || target.classList.contains('lb__figure'))) {
    viewer.close()
  }
}

async function download(): Promise<void> {
  const target = item.value
  if (!target || busy.value) return
  // 视频帧且直链已就绪 → 下载 mp4；直链还没到 / 解析失败时回落到封面图
  const url = isVideo.value && videoSrc.value ? videoSrc.value : target.url
  busy.value = true
  try {
    const mode = await downloadImage(url, target.provider)
    toast.push(mode === 'relay' ? '已交给服务端中转下载' : '已开始下载')
  } catch (cause) {
    toast.push(cause instanceof Error ? cause.message : '下载失败', 'error')
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div
    ref="lightboxRoot"
    class="lightbox"
    id="lightbox"
    :class="{ 'is-open': viewer.open }"
    role="dialog"
    aria-modal="true"
    :aria-label="isVideo ? '视频查看器' : '图片查看器'"
    :aria-hidden="viewer.open ? 'false' : 'true'"
    :inert="!viewer.open"
    @click="onLightboxBackdropClick"
  >
    <div class="lb__top">
      <p class="lb__crumb mono">
        <span id="lbCounter">{{ viewer.counter }}</span>
        <span class="lb__sep">/</span>
        <span id="lbCrumb">{{ item?.crumb || '—' }}</span>
      </p>
      <button class="lb__icon-btn" id="lbClose" type="button" aria-label="关闭（Esc）" @click="viewer.close">
        <svg class="ic"><use href="#i-x" /></svg>
      </button>
    </div>
    <div class="lb__stage" id="lbStage">
      <button class="lb__nav lb__nav--prev" id="lbPrev" type="button" aria-label="上一张（←）" @click="viewer.step(-1)">
        <svg class="ic"><use href="#i-chevron-left" /></svg>
      </button>
      <figure class="lb__figure">
        <div
          v-if="isVideo && videoSrc"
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
            :poster="imgSrc"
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
            <svg v-else class="ic"><use href="#i-play" /></svg>
          </button>
          <div class="lbv__ui" :class="{ 'is-hidden': !controlsVisible }">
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
                <svg class="ic"><use :href="playing ? '#i-pause' : '#i-play'" /></svg>
              </button>
              <span class="lbv__time">
                <b>{{ timeLabel }}</b>
                <span class="lbv__time-sep">/</span>
                {{ durationLabel }}
              </span>
              <span class="lbv__spacer"></span>
              <span class="lbv__tag mono">视频</span>
              <div class="lbv__volume">
                <button class="lbv__btn" type="button" :aria-label="volumeLabel" @click="toggleMute">
                  <svg class="ic"><use :href="muted || volume === 0 ? '#i-volume-x' : '#i-volume'" /></svg>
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
                <svg class="ic"><use :href="isFullscreen ? '#i-contract' : '#i-expand'" /></svg>
              </button>
            </div>
          </div>
        </div>
        <img
          v-else
          class="lb__img"
          id="lbImg"
          :class="{ 'is-broken': broken }"
          :src="viewer.open ? imgSrc : undefined"
          :alt="item?.title || ''"
          decoding="async"
          referrerpolicy="no-referrer"
          @error="broken = true"
          @load="broken = false"
        />
        <p v-if="isVideo && videoLoading && !videoSrc" class="lb__loading mono" role="status">
          视频加载中…
        </p>
        <p v-if="isVideo && videoFailed" class="lb__video-note mono">
          <a
            v-if="postLink"
            :href="postLink"
            target="_blank"
            rel="noopener noreferrer"
          >视频无法内嵌播放，打开原帖</a>
          <span v-else>视频无法内嵌播放</span>
        </p>
        <p v-if="!isVideo && broken" class="lb__broken mono">图片加载失败 · 可尝试「原图」</p>
      </figure>
      <button class="lb__nav lb__nav--next" id="lbNext" type="button" aria-label="下一张（→）" @click="viewer.step(1)">
        <svg class="ic"><use href="#i-chevron-right" /></svg>
      </button>
    </div>
    <div v-if="filmstrip.length" class="lb-film" role="list" aria-label="同帖缩略图胶片">
      <button
        v-for="frame in filmstrip"
        :key="frame.key"
        type="button"
        class="lb-film__item"
        :class="{ 'is-active': frame.active }"
        :aria-label="'跳到第 ' + (frame.index + 1) + ' 张'"
        :aria-current="frame.active ? 'true' : undefined"
        @click="jumpToFrame(frame.index)"
      >
        <img :src="frame.src" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />
      </button>
    </div>
    <div class="lb__bar">
      <div class="lb__caption">
        <h2 class="lb__title" id="lbTitle">{{ item?.title || '—' }}</h2>
        <p class="lb__meta mono" id="lbMeta">{{ metaLabel }}</p>
      </div>
      <div class="lb__actions">
        <button
          class="lb__btn"
          id="lbFav"
          type="button"
          :class="{ 'is-on': faved }"
          :aria-pressed="faved ? 'true' : 'false'"
          @click="toggleFavorite"
        >
          <svg class="ic"><use href="#i-heart" /></svg><span>{{ faved ? '已收藏' : '收藏' }}</span>
        </button>
        <button
          v-if="!isHls"
          class="lb__btn"
          id="lbDl"
          type="button"
          :disabled="busy"
          :title="isVideo && videoSrc ? '下载视频（mp4）' : '下载'"
          @click="download"
        >
          <svg class="ic"><use href="#i-download" /></svg><span>下载</span>
        </button>
        <a
          v-if="postLink"
          class="lb__btn"
          id="lbPost"
          :href="postLink"
          target="_blank"
          rel="noopener noreferrer"
          title="打开原帖"
        >
          <svg class="ic"><use href="#i-post" /></svg><span>原帖</span>
        </a>
        <a
          v-if="!isVideo && openImageLink"
          class="lb__btn"
          id="lbOpen"
          :href="openImageLink"
          target="_blank"
          rel="noopener noreferrer"
          title="原图"
        >
          <svg class="ic"><use href="#i-external" /></svg><span>原图</span>
        </a>
      </div>
    </div>
  </div>
</template>
