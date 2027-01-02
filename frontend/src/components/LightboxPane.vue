<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { apiUrl, fetchPost } from '@/api'
import { imageUrlFor, stageUrlFor, thumbUrlFor } from '@/api/client'
import type { PostDetailResponse } from '@/api'
import type { ViewerItem } from '@/stores/viewer'
import { useFavoritesStore } from '@/stores/favorites'
import { useProfileStore } from '@/stores/profile'
import { useSettingsStore } from '@/stores/settings'
import { useToastStore } from '@/stores/toast'
import { useViewerStore } from '@/stores/viewer'
import { downloadBlockedReason, downloadImage } from '@/lib/download'
import { readFlags } from '@/lib/flags'
import { fitRect, isRectVisible, normalizeRect, runMorph } from '@/lib/morph'
import type { MorphRect, MorphResult } from '@/lib/morph'
import { safeHttpUrl } from '@/lib/url'
import { useDialogA11y } from '@/lib/dialog'
import { useCleanup } from '@/composables/useCleanup'
import PhotoStage from './detail/PhotoStage.vue'
import VideoStage from './detail/VideoStage.vue'
import ThumbStrip from './detail/ThumbStrip.vue'
import MediaToolbar from './detail/MediaToolbar.vue'
import InfoPanel from './detail/InfoPanel.vue'
import ZoomLayer from './detail/ZoomLayer.vue'
import type { MoreWorkItem } from './detail/types'

/**
 * LightboxPane —— 详情浮层壳（方案 B）
 *
 * 只做编排，不做具体渲染：
 *   - 浮层容器 + 顶栏（#lbCrumb / #lbClose）+ 双栏骨架（桌面 1.62fr / .86fr；≤960 信息栏变 62% 底部抽屉）；
 *   - 状态机：详情拉取 / 视频直链解析 / 自动连播 / 收藏 / 保存（含授权门禁）/ 灯箱缩放；
 *   - 键盘：←/→ 切帧（capture 阶段接管，视频就绪时让给 VideoStage 做快进快退）、Esc 由 useDialogA11y 管；
 *   - 手势：媒体区左右滑动切帧、抽屉抓手下滑收起；
 *   - 对外契约不变：App.vue 直接挂 <LightboxPane />，无 props / 无曝光 emits；
 *     原有 id 全部保留：#lightbox #lbImg #lbTitle #lbCounter #lbOpen #lbClose #lbPrev #lbNext #lbStage #lbCrumb #lbFav #lbDl #lbPost #lbVideo。
 *
 * 数据流：viewer store 是唯一入口；detail/* 子组件一律显式 props 收窄依赖，不各自订阅 store。
 */
const viewer = useViewerStore()
const settings = useSettingsStore()
const favorites = useFavoritesStore()
const profile = useProfileStore()
const toast = useToastStore()
const cleanup = useCleanup()

/* ------------------------------------------------------------------ */
/* 特性开关（lib/flags.ts）：两个开关都是「整段换实现」，启动时读一次快照决定；   */
/* 切换开关后刷新页面生效（与 GalleryView 的 windowedMasonry 同口径）。          */
/* ------------------------------------------------------------------ */
const startupFlags = readFlags()
/** 一镜到底：false → 打开跳过 runMorph 走 160ms 纯淡入（等价 reduced-motion 分支），关闭不回飞 */
const morphEnabled = startupFlags.morph
/** 移动端作品信息抽屉：false → 没有抽屉入口 / 遮罩 / 抓手，信息栏常驻可滚（桌面式布局） */
const detailDrawerEnabled = startupFlags.detailDrawer

const rootEl = ref<HTMLElement | null>(null)
const busy = ref(false)
/** ≤960：作品信息抽屉是否展开（桌面端始终展开，由 CSS 决定；detailDrawer 关闭时恒为 false） */
const infoOpen = ref(false)
/** 全屏看图灯箱（点主图进入） */
const zoomed = ref(false)

/** 视频直链必须经本站 /api/video 中转的 provider（上游要求 Referer / 拒绝跨源直连） */
const VIDEO_RELAY_PROVIDERS: ReadonlySet<string> = new Set(['qq', 'weibo'])

const item = computed<ViewerItem | null>(() => viewer.current)
const isVideo = computed(() => Boolean(item.value?.video_id))
/** 原图地址：下载 / 「原图」新窗口（#lbOpen）/ ZoomLayer 看原图 用这一条 */
const imgSrc = computed(() =>
  item.value ? imageUrlFor(item.value.url, item.value.provider, settings.imageMode) : ''
)
/**
 * 舞台（左栏主图）地址：weibo / skland 走预览档（原图 3–7 MB → 预览 30–500 KB），
 * 其余 provider 与 imgSrc 完全相同（仍是原图）。
 * 换帧体验与连播计时都跟着它走 —— 见下面 readySrc / frameReady。
 */
const stageSrc = computed(() =>
  item.value ? stageUrlFor(item.value.url, item.value.provider, settings.imageMode) : ''
)
/** 氛围底图：160w 缩略（只在 ≥961px 画，低清 + 小半径 blur） */
const ambientSrc = computed(() =>
  item.value ? thumbUrlFor(item.value.url, item.value.provider, settings.imageMode, 160) : ''
)
/**
 * 当前主图是否「已经能显示」（load 成功或 error 失败都算）。
 * B1：自动连播必须等它，不能按固定 2s 盲目换帧 —— 微博 / 森空岛的原图走
 * /api/image?stream=1 透传（3–7 MB），2s 内读不完时 @load 永不触发，
 * 主图就一直停在 opacity:0（只剩模糊氛围底）。
 * 记「哪一张 src 已就绪」而不是布尔位：换帧 / 换帖时（舞台）src 一变就自动失效。
 * 计数的是**舞台地址** stageSrc（weibo / skland 为预览档）：连播等的是「这张预览图能显示了」，
 * 不再等 3–7 MB 的原图。
 */
const readySrc = ref('')
const frameReady = computed(() => stageSrc.value !== '' && readySrc.value === stageSrc.value)
const faved = computed(() => (item.value ? favorites.has(item.value.url) : false))
const postLink = computed(() => safeHttpUrl(item.value?.post_url))
const openImageLink = computed(() => safeHttpUrl(item.value?.url))
const metaLabel = computed(() => {
  const target = item.value
  if (!target) return '—'
  const bits: string[] = []
  if (target.author) bits.push(target.author)
  if (isVideo.value) {
    bits.push('视频')
    if (videoDuration.value > 0) bits.push(formatClock(videoDuration.value))
  } else {
    bits.push('第 ' + target.index + ' / ' + target.total + ' 张')
  }
  return bits.join(' · ')
})

