<script lang="ts">
/**
 * 模块级去重：同一张图只播一次入场级联。
 * 窗口化瀑布流会卸载/重挂载卡片，若每次挂载都播动画会非常吵，也浪费合成帧。
 */
const enteredKeys = new Set<string>()
const MAX_ENTERED = 600
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { thumbUrlFor } from '@/api/client'
import { safeHttpUrl } from '@/lib/url'
import { MAX_CARD_ASPECT, MIN_CARD_ASPECT } from '@/lib/masonry'

const props = withDefaults(
  defineProps<{
    src: string
    /** 原图直链：「新窗口打开原图」优先用它，未传时回退到 src */
    originalUrl?: string
    title: string
    author?: string
    /**
     * 作者头像原址（author_info.avatar）；没传 / 图片加载失败时回退首字圆牌。
     * 画廊卡片由 PostCard 自己渲染头像；这里是给「图下 info 栏」用的
     * （收藏页 FavoritesView 从 FavoriteRecord.author_avatar 传入；缺失时回退首字圆牌）。
     */
    authorAvatar?: string
    provider?: string
    /** 头像的图片来源偏好（与 src 同一套设置；缺省 direct） */
    imageMode?: 'direct' | 'proxy'
    /** 位次角标：001 */
    no?: string
    /** 帖内序号：1 / 4 */
    seq?: string
    /** 帖内图片（不重复显示标题） */
    inPost?: boolean
    /**
     * 帖内首图（= 帖子媒体区的第一张，整行铺满）。只有首图吃真实宽高比；
     * 其余宫格固定 1:1（与 gallery-theme.css 的 `nth-child(n+2)` 规则、瀑布流估算同源）。
     */
    lead?: boolean
    /** 显示信息栏（画廊单图 / 收藏页） */
    info?: boolean
    mode?: 'post' | 'single' | 'fav'
    faved?: boolean
    meta?: string
    postUrl?: string
    /** 视频帖封面：角标「视频」 */
    video?: boolean
    /** 原图宽高（FeedImage.width / height）：挂载前就写死 aspectRatio，避免 CLS */
    width?: number | null
    height?: number | null
    /** 加载策略：默认 lazy（首屏想抢 LCP 可由父组件传 eager） */
    loading?: 'lazy' | 'eager'
    /** 入场级联位次（仅非帖内卡片使用；延迟上限 12 档） */
    enterIndex?: number
  }>(),
  {
    originalUrl: '',
    author: '',
    authorAvatar: '',
    provider: '',
    imageMode: 'direct',
    no: '',
    seq: '',
    inPost: false,
    lead: false,
    info: false,
    mode: 'post',
    faved: false,
    meta: '',
    postUrl: '',
    video: false,
    width: null,
    height: null,
    loading: 'lazy',
    enterIndex: 0
  }
)

const emit = defineEmits<{
  open: []
  download: []
  favorite: []
  unfavorite: []
}>()

const broken = ref(false)
const loaded = ref(false)
const imgEl = ref<HTMLImageElement | null>(null)
const cardEl = ref<HTMLElement | null>(null)
const isLoading = computed(() => !loaded.value && !broken.value)

/**
 * 扫光动画只在卡片真正进入视口时跑（is-sweeping = isLoading && inView）。
 * 原因：窗口化瀑布流会预挂载上下各 1000px 的卡片，below-the-fold 的 loading=lazy 图
 * 在滚到之前永远不会 load → is-loading 长期成立 → 扫光常驻（实测首屏 10s 窗口内稳定
 * 18 个 CSSAnimation 同时在跑）。共享一个 IntersectionObserver，无 IO 环境（SSR / 单测）
 * 视为在视口内，行为与之前一致。
 */
type InViewCb = (inView: boolean) => void
const inViewWatchers = new Map<Element, InViewCb>()
let inViewObserver: IntersectionObserver | null = null
function watchInView(el: Element, cb: InViewCb): () => void {
  if (typeof IntersectionObserver === 'undefined') {
    cb(true)
    return () => {}
  }
  if (!inViewObserver) {
    inViewObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) inViewWatchers.get(entry.target)?.(entry.isIntersecting)
      },
      // root 用视口：.scroll-area 铺满视口，IO 的 root 必须是祖先节点，用视口最稳
      { root: null, rootMargin: '120px 0px', threshold: 0 }
    )
  }
  inViewWatchers.set(el, cb)
  inViewObserver.observe(el)
  return () => {
    inViewWatchers.delete(el)
    inViewObserver?.unobserve(el)
  }
}
const inView = ref(false)
const sweeping = computed(() => isLoading.value && inView.value)
let stopInView: (() => void) | null = null