/* ------------------------------------------------------------------ */
/* 详情数据：进浮层即拉一次（正文 / 话题 / 互动数 / 版权 / 作者档案）    */
/* ------------------------------------------------------------------ */
const detail = ref<PostDetailResponse | null>(null)
const detailLoading = ref(false)
const detailFailed = ref(false)
let detailSeq = 0

const postKey = computed(() =>
  item.value ? item.value.provider + '|' + item.value.post_id : ''
)

async function loadDetail(): Promise<void> {
  const target = item.value
  if (!viewer.open || !target) return
  const seq = ++detailSeq
  detailLoading.value = true
  detailFailed.value = false
  try {
    const response = await fetchPost(target.post_id, target.provider)
    if (seq !== detailSeq) return
    detail.value = response
  } catch {
    if (seq !== detailSeq) return
    detailFailed.value = true
  } finally {
    if (seq === detailSeq) detailLoading.value = false
  }
}

/* ------------------------------------------------------------------ */
/* 视频直链解析（详情里取 url；qq / weibo 走 /api/video 中转）          */
/* ------------------------------------------------------------------ */
const videoError = ref(false)
const videoDuration = ref(0)

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** 详情里取播放直链：优先 detail.video.url，其次 content 里的 video 块 */
function pickVideoUrl(response: PostDetailResponse): string {
  const direct = asText(response.video?.url)
  if (direct) return direct
  for (const block of response.content ?? []) {
    if (block.type === 'video') {
      const url = asText(block.url)
      if (url) return url
    }
  }
  return ''
}

const videoDirect = computed(() => {
  if (!isVideo.value || !detail.value || !item.value) return ''
  const url = pickVideoUrl(detail.value)
  if (!url) return ''
  // QQ 视频 CDN 对第三方 Referer/跨源直连返回 404；微博 f.video.weibocdn.com 必须带
  // Referer: https://weibo.com/ 且无 ACAO。两者都走本站 /api/video 去 Referer + Range 流式中转。
  return VIDEO_RELAY_PROVIDERS.has(item.value.provider) ? apiUrl('/api/video', { url }) : url
})

/** 只有转码出 HLS 的视频帖会给 m3u8；HLS 流不提供直接下载 */
const isHls = computed(() => /\.m3u8(?:$|\?)/i.test(videoDirect.value))
const videoFailed = computed(() => {
  if (!isVideo.value) return false
  if (videoError.value || detailFailed.value) return true
  return detail.value !== null && !videoDirect.value
})
const videoLoading = computed(() => isVideo.value && !videoFailed.value && !videoDirect.value)

function onVideoError(): void {
  videoError.value = true
}

function onVideoDuration(seconds: number): void {
  videoDuration.value = Number.isFinite(seconds) ? seconds : 0
}

/**
 * 打开浮层 / 换帖：清掉上一帖的详情与视频状态，再拉一次详情。
 * 注意：这个 watch 是 immediate 的，必须放在 detail / videoError / videoDuration 声明之后，
 * 否则立即执行的回调会踩到 const 的暂时性死区。
 */
watch(
  [postKey, () => viewer.open],
  () => {
    detailSeq += 1
    detail.value = null
    detailFailed.value = false
    detailLoading.value = false
    videoError.value = false
    videoDuration.value = 0
    if (viewer.open && item.value) void loadDetail()
  },
  { immediate: true }
)

/* ------------------------------------------------------------------ */
/* 授权门禁（缺失 = unknown = 允许；restricted 才禁用保存）             */
/* ------------------------------------------------------------------ */
const blockedReason = computed(() =>
  downloadBlockedReason({ copyright: detail.value?.copyright ?? null })
)
const downloadBlocked = computed(() => blockedReason.value !== '')

/* ------------------------------------------------------------------ */
/* 自动连播：图片 2000ms 推进；视频播完（ended）进下一帧                  */
/* ------------------------------------------------------------------ */
const AUTOPLAY_MS = 2000
/** 主图久不就绪（极慢网 / 请求挂起）时的兜底上限：等超过它照旧推进，避免连播被卡死 */
const AUTOPLAY_READY_TIMEOUT_MS = 20_000
let autoplayTimer = 0
let lastFrameNotified = -1

/** 主图这一帧有结论了（PhotoStage 的 settled）：记下 src 并重新排程连播 */
function onFrameSettled(): void {
  readySrc.value = stageSrc.value
  scheduleAutoplay()
}

/** reduced-motion 下不自动轮播（用户手动开启也不推进，避免低配机动画抖动） */
function reduceMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

function clearAutoplay(): void {
  if (autoplayTimer) {
    cleanup.clearTimeout(autoplayTimer)
    autoplayTimer = 0
  }
}

/** 预取下一帧的**舞台地址**（预览档），避免连播切换时白屏（待机不预取，只有在排程时才做） */
function preloadNext(): void {
  const next = viewer.items[viewer.index + 1]
  if (!next) return
  const preload = new Image()
  preload.src = stageUrlFor(next.url, next.provider, settings.imageMode)
}

function scheduleAutoplay(): void {
  clearAutoplay()
  if (!viewer.open || settings.autoplay !== true) return
  if (isVideo.value || reduceMotion()) return
  const total = viewer.items.length
  if (total <= 1) return
  if (viewer.index >= total - 1) {
    // 最后一帧停下；只在刚踩到最后一帧时提示一次
    if (lastFrameNotified !== viewer.index) {
      lastFrameNotified = viewer.index
      toast.push('已到最后一帧')
    }
    return
  }
  lastFrameNotified = -1
  // B1：图片帧先等主图真的能显示（@load / @error → onFrameSettled），再从 0 起 2000ms；
  // 没就绪时只挂一个 20s 兜底定时器，等 settles 后由 onFrameSettled 重新排程覆盖它。
  if (!frameReady.value) {
    autoplayTimer = cleanup.timeout(() => {
      autoplayTimer = 0
      advanceAutoplay()
    }, AUTOPLAY_READY_TIMEOUT_MS)
    return
  }
  autoplayTimer = cleanup.timeout(advanceAutoplay, AUTOPLAY_MS)
}

/** 推进一帧：先预取下一帧（已就绪时提前预热），再 step */
function advanceAutoplay(): void {
  autoplayTimer = 0
  preloadNext()
  viewer.step(1)
}

watch(
  [() => viewer.open, () => viewer.index, () => settings.autoplay, isVideo],
  scheduleAutoplay
)

/** 视频播完：开了连播就进下一帧（图片帧由定时器推进） */
function onVideoEnd(): void {
  if (!viewer.open || settings.autoplay !== true) return
  if (viewer.items.length <= 1) return
  if (viewer.index >= viewer.items.length - 1) {
    if (lastFrameNotified !== viewer.index) {
      lastFrameNotified = viewer.index
      toast.push('已到最后一帧')
    }
    return
  }
  viewer.step(1)
}

function toggleAutoplay(): void {
  const next = settings.autoplay !== true
  settings.save({ autoplay: next })
  toast.push(next ? '自动连播已开启' : '自动连播已关闭')
  scheduleAutoplay()
}

/* ------------------------------------------------------------------ */
/* 收藏 / 保存                                                         */
/* ------------------------------------------------------------------ */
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
      // 作者头像原址（可选字段）：详情里的 author_info.avatar；缺字段 / null / 空串一律传 undefined
      // （store 侧对 undefined 不写这个键，非空串才会过 safeHttpUrl 落库）
      author_avatar: detail.value?.author_info?.avatar ?? undefined,
      game: target.game,
      source: target.source,
      width: target.width,
      height: target.height
    })
    toast.push(added ? '已收藏' : '已在收藏中')
    // 收藏成功 +3 XP（同一帖子全局只计一次，重复调用无副作用）
    if (added && target.post_id) awardFavoriteOnce(target.post_id)
  } catch {
    toast.push('操作失败：存储不可用或空间不足', 'error')
  }
}

async function download(): Promise<void> {
  const target = item.value
  if (!target || busy.value) return
  // 视频帧且直链已就绪 → 下载 mp4；直链还没到 / 解析失败时回落到封面图
  const url = isVideo.value && videoDirect.value ? videoDirect.value : target.url
  busy.value = true
  try {
    const mode = await downloadImage(url, target.provider, {
      copyright: detail.value?.copyright ?? null
    })
    toast.push(mode === 'relay' ? '已交给服务端中转下载' : '已开始下载')
  } catch (cause) {
    toast.push(cause instanceof Error ? cause.message : '下载失败', 'error')
  } finally {
    busy.value = false
  }
}

/* ------------------------------------------------------------------ */
/* 等级 XP 埋点（幂等：同一帖子只计一次；任何异常都不许影响浏览/收藏）      */
/* ------------------------------------------------------------------ */
/** 浏览一帖 +1（详情每次打开都调；去重与每日封顶都在 store 里） */
function awardViewOnce(): void {
  try {
    const target = item.value
    if (!target || !target.post_id) return
    profile.awardView(target.post_id)
  } catch {
    /* 埋点失败静默：不影响打开 */
  }
}

/** 收藏一帖 +3（取消收藏不扣分，由 store 的 seen 去重兜底） */
function awardFavoriteOnce(postId: string): void {
  try {
    if (!postId) return
    profile.awardFavorite(postId)
  } catch {
    /* 埋点失败静默：不影响收藏 */
  }
}

/* ------------------------------------------------------------------ */
/* 一镜到底（morph）：卡片 → 详情 → 关闭回飞                            */
/*                                                                      */
/* 契约（lib/morph.ts）：ghost 由 lib 建在 MorphLayer 飞行层里；本组件     */
/* 只负责「首尾遮挡」三段态 —— 飞行前给源卡片加 is-morph-source、浮层加     */
/* is-morphing，落位后移除并给目标（#lbImg）加 is-landed。                 */
/* 红线：所有 morph 代码 try/catch 包住 —— 动画失败必须静默退回普通打开，   */
/* 绝不允许因为动画让「点开详情 / 关闭详情 / 收藏」这些主路径失败。         */
/* ------------------------------------------------------------------ */
/** 源卡片允许在视口外多少 px（再多就 instant 打开，不飞） */
const MORPH_VIEW_MARGIN = 140
/** 落位脉冲时长（与 PhotoStage 的 cos-lb-land 同值） */
const LANDED_PULSE_MS = 320

/** 飞行中浮层加 is-morphing（主图 visibility:hidden，避免与 ghost 重影） */
const morphing = ref(false)
/** 落位脉冲：给 #lbImg 加 is-landed */
const landed = ref(false)
/** 整段短路（reduced-motion / 参数无效 / 无 WAAPI）→ 改走 160ms 纯淡入 */
const instantFade = ref(false)
/** 事件票：连开连关时把上一次异步回调作废，避免两端状态互相踩 */
let morphTicket = 0
let landedTimer = 0

/** 飞行层容器：MorphLayer 已把容器登记给 lib；这里优先显式传，取不到交给 lib 兜底 */
function morphHost(): HTMLElement | null {
  try {
    return document.querySelector<HTMLElement>('[data-morph-layer]')
  } catch {
    return null
  }
}

/** 源卡片与 ghost 共用的缩略图（就是卡片上已解码的那张，首帧即有像素） */
function morphThumb(target: ViewerItem): string {
  return thumbUrlFor(target.url, target.provider, settings.imageMode)
}

/** 图片真实宽高比（width / height）；缺字段或非法值返回 null */
function morphAspect(target: ViewerItem): number | null {
  const w = target.width
  const h = target.height
  if (typeof w !== 'number' || typeof h !== 'number') return null
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null
  return w / h
}

/** 在源帖子卡里取「被点的那张图」的媒体框（找不到就退回首图 / 整个媒体区） */
function pickMediaInCard(card: HTMLElement, target: ViewerItem): HTMLElement | null {
  const photos = Array.from(card.querySelectorAll<HTMLElement>('.photo-card'))
  const hit = photos.find((el) => el.getAttribute('data-url') === target.url)
  const chosen = hit ?? photos[0] ?? null
  const media = chosen?.querySelector<HTMLElement>('.photo-card__media') ?? null
  if (media) return media
  return card.querySelector<HTMLElement>('.post-card__media')
}