/**
 * 缓存命中时 load 事件可能根本不触发 → 卡片会一直停在 opacity: 0。
 * 因此挂载后与每次换源后都同步检查 complete && naturalWidth > 0。
 */
function syncLoadedFromCache(): void {
  const el = imgEl.value
  if (!el) return
  if (el.complete && el.naturalWidth > 0) {
    void revealAfterDecode(props.src)
  }
}

/**
 * 露出来之前先 decode()：异步解码（工作线程）→ paint 阶段不再做同步 Decode LazyPixelRef
 * （w8-longtask 实测进视口后单次同步解码 288ms）。decode() 失败/换源时保守处理，
 * 真正的坏图仍由 @error 置 broken。
 */
async function revealAfterDecode(srcAtStart: string): Promise<void> {
  const el = imgEl.value
  if (!el) return
  if (typeof el.decode === 'function') {
    try {
      await el.decode()
    } catch {
      if (props.src !== srcAtStart) return
      if (!el.naturalWidth) {
        broken.value = true
        loaded.value = false
        return
      }
    }
  }
  if (props.src !== srcAtStart) return
  loaded.value = true
  broken.value = false
}

watch(
  () => props.src,
  async () => {
    broken.value = false
    loaded.value = false
    // 等新 src 落到 DOM 上再判断是否已经命中缓存
    await nextTick()
    syncLoadedFromCache()
  }
)

onMounted(() => {
  syncLoadedFromCache()
  if (cardEl.value) {
    stopInView = watchInView(cardEl.value, (value) => {
      inView.value = value
    })
  }
})

onBeforeUnmount(() => {
  stopInView?.()
  stopInView = null
})

function onImgLoad(): void {
  void revealAfterDecode(props.src)
}

/**
 * 挂载前就写死的媒体比例：宽高缺失时返回空对象，退回 CSS 里的固定比。
 * 帖内非首图一律不吃真实宽高比 —— 宫格统一 1:1（否则瀑布流「其余图 1:1」的
 * 占位模型 / 高度记忆会与真实高度对不上）。
 */
const aspectStyle = computed<{ aspectRatio?: string }>(() => {
  if (props.inPost && !props.lead) return {}
  const w = Number(props.width)
  const h = Number(props.height)
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return {}
  // 与瀑布流估算保持同一夹取区间，防止极端长图把卡片拉爆
  const ratio = Math.min(MAX_CARD_ASPECT, Math.max(MIN_CARD_ASPECT, w / h))
  return { aspectRatio: String(ratio) }
})

/**
 * 卡片根节点内联样式。
 * 帖内图卡额外写 aspect-ratio：`content-visibility: auto` 跳过渲染时浏览器按
 * 「宽 / 该比例」占位（不再依赖 contain-intrinsic-size 的固定 px），首图 518px、
 * 宫格 99px、奇数张尾图 203px 都能自动算对 —— 占位与真高一致，不再有 103px 级 CLS。
 */
const cardStyle = computed<Record<string, string> | undefined>(() => {
  const style: Record<string, string> = {}
  if (props.inPost && aspectStyle.value.aspectRatio) {
    style.aspectRatio = aspectStyle.value.aspectRatio
  }
  if (playEnter.value) style['--enter-i'] = String(enterStep)
  return Object.keys(style).length ? style : undefined
})

/* ---- 入场级联：只用 transform / opacity，同一 src 只播一次 ---- */
const playEnter = ref(false)
if (!props.inPost && props.src && !enteredKeys.has(props.src)) {
  if (enteredKeys.size >= MAX_ENTERED) enteredKeys.clear()
  enteredKeys.add(props.src)
  playEnter.value = true
}
const enterStep = computed(() => Math.min(Math.max(props.enterIndex, 0), 12))
function onEnterEnd(event: AnimationEvent): void {
  // animationend 会冒泡：只处理卡片自身那一次
  if (event.target === event.currentTarget) playEnter.value = false
}

const postLink = computed(() => safeHttpUrl(props.postUrl))
const imageLink = computed(() => safeHttpUrl(props.originalUrl || props.src))

/* ---- 作者头像（18px 圆牌）：有 avatar 出图，缺失 / 加载失败回退首字圆牌 ---- */
/** 头像的目标宽度：18px 圆牌 × DPR 2~3 → 96 足够清晰，且让支持 OSS 处理参数的图床压成缩略图 */
const AVATAR_THUMB_WIDTH = 96
const avatarSource = computed(() =>
  typeof props.authorAvatar === 'string' ? props.authorAvatar.trim() : ''
)
const avatarInitial = computed(() => props.author.slice(0, 1) || '·')
const avatarBroken = ref(false)
/** 头像地址：按 provider 走 thumbUrlFor（weibo/skland 强制 stream=1、x 直连、其余按 imageMode；先压缩略图） */
const avatarUrl = computed(() => {
  if (avatarBroken.value) return ''
  if (!avatarSource.value) return ''
  return thumbUrlFor(avatarSource.value, props.provider, props.imageMode, AVATAR_THUMB_WIDTH)
})
watch(
  () => avatarSource.value + '|' + props.provider,
  () => {
    avatarBroken.value = false
  }
)

function onOpen(): void {
  emit('open')
}
</script>

<template>
  <article
    class="photo-card"
    ref="cardEl"
    :class="{ 'photo-card--in-post': inPost, 'is-entering': playEnter }"
    :data-url="originalUrl || src"
    :style="cardStyle"
    @click="onOpen"
    @animationend="onEnterEnd"
  >
    <div class="photo-card__frame">
      <div
        class="photo-card__media"
        :class="{ 'is-loaded': loaded && !broken, 'is-loading': isLoading, 'is-sweeping': sweeping }"
        :style="aspectStyle"
      >
        <button
          class="photo-card__open"
          type="button"
          :aria-label="'查看大图：' + (title || '无题')"
          @click.stop="onOpen"
        >
          <img
            v-if="!broken"
            ref="imgEl"
            class="photo-card__img"
            :src="src"
            :alt="title"
            :loading="loading"
            decoding="async"
            referrerpolicy="no-referrer"
            @error="broken = true; loaded = false"
            @load="onImgLoad"
          />
          <div v-else class="photo-card__fallback">
            <div>
              <svg class="ic" aria-hidden="true"><use href="#i-image" /></svg>
              <p>图片加载失败</p>
            </div>
          </div>
        </button>
        <span v-if="no" class="photo-card__no">{{ no }}</span>
        <span v-if="seq" class="photo-card__seq" aria-hidden="true">{{ seq }}</span>
        <span v-if="video" class="photo-card__video"><svg class="ic" aria-hidden="true"><use href="#i-play" /></svg>视频</span>
        <span v-if="mode === 'fav'" class="photo-card__remove">
          <button
            class="act"
            type="button"
            aria-label="从收藏移除"
            @click.stop="emit('unfavorite')"
          >
            <svg class="ic"><use href="#i-trash" /></svg>
          </button>
        </span>
        <div class="photo-card__actions">
          <a
            v-if="postLink && !inPost"
            class="act"
            :href="postLink"
            target="_blank"
            rel="noopener noreferrer"
            aria-label="打开原帖"
            title="原帖"
            @click.stop
          >
            <svg class="ic" aria-hidden="true"><use href="#i-post" /></svg>
          </a>
          <button
            v-if="mode === 'fav'"
            class="act is-on act--fav-heart"
            type="button"
            aria-label="下载收藏原图"
            title="下载"
            @click.stop="emit('download')"
          >
            <svg class="ic"><use href="#i-download" /></svg>
          </button>
          <button
            v-else
            class="act act--fav"
            :class="{ 'is-on': faved }"
            type="button"
            :aria-label="faved ? '取消收藏' : '收藏'"
            :aria-pressed="faved ? 'true' : 'false'"
            @click.stop="emit('favorite')"
          >
            <svg class="ic"><use href="#i-heart" /></svg>
          </button>
          <button class="act" type="button" aria-label="下载" @click.stop="emit('download')">
            <svg class="ic"><use href="#i-download" /></svg>
          </button>
          <a
            v-if="imageLink"
            class="act"
            :href="imageLink"
            target="_blank"
            rel="noopener noreferrer"
            aria-label="新窗口打开原图"
            @click.stop
          >
            <svg class="ic"><use href="#i-external" /></svg>
          </a>
        </div>
      </div>
      <div v-if="info" class="photo-card__info">
        <h3 class="photo-card__title">{{ title || '无题' }}</h3>
        <p class="photo-card__meta">
          <span
            class="photo-card__avatar"
            :class="{ 'has-img': !!avatarUrl }"
            role="img"
            :aria-label="(author || '作者') + ' 头像'"
          >
            <img
              v-if="avatarUrl"
              :src="avatarUrl"
              alt=""
              loading="lazy"
              decoding="async"
              referrerpolicy="no-referrer"
              @error="avatarBroken = true"
            />
            <span v-else aria-hidden="true">{{ avatarInitial }}</span>
          </span>
          <span v-if="author">{{ author }}</span>
          <span v-if="author && meta" class="dot">·</span>
          <span v-if="meta">{{ meta }}</span>
        </p>
      </div>
    </div>
  </article>