/**
 * 源卡片媒体元素：优先 .mas-cell 里的 .post-card（data-post 匹配当前帖），
 * 再退到收藏页 / 非窗口化时的 .photo-card[data-url]；都找不到返回 null（→ 普通打开）。
 */
function findSourceMedia(target: ViewerItem): HTMLElement | null {
  try {
    const key = String(target.post_id ?? '')
    if (key) {
      const cards = Array.from(
        document.querySelectorAll<HTMLElement>('.mas-cell .post-card, #feedGrid .post-card')
      )
      const card = cards.find((el) => el.getAttribute('data-post') === key) ?? null
      if (card) {
        const media = pickMediaInCard(card, target)
        if (media) return media
      }
    }
    const photo = Array.from(document.querySelectorAll<HTMLElement>('.photo-card[data-url]')).find(
      (el) => el.getAttribute('data-url') === target.url
    )
    return photo?.querySelector<HTMLElement>('.photo-card__media') ?? null
  } catch {
    return null
  }
}

/**
 * 浮层打开瞬间 .lb__shell 还在 scale(.96) → none 的过渡里，量到的矩形会偏小。
 * 以 shell 中心为缩放原点（scale 不移动中心）把当前矩形还原成「落位后」的矩形，
 * 否则 ghost 落点会在最后一帧跳一下。
 */
function unscaleByShell(rect: MorphRect): MorphRect {
  const shell = rootEl.value?.querySelector<HTMLElement>('.lb__shell')
  if (!shell) return rect
  let scale = 1
  try {
    const transform = getComputedStyle(shell).transform
    if (transform && transform.startsWith('matrix(')) {
      const parts = transform.slice(7, -1).split(',').map((value) => parseFloat(value))
      const sx = parts[0]
      const sy = parts[3]
      if (Number.isFinite(sx) && Number.isFinite(sy) && Math.abs(sx - sy) < 0.01 && sx > 0.5 && sx < 1) {
        scale = sx
      }
    }
  } catch {
    scale = 1
  }
  if (scale === 1) return rect
  const shellRect = shell.getBoundingClientRect()
  const cx = shellRect.left + shellRect.width / 2
  const cy = shellRect.top + shellRect.height / 2
  return {
    left: cx + (rect.left - cx) / scale,
    top: cy + (rect.top - cy) / scale,
    width: rect.width / scale,
    height: rect.height / scale
  }
}

/** 详情主图（#lbImg）的落位矩形：优先实测，退化到 .lb__figure 按图片比例 contain 推算 */
function detailTargetRect(target: ViewerItem): MorphRect | null {
  const img = rootEl.value?.querySelector<HTMLImageElement>('#lbImg')
  if (!img) return null
  let rect: MorphRect | null = null
  const imageRect = normalizeRect(img.getBoundingClientRect())
  if (imageRect && img.naturalWidth > 0) {
    rect = imageRect
  } else {
    const aspect = morphAspect(target)
    if (!aspect) return null
    const figure = img.closest<HTMLElement>('.lb__figure') ?? img.parentElement
    const box = figure ? normalizeRect(figure.getBoundingClientRect()) : null
    rect = box ? fitRect(box, aspect) : null
  }
  if (!rect) return null
  return unscaleByShell(rect)
}

/** 飞行前隐藏源卡片媒体（同时加在 .photo-card 与媒体元素上）；返回撤销函数 */
function markMorphSource(media: HTMLElement): () => void {
  const card = media.closest<HTMLElement>('.photo-card')
  try {
    card?.classList.add('is-morph-source')
    media.classList.add('is-morph-source')
  } catch {
    /* 忽略 */
  }
  return () => {
    try {
      card?.classList.remove('is-morph-source')
      media.classList.remove('is-morph-source')
    } catch {
      /* 忽略 */
    }
  }
}

/** 落位脉冲：给目标加 is-landed，过一会儿摘掉 */
function pulseLanded(): void {
  try {
    landed.value = true
    if (landedTimer) cleanup.clearTimeout(landedTimer)
    landedTimer = cleanup.timeout(() => {
      landedTimer = 0
      landed.value = false
    }, LANDED_PULSE_MS)
  } catch {
    /* 忽略 */
  }
}

/**
 * 打开详情时的一镜到底：
 * 先量源卡片矩形（此时还没改打开态）→ 视口判定（140px 容差）→ 等浮层落到打开态再量落点
 * → 飞行前加 is-morph-source / is-morphing → runMorph(forward) →
 * instant 走 160ms 纯淡入，completed 给目标加 is-landed。
 */
async function playOpenMorph(ticket: number): Promise<void> {
  let release: (() => void) | null = null
  try {
    const target = item.value
    // 视频帖走封面，不做 morph（#lbImg 不存在，落点无从谈起）
    if (!target || isVideo.value) return
    // 开关 morph=false：整段跳过 runMorph，直接走 160ms 纯淡入（与 reduced-motion 短路分支同一条路径）
    if (!morphEnabled) {
      instantFade.value = true
      return
    }
    const media = findSourceMedia(target)
    if (!media) return
    const fromRect = normalizeRect(media.getBoundingClientRect())
    if (!fromRect || !isRectVisible(fromRect, MORPH_VIEW_MARGIN)) return
    const imageSrc = morphThumb(target)
    if (!imageSrc) return

    // 等浮层落到打开态：#lbImg 的 src 是这一帧才写上的
    await nextTick()
    if (ticket !== morphTicket || !viewer.open) return
    const toRect = detailTargetRect(target)
    if (!toRect) return

    release = markMorphSource(media)
    morphing.value = true
    const result: MorphResult = await runMorph({
      fromRect,
      toRect,
      imageSrc,
      // 源卡片是 cover 裁切（可见区域 = 整个媒体框）→ 不做等比收拢；
      // 详情主图是 contain 呈现 → 传真实宽高比收成图片可见区域
      fromAspect: null,
      toAspect: morphAspect(target),
      direction: 'forward',
      host: morphHost()
    })
    if (ticket !== morphTicket) return
    if (result.instant) {
      // reduced-motion / 参数无效 / 无 WAAPI：整段短路，改走 160ms 纯淡入
      instantFade.value = true
      return
    }
    if (result.completed) pulseLanded()
  } catch {
    /* 动画失败：静默退回普通打开（浮层本来就已打开，不需要补救） */
  } finally {
    if (ticket === morphTicket) {
      morphing.value = false
      release?.()
    }
  }
}

/**
 * 关闭详情时的回飞（direction: 'back'）：
 * 起点 = 当前详情主图矩形，落点 = 源卡片媒体矩形；源卡片可能已被窗口化卸载 → 找不到就静默跳过。
 */
async function playCloseMorph(ticket: number): Promise<void> {
  let release: (() => void) | null = null
  try {
    const target = item.value
    if (!target || isVideo.value) return
    // 开关 morph=false：不做回飞，浮层按普通关闭收场（不建 ghost）
    if (!morphEnabled) return
    const img = rootEl.value?.querySelector<HTMLImageElement>('#lbImg')
    if (!img) return
    const fromRect = normalizeRect(img.getBoundingClientRect())
    if (!fromRect || !isRectVisible(fromRect, MORPH_VIEW_MARGIN)) return
    const media = findSourceMedia(target)
    if (!media) return
    const toRect = normalizeRect(media.getBoundingClientRect())
    if (!toRect) return
    const imageSrc = morphThumb(target)
    if (!imageSrc) return

    release = markMorphSource(media)
    morphing.value = true
    await runMorph({
      fromRect,
      toRect,
      imageSrc,
      fromAspect: null,
      toAspect: null,
      direction: 'back',
      host: morphHost()
    })
  } catch {
    /* 动画失败：静默按普通关闭收场 */
  } finally {
    if (ticket === morphTicket) {
      morphing.value = false
      release?.()
    }
  }
}

/* ------------------------------------------------------------------ */
/* 同作者更多作品（零额外请求：只在当前 viewer.items 里取）              */
/* ------------------------------------------------------------------ */
const moreWorks = computed<MoreWorkItem[]>(() => {
  const current = item.value
  if (!current) return []
  const out: MoreWorkItem[] = []
  const seen = new Set<string>()
  for (let i = 0; i < viewer.items.length; i += 1) {
    const entry = viewer.items[i]
    if (entry.post_id === current.post_id && entry.provider === current.provider) continue
    if (entry.provider !== current.provider || entry.author !== current.author) continue
    if (seen.has(entry.post_id)) continue
    seen.add(entry.post_id)
    out.push({
      key: entry.post_id + '#' + i,
      index: i,
      title: entry.title || '未命名作品',
      thumb: thumbUrlFor(entry.url, entry.provider, settings.imageMode, 160),
      author: entry.author
    })
    if (out.length >= 6) break
  }
  return out
})

/* ------------------------------------------------------------------ */
/* 关闭 / 焦点                                                         */
/* ------------------------------------------------------------------ */
const dialogOpen = computed(() => viewer.open)

function closeZoom(): void {
  zoomed.value = false
}

function closeAll(): void {
  zoomed.value = false
  viewer.close()
}

/** Esc（useDialogA11y）先关全屏灯箱，再关详情浮层 */
function onDialogClose(): void {
  if (zoomed.value) {
    closeZoom()
    return
  }
  viewer.close()
}

useDialogA11y(dialogOpen, rootEl, onDialogClose)

function onScrimClick(event: MouseEvent): void {
  if (event.target === rootEl.value) closeAll()
}

function onFrames(index: number): void {
  if (index !== viewer.index) viewer.step(index - viewer.index)
}

function onMoreWork(index: number): void {
  if (index !== viewer.index) viewer.step(index - viewer.index)
}

/**
 * 打开 / 关闭的总入口：自动连播与抽屉复位之外，接上 XP 埋点与一镜到底。
 * morph 只在「首次打开 / 真正关闭」时跑（换帧不飞），且整段被 play* 内部 try/catch 兜住。
 */
watch(
  () => viewer.open,
  (open, wasOpen) => {
    const ticket = ++morphTicket
    landed.value = false
    if (landedTimer) {
      cleanup.clearTimeout(landedTimer)
      landedTimer = 0
    }
    if (!open) {
      clearAutoplay()
      zoomed.value = false
      infoOpen.value = false
      instantFade.value = false
      if (wasOpen) void playCloseMorph(ticket)
      return
    }
    instantFade.value = false
    awardViewOnce()
    void playOpenMorph(ticket)
  }
)

/* ------------------------------------------------------------------ */
/* 键盘：←/→ 切帧（capture 阶段接管，避免和 App 的全局键位重复切两次）    */
/* 视频直链就绪时让路：由 VideoStage 在冒泡阶段 stopImmediatePropagation  */
/* 做快进快退，App.vue 的全局 ←/→ 也就不会再触发。                       */
/* ------------------------------------------------------------------ */
function onShellKeydown(event: KeyboardEvent): void {
  if (!viewer.open) return
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
  if (event.metaKey || event.ctrlKey || event.altKey) return
  if (isVideo.value && videoDirect.value && !videoFailed.value) return
  const target = event.target as Element | null
  if (target && typeof target.closest === 'function') {
    if (target.closest('input, textarea, select, [contenteditable="true"], [role="slider"]')) return
  }
  event.preventDefault()
  event.stopImmediatePropagation()
  viewer.step(event.key === 'ArrowRight' ? 1 : -1)
}

/* ------------------------------------------------------------------ */
/* 手势：媒体区左右滑动切帧；抽屉抓手下滑收起（touch-action 在 CSS 里关）  */
/* ------------------------------------------------------------------ */
const SWIPE_THRESHOLD = 48
const dragX = ref(0)
const dragging = ref(false)
let dragPointer = -1
let dragStartX = 0
let dragStartY = 0
let dragAxis: '' | 'x' | 'y' = ''

/** pointerdown 落在这类元素上时不启动舞台拖拽（白名单式判断） */
function isInteractiveTarget(target: EventTarget | null): boolean {
  const el = target as Element | null
  if (!el || typeof el.closest !== 'function') return false
  return Boolean(
    el.closest(
      '#detailThumbStrip, #videoHud, #detailMediaToolbar, #detailDrawer, button, a, input, textarea, select, [role="slider"], [contenteditable="true"]'
    )
  )
}

function onMediaPointerDown(event: PointerEvent): void {
  if (!viewer.open || event.pointerType === 'mouse') return
  if (isInteractiveTarget(event.target)) return
  dragPointer = event.pointerId
  dragStartX = event.clientX
  dragStartY = event.clientY
  dragAxis = ''
  dragging.value = false
  dragX.value = 0
}