</template>

<style scoped>
/* ==========================================================================
   方案 B 卡片视觉（PhotoCard）
   - 非对称圆角 6px 20px + 硬描边 + 1px 倒角高光（全部走 tokens.css 的令牌）
   - hover 只在 (hover:hover) and (pointer:fine)；:active 缩放只在 (pointer:coarse)
   - 角标一律不透明底（--badge-bg），绝不使用 backdrop-filter
   - 图片淡入与扫光只用 opacity / transform（合成层）
   ========================================================================== */

/* 相纸卡（收藏页 / 单图）；帖内卡片由 PostCard 负责描边，这里不碰 */
.photo-card:not(.photo-card--in-post) .photo-card__frame {
  border-radius: var(--r-card-asym);
  border: var(--card-border-w) solid var(--line-card);
  background: var(--surface);
  box-shadow: var(--shadow-card);
  /* 只过渡 transform（合成层）；border-color / box-shadow 直接换值，避免 hover 逐帧重绘 */
  transition: transform var(--dur-3) var(--ease-out);
  contain: layout style;
}

/* ---- 图片：aspectRatio 占位（内联）+ is-loaded 淡入 ---- */
.photo-card .photo-card__media .photo-card__img {
  opacity: 0;
  transform: scale(1.035);
  transition: opacity var(--dur-3) var(--ease-out), transform 440ms var(--ease-out);
}
.photo-card .photo-card__media.is-loaded .photo-card__img {
  opacity: 1;
  transform: scale(1);
}

/* ---- 加载中的扫光：合成层友好（transform），不再让 background-position 循环跑 ----
   - 只在卡片进入视口时挂 is-sweeping（script 里的 watchInView）：窗口化瀑布流会预挂载
     上下各 1000px 的卡片，below-the-fold 的 loading=lazy 图在滚到之前不会 load，
     is-loading 长期成立；w8-longtask 实测首屏 10s 窗口内稳定 18 个扫光动画同时在跑。
   - iteration-count = 1（1.4s）：扫完即止，fill-mode 默认 none → 结束后不再出现在
     document.getAnimations()；离屏 / 慢网卡片不会长期占着 CSSAnimation（B12 残留归零）。
   - 图片 is-loaded（或加载失败）时 is-loading / is-sweeping 移除 → ::after 整条规则不再命中；
     卡片被窗口化卸载时伪元素随组件一起消失，不会留在文档里。
   - will-change: transform 只挂在扫光层上（数量 = 视口内正在加载的卡片数，通常 0~6 个），
     让 transform 动画走合成器，不触发逐帧重绘。
   - prefers-reduced-motion 下由 tokens.css §8 全局兜底 + 下方组件级规则关成 none。 */
.photo-card__media.is-loading {
  animation: none;
  background: var(--photo-bg);
}
.photo-card__media.is-sweeping::after {
  content: "";
  position: absolute;
  inset: 0;
  background: linear-gradient(100deg, transparent 32%, var(--shimmer-highlight) 50%, transparent 68%);
  transform: translateX(-100%);
  animation: cos-media-sweep 1.4s var(--ease-linear) 1;
  will-change: transform;
  pointer-events: none;
}
@keyframes cos-media-sweep {
  from { transform: translateX(-100%); }
  to { transform: translateX(100%); }
}