function onMediaPointerMove(event: PointerEvent): void {
  if (event.pointerId !== dragPointer) return
  const dx = event.clientX - dragStartX
  const dy = event.clientY - dragStartY
  if (!dragAxis) {
    if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return
    dragAxis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y'
    if (dragAxis !== 'x') {
      // 纵向不接管：留给抽屉 / 页面自己处理
      dragPointer = -1
      return
    }
    dragging.value = true
  }
  dragX.value = dx
}

function onMediaPointerEnd(event: PointerEvent): void {
  if (event.pointerId !== dragPointer) return
  const dx = dragX.value
  const moved = dragging.value
  dragPointer = -1
  dragging.value = false
  dragX.value = 0
  if (!moved) return
  if (Math.abs(dx) >= SWIPE_THRESHOLD) viewer.step(dx < 0 ? 1 : -1)
}

/* 抽屉抓手：下滑收起（≤960） */
const DRAWER_DISMISS = 72
const drawerDrag = ref(0)
const drawerDragging = ref(false)
let drawerPointer = -1
let drawerStartY = 0
let drawerMoved = false

function onHandlePointerDown(event: PointerEvent): void {
  if (event.pointerType === 'mouse') return
  drawerPointer = event.pointerId
  drawerStartY = event.clientY
  drawerMoved = false
  drawerDragging.value = true
  drawerDrag.value = 0
  ;(event.currentTarget as HTMLElement | null)?.setPointerCapture?.(event.pointerId)
}

function onHandlePointerMove(event: PointerEvent): void {
  if (event.pointerId !== drawerPointer) return
  const dy = Math.max(0, event.clientY - drawerStartY)
  if (dy > 6) drawerMoved = true
  drawerDrag.value = dy
}

function onHandlePointerEnd(event: PointerEvent): void {
  if (event.pointerId !== drawerPointer) return
  const dy = drawerDrag.value
  drawerPointer = -1
  drawerDragging.value = false
  drawerDrag.value = 0
  if (dy >= DRAWER_DISMISS) infoOpen.value = false
}

/** 抓手点击（无拖动）时切换抽屉 */
function onHandleClick(): void {
  if (drawerMoved) {
    drawerMoved = false
    return
  }
  toggleInfo()
}

/** 抽屉开关总入口：detailDrawer 关闭时抽屉不存在 → 恒为收起，不再切换 */
function toggleInfo(): void {
  if (!detailDrawerEnabled) {
    infoOpen.value = false
    return
  }
  infoOpen.value = !infoOpen.value
}

const mediaStyle = computed(() =>
  dragX.value ? { transform: 'translateX(' + Math.round(dragX.value * 0.5) + 'px)' } : undefined
)
const drawerStyle = computed(() =>
  drawerDragging.value ? { transform: 'translateY(' + Math.round(drawerDrag.value) + 'px)' } : undefined
)

/* ------------------------------------------------------------------ */
/* 工具                                                                */
/* ------------------------------------------------------------------ */
function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '00:00'
  const total = Math.floor(seconds)
  const minutes = Math.floor(total / 60)
  const rest = total % 60
  return pad2(minutes) + ':' + pad2(rest)
}

/* 键盘监听：capture 阶段挂 window（先于 App 的冒泡监听），卸载时由 useCleanup 摘掉 */
cleanup.on(window, 'keydown', onShellKeydown as EventListener, true)
</script>

<template>
  <div
    ref="rootEl"
    class="lightbox"
    id="lightbox"
    :class="{
      'is-open': viewer.open,
      // detailDrawer 关闭时没有抽屉可开：is-info-open 恒假（遮罩 / 位移 / 抓手全部不生效）
      'is-info-open': detailDrawerEnabled && infoOpen,
      'is-no-drawer': !detailDrawerEnabled,
      'is-zoomed': zoomed,
      'is-morphing': morphing
    }"
    role="dialog"
    aria-modal="true"
    :aria-label="isVideo ? '视频查看器' : '图片查看器'"
    :aria-labelledby="item?.title ? 'lbTitle' : undefined"
    :aria-hidden="viewer.open ? 'false' : 'true'"
    :inert="!viewer.open"
    @click="onScrimClick"
  >
    <div class="lb__shell">
      <!-- 顶栏：面包屑 + 关闭（关闭后焦点由 useDialogA11y 还给源卡片） -->
      <header class="lb__top">
        <p class="lb__crumb mono">
          <span class="lb__crumb-tag" aria-hidden="true">作品</span>
          <span id="lbCrumb">{{ item?.crumb || '—' }}</span>
        </p>
        <button
          class="lb__icon-btn"
          id="lbClose"
          type="button"
          aria-label="关闭（Esc）"
          data-dialog-initial-focus
          @click="closeAll"
        >
          <svg class="ic" aria-hidden="true"><use href="#i-x" /></svg>
        </button>
      </header>

      <div class="lb__body">
        <!-- 左栏：媒体舞台 + 胶片条 + 工具条 -->
        <section
          class="lb__media"
          :class="{ 'is-dragging': dragging }"
          :style="mediaStyle"
          @pointerdown="onMediaPointerDown"
          @pointermove="onMediaPointerMove"
          @pointerup="onMediaPointerEnd"
          @pointercancel="onMediaPointerEnd"
        >
          <VideoStage
            v-if="isVideo"
            :active="viewer.open"
            :src="videoDirect"
            :poster="stageSrc"
            :loading="videoLoading"
            :failed="videoFailed"
            :post-link="postLink"
            :counter="viewer.counter"
            :title="item?.title || ''"
            @prev="viewer.step(-1)"
            @next="viewer.step(1)"
            @close="closeAll"
            @error="onVideoError"
            @end="onVideoEnd"
            @duration="onVideoDuration"
          />
          <PhotoStage
            v-else
            :src="stageSrc"
            :ambient-src="ambientSrc"
            :active="viewer.open"
            :counter="viewer.counter"
            :alt="item?.title || ''"
            :landed="landed"
            :instant-fade="instantFade"
            @prev="viewer.step(-1)"
            @next="viewer.step(1)"
            @zoom="zoomed = true"
            @close="closeAll"
            @settled="onFrameSettled"
          />

          <ThumbStrip
            :items="viewer.open ? viewer.items : []"
            :index="viewer.index"
            :image-mode="settings.imageMode"
            @select="onFrames"
          />

          <MediaToolbar
            :faved="faved"
            :busy="busy"
            :autoplay="settings.autoplay === true"
            :info-open="detailDrawerEnabled && infoOpen"
            :can-download="!isHls"
            :download-blocked="downloadBlocked"
            :download-blocked-hint="blockedReason"
            :download-hint="isVideo && videoDirect ? '保存视频（mp4）' : '保存原图'"
            :post-link="postLink"
            :open-image-link="openImageLink"
            :is-video="isVideo"
            :author="item?.author || ''"
            @toggle-favorite="toggleFavorite"
            @download="download"
            @toggle-autoplay="toggleAutoplay"
            @toggle-info="toggleInfo"
          />
        </section>

        <!--
          ≤960：信息抽屉打开时的遮罩（覆盖舞台 / 胶片条 / 工具条，点它收起抽屉）。
          抽屉本体在遮罩之上（.lb__drawer 的 z-index），桌面端抽屉常开、遮罩不显示。
        -->
        <div
          v-if="detailDrawerEnabled && infoOpen"
          class="lb__info-scrim"
          aria-hidden="true"
          @click="infoOpen = false"
        />

        <!-- 右栏（≤960 变 62% 底部抽屉）：抓手 + 信息栏 -->
        <aside
          class="lb__drawer"
          id="detailDrawer"
          :class="{ 'is-dragging': drawerDragging }"
          :style="drawerStyle"
        >
          <button
            class="lb__handle"
            id="detailDrawerHandle"
            type="button"
            aria-controls="detailDrawer"
            :aria-expanded="infoOpen ? 'true' : 'false'"
            aria-label="作品信息（下滑收起）"
            @pointerdown="onHandlePointerDown"
            @pointermove="onHandlePointerMove"
            @pointerup="onHandlePointerEnd"
            @pointercancel="onHandlePointerEnd"
            @click="onHandleClick"
          >
            <span class="lb__handle-bar" aria-hidden="true"></span>
          </button>
          <InfoPanel
            :item="item"
            :detail="detail"
            :detail-loading="detailLoading"
            :detail-failed="detailFailed"
            :meta="metaLabel"
            :more-works="moreWorks"
            :image-mode="settings.imageMode"
            @open-work="onMoreWork"
          />
        </aside>
      </div>
    </div>

    <!-- 全屏看图灯箱（z100）：点主图进入，Esc / 关闭按钮先关它 -->
    <ZoomLayer
      v-if="zoomed && item"
      :src="imgSrc"
      :preview-src="stageSrc"
      :alt="item.title"
      :counter="viewer.counter"
      :busy="busy"
      :can-download="!isHls"
      :post-link="postLink"
      @close="closeZoom"
      @prev="viewer.step(-1)"
      @next="viewer.step(1)"
      @download="download"
    />
  </div>
</template>

<style scoped>
/* ==========================================================================
   浮层壳：桌面 z80 双栏面板；≤960 全屏 + 信息抽屉
   隐藏态不用 display:none（display:grid!important + visibility + opacity），
   这样开合过渡还能跑；过渡期 pointer-events:none 防误点。
   ========================================================================== */
.lightbox {
  position: fixed;
  inset: 0;
  z-index: var(--z-overlay);
  display: grid;
  place-items: center;
  padding: 16px;
  overflow: hidden;
  overscroll-behavior: contain;
  background: var(--lb-scrim);
  background-image: var(--hatch);
  color: var(--ink);
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transition: opacity var(--dur-2) var(--ease-out), visibility 0s linear var(--dur-2);
}

.lightbox.is-open {
  opacity: 1;
  visibility: visible;
  pointer-events: auto;
  transition: opacity var(--dur-2) var(--ease-out), visibility 0s linear 0s;
}

/* morph 飞行中：主图先藏住，避免与 ghost 重影（结束后由 is-landed 接棒） */
.lightbox.is-morphing :deep(#lbImg) {
  visibility: hidden;
}

/* 浮层背景模糊只在 ≥961 开启（≤960 用实底，见下方断点） */
@media (min-width: 961px) {
  .lightbox {
    -webkit-backdrop-filter: blur(10px);
    backdrop-filter: blur(10px);
  }
}

/* ---------- 面板壳：min(1240px, 100vw-32px) × min(88vh, 860px) ---------- */
.lb__shell {
  position: relative;
  display: flex;
  flex-direction: column;
  width: min(1240px, 100vw - 32px);
  height: min(88vh, 860px);
  max-height: 100%;
  min-height: 0;
  overflow: hidden;
  border-radius: var(--r-lg);
  background: var(--surface);
  box-shadow: var(--panel-shadow), var(--shadow-overlay);
  transform: scale(0.96);
  transition: transform var(--dur-panel) var(--ease-out);
}

.lightbox.is-open .lb__shell { transform: none; }

/* ---------- 顶栏 ---------- */
.lb__top {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 54px;
  padding: calc(8px + env(safe-area-inset-top)) 14px 8px;
  border-bottom: 2px solid var(--keyline);
  background: var(--surface-head);
}

.lb__crumb {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  min-width: 0;
  font-size: 11px;
  letter-spacing: 0.08em;
  color: var(--ink-3);
}

.lb__crumb-tag {
  flex: 0 0 auto;
  padding: 2px 7px;
  border-radius: var(--r-chip);
  background: var(--accent);
  color: var(--on-accent);
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.1em;
}

.lb__crumb #lbCrumb {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.lb__icon-btn {
  flex: 0 0 auto;
  display: grid;
  place-items: center;
  width: 44px;
  height: 44px;
  border-radius: var(--r-chip);
  border: 2px solid var(--line-strong);
  background: var(--surface-3);
  color: var(--ink);
  transition: background var(--dur-2) var(--ease-out), border-color var(--dur-2) var(--ease-out),
    transform var(--dur-2) var(--ease-out);
}

.lb__icon-btn .ic { width: 18px; height: 18px; }

/* ---------- 双栏：1.62fr 媒体 / .86fr 信息（≥961） ---------- */
.lb__body {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  display: grid;
  grid-template-columns: minmax(0, 1.62fr) minmax(320px, 0.86fr);
}