/* ---- 角标：不透明底 + 等宽数字 ---- */
.photo-card__seq,
.photo-card__no,
.photo-card__video {
  color: var(--badge-ink);
  background: var(--badge-bg);
  border: 1px solid var(--badge-line);
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
.photo-card__seq,
.photo-card__no {
  font-family: var(--mono);
  font-variant-numeric: tabular-nums;
}

/* ---- 收藏按钮：心形视觉 15px，命中区 44×44（伪元素扩热区，不放大视觉尺寸）---- */
/* 按钮 34px、44px 热区各向外扩 6px → 行间距放到 10px，相邻按钮的热区不重叠、不误触 */
.photo-card .photo-card__actions { gap: 10px; }
.photo-card__actions .act--fav {
  position: relative;
}
.photo-card__actions .act--fav > .ic {
  width: 15px;
  height: 15px;
}
.photo-card__actions .act--fav::after {
  content: "";
  position: absolute;
  /* 按钮 34px（含 1px 描边 → padding box 32px）：-6px 正好补到 44×44 */
  inset: -6px;
  border-radius: var(--r-chip);
}

/* ---- 作者头像（图下 info 栏）：18px 圆牌 + 描边；有图用 strong 边，兜底用卡片描边 ---- */
.photo-card__info .photo-card__avatar {
  flex: 0 0 auto;
  align-self: center;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  overflow: hidden;
  border-radius: var(--r-chip);
  border: 1px solid var(--line-card);
  background: var(--surface-2);
  color: var(--ink-2);
  font-family: var(--sans);
  font-size: 10px;
  letter-spacing: 0;
  line-height: 1;
  user-select: none;
}
.photo-card__info .photo-card__avatar.has-img {
  border-color: var(--line-strong);
}
.photo-card__info .photo-card__avatar img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

/* ≤720：info 栏头像收到 16px，不把手机上的 meta 行撑高 */
@media (max-width: 720px) {
  .photo-card__info .photo-card__avatar {
    width: 16px;
    height: 16px;
    font-size: 9px;
  }
}

/* ---- hover 只给鼠标设备 ---- */
@media (hover: hover) and (pointer: fine) {
  .photo-card:not(.photo-card--in-post):hover .photo-card__frame {
    transform: translateY(-4px);
    border-color: var(--accent);
    box-shadow: var(--shadow-card-hover);
  }
  .photo-card:hover .photo-card__media .photo-card__img {
    transform: scale(1.045);
  }
  .photo-card:hover .photo-card__avatar.has-img {
    border-color: var(--accent);
  }
}

/* ---- 触屏：清掉粘滞 hover 的位移与放大（覆盖全局未包媒体的 hover 规则）---- */
@media (hover: none), (pointer: coarse) {
  .photo-card:not(.photo-card--in-post):hover .photo-card__frame {
    transform: none;
    border-color: var(--line-card);
    box-shadow: var(--shadow-card);
  }
  .photo-card.photo-card:hover .photo-card__media .photo-card__img {
    transform: scale(1);
  }
}

/* ---- 触屏按压反馈：只在 pointer:coarse ---- */
@media (pointer: coarse) {
  .photo-card:active .photo-card__media .photo-card__img {
    transform: scale(.985);
    transition-duration: var(--dur-1);
  }
}

/* ---- 入场级联：只用 transform / opacity，延迟由 --enter-i 限制在 12 档 ---- */
.photo-card.is-entering {
  animation: cos-photo-enter var(--dur-enter) var(--ease-out) both;
  animation-delay: calc(var(--enter-step) * var(--enter-i, 0));
}
@keyframes cos-photo-enter {
  from { opacity: 0; transform: translateY(12px) scale(.985); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}

@media (prefers-reduced-motion: reduce) {
  .photo-card .photo-card__media .photo-card__img,
  .photo-card .photo-card__media.is-loaded .photo-card__img {
    transition: none;
    transform: none;
  }
  .photo-card__media.is-sweeping::after { animation: none; opacity: 0; }
  .photo-card.is-entering { animation: none; }
}
</style>