.lb__media {
  position: relative;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--photo-bg);
  transition: transform var(--dur-2) var(--ease-out);
}

/* 拖动中不要过渡，否则跟手会被拖慢 */
.lb__media.is-dragging { transition: none; }

.lb__drawer {
  position: relative;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  border-left: 2px solid var(--keyline);
  background: var(--surface);
}

/* 抓手只在 ≤960 出现 */
.lb__handle {
  display: none;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 34px;
  padding: 0;
  border: 0;
  background: transparent;
  cursor: grab;
  touch-action: none;
}

/* 抽屉遮罩：只在 ≤960 的打开态显示（桌面端信息栏常驻，不需要遮罩） */
.lb__info-scrim {
  display: none;
}

.lb__handle-bar {
  display: block;
  width: 46px;
  height: 4px;
  border-radius: var(--r-chip);
  background: var(--line-strong);
}

/* ---------- hover 只在精确指针设备上生效 ---------- */
@media (hover: hover) and (pointer: fine) {
  .lb__icon-btn:hover {
    border-color: var(--accent);
    background: var(--accent-15);
    color: var(--accent-ink);
    transform: rotate(90deg);
  }
}

/* ==========================================================================
   ≤960：全屏浮层 + 右栏变 62% 底部抽屉
   ========================================================================== */
@media (max-width: 960px) {
  .lightbox {
    padding: 0;
    background: var(--room-bg);
    background-image: none;
    /* 实底：不开 backdrop-filter */
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
  }

  .lb__shell {
    width: 100vw;
    height: 100dvh;
    max-height: none;
    border-radius: 0;
    background: var(--room-bg);
    box-shadow: none;
    transform: none;
  }

  .lb__top {
    min-height: 48px;
    padding: calc(6px + env(safe-area-inset-top)) 10px 6px;
    background: var(--room-bg);
    border-bottom-color: rgba(255, 255, 255, 0.12);
  }

  .lb__crumb { color: rgba(255, 255, 255, 0.72); }

  .lb__body {
    grid-template-columns: minmax(0, 1fr);
  }

  /* 底部抽屉：62% 高、translateY(100%) → 0、visibility 延迟切换（避免过渡期误点） */
  .lb__drawer {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 62%;
    /* C1 追加：舞台里的 .lb__figure(z1) / .lb__nav(z2) / .lb__counter(z2) 会盖住抽屉 →
       抽屉必须单独抬层，否则「点作品信息」只露出底下一条（实测 elementFromPoint 打到 IMG.lb__img） */
    z-index: 6;
    border-left: 0;
    border-top: 2px solid var(--keyline);
    border-radius: var(--r-lg) var(--r-lg) 0 0;
    box-shadow: 0 -18px 50px -24px rgba(0, 0, 0, 0.85);
    background: var(--room-panel);
    transform: translateY(100%);
    visibility: hidden;
    will-change: transform;
    transition: transform var(--dur-sheet) var(--ease-out),
      visibility 0s linear var(--dur-sheet);
  }

  .lightbox.is-info-open .lb__drawer {
    transform: translateY(0);
    visibility: visible;
    transition: transform var(--dur-sheet) var(--ease-out), visibility 0s linear 0s;
  }

  .lb__drawer.is-dragging { transition: none; }

  /* 抽屉打开时的遮罩：压在舞台 / 胶片条 / 工具条之上、抽屉之下；点它收起抽屉 */
  .lb__info-scrim {
    display: block;
    position: absolute;
    inset: 0;
    z-index: 5;
    background: rgba(0, 0, 0, 0.55);
    animation: cos-scrim-in var(--dur-2) var(--ease-out) both;
  }

  @keyframes cos-scrim-in {
    from { opacity: 0; }
    to { opacity: 1; }
  }

  .lb__handle {
    display: flex;
    background: var(--room-panel);
    border-radius: var(--r-lg) var(--r-lg) 0 0;
  }
}

/* ==========================================================================
   detailDrawer 关闭（feature flag）：移动端不提供信息抽屉
   - 入口按钮 #detailInfoBtn（MediaToolbar 里，只有 ≤960 才显示）与抓手都藏掉；
   - 没有遮罩、没有 translateY 过渡，信息栏像桌面端一样常驻并可在内部滚：
     媒体区在上（58fr）、信息栏在下（42fr），滚动发生在 InfoPanel 的 .info__scroll；
   - 按钮 DOM / aria 属性一个都没删（只是不显示），所以开关是纯增量分支。
   ========================================================================== */
.lightbox.is-no-drawer :deep(#detailInfoBtn),
.lightbox.is-no-drawer .lb__handle {
  display: none;
}

@media (max-width: 960px) {
  .lightbox.is-no-drawer .lb__body {
    grid-template-rows: minmax(0, 58fr) minmax(0, 42fr);
  }

  .lightbox.is-no-drawer .lb__drawer {
    position: static;
    height: auto;
    max-height: none;
    z-index: auto;
    border-radius: 0;
    box-shadow: none;
    transform: none;
    visibility: visible;
    will-change: auto;
    transition: none;
  }
}

/* 关掉抽屉拖动/舞台滑动的过渡，避免与 JS 写入的 transform 打架 */
@media (prefers-reduced-motion: reduce) {
  .lb__shell,
  .lb__drawer,
  .lb__media {
    transition: none;
  }
}
</style>

<style>
/* ==========================================================================
   morph 共享元素飞行（全局样式：源卡片在列表组件里，ghost 在 body 的飞行层里，
   两处都拿不到本组件的 scoped 作用域，所以这一段必须是全局的）
   - is-morph-source：飞行期间把源卡片媒体藏住（落位后由 JS 移除，恢复真实图片）
   - .ik-morph-ghost：lib/morph.ts 建好的飞行替身（几何与圆角由 JS 内联写死）
   ========================================================================== */
.is-morph-source,
.is-morph-source .photo-card__media {
  visibility: hidden;
}

.ik-morph-ghost {
  background: var(--photo-bg, #0b0a0c);
  box-shadow: 0 24px 70px -28px rgba(0, 0, 0, 0.9);
}

/* reduced-motion 下 lib 已整段短路，这里只是兜底：万一有残留 ghost 也不显示 */
@media (prefers-reduced-motion: reduce) {
  .ik-morph-ghost { display: none; }
}
</style>
