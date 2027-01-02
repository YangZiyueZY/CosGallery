<script lang="ts">
/**
 * 模块级去重：同一个帖子只播一次入场级联。
 * 窗口化瀑布流会卸载/重挂载整组，若每次挂载都播动画会非常吵，也浪费合成帧。
 */
const enteredKeys = new Set<string>()
const MAX_ENTERED = 600
</script>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { PostGroup } from '@/stores/gallery'
import { pad2, relTime } from '@/lib/format'
import { thumbUrlFor } from '@/api/client'
import { safeHttpUrl } from '@/lib/url'
import PhotoCard from './PhotoCard.vue'

const props = defineProps<{
  group: PostGroup
  index: number
  /** 设置里的图片偏好；组件内按 group.provider 决定：X 强制直连、微博强制 stream=1 */
  imageMode: 'direct' | 'proxy'
  favedKeys: Set<string>
}>()

const emit = defineEmits<{
  open: [url: string]
  download: [url: string]
  favorite: [url: string]
  /** 点标签 → 父组件把它加进二步筛选关键词 */
  tag: [name: string]
}>()

/** 卡片上最多显示几个标签，其余收成 +N */
const MAX_TAGS = 4

const count = computed(() => props.group.images.length)
const shownTags = computed(() => (props.group.tags ?? []).slice(0, MAX_TAGS))
const hiddenTagCount = computed(() => Math.max(0, (props.group.tags ?? []).length - MAX_TAGS))
const author = computed(() => props.group.author || props.group.author_info?.nickname || '')
const time = computed(() => relTime(props.group.created_at))
const metaBits = computed(() => [author.value, time.value].filter(Boolean))
const postLink = computed(() => safeHttpUrl(props.group.post_url))

/* ---- 作者头像（20px 圆牌）：有 avatar 出图，缺失 / 加载失败回退首字圆牌 ---- */
/**
 * 头像的目标宽度：20px 圆牌 × DPR 2~3 → 96 足够清晰，同时让支持 OSS 处理参数的
 * 图床（米游社 / 库街区 / HoYoLAB / B 站 / 森空岛）把头像压成几十 KB，不拉原图。
 */
const AVATAR_THUMB_WIDTH = 96
/** 作者头像原址（author_info.avatar；缺失 = 没有头像，走首字圆牌兜底） */
const avatarSource = computed(() => {
  const avatar = props.group.author_info?.avatar
  return typeof avatar === 'string' ? avatar.trim() : ''
})
const avatarInitial = computed(() => author.value.slice(0, 1) || '·')
const avatarBroken = ref(false)
/** 头像地址：按 provider 走 thumbUrlFor（weibo/skland 强制 stream=1、x 直连、其余按 imageMode；先压缩略图） */
const avatarUrl = computed(() => {
  if (avatarBroken.value) return ''
  if (!avatarSource.value) return ''
  return thumbUrlFor(avatarSource.value, props.group.provider, props.imageMode, AVATAR_THUMB_WIDTH)
})
// 换帖 / 换数据源时重置「加载失败」标记，否则一次失败会让后续所有卡片都退回首字圆牌
watch(
  () => props.group.key + '|' + avatarSource.value,
  () => {
    avatarBroken.value = false
  }
)

function seqLabel(position: number): string {
  return position + ' / ' + count.value
}

/* ---- 入场级联：只用 transform / opacity，延迟上限 12 档 ---- */
const playEnter = ref(false)
const enterKey = props.group.key
if (enterKey && !enteredKeys.has(enterKey)) {
  if (enteredKeys.size >= MAX_ENTERED) enteredKeys.clear()
  enteredKeys.add(enterKey)
  playEnter.value = true
}
const enterStep = computed(() => Math.min(Math.max(props.index, 0), 12))
function onEnterEnd(event: AnimationEvent): void {
  // animationend 会冒泡：只处理卡片自身那一次
  if (event.target === event.currentTarget) playEnter.value = false
}
</script>

<template>
  <article
    class="post-card"
    :class="{ 'is-entering': playEnter }"
    :data-post="group.key"
    :data-count="count"
    :data-odd="count % 2"
    :style="playEnter ? { '--enter-i': enterStep } : undefined"
    @animationend="onEnterEnd"
  >
    <span class="post-card__index" aria-hidden="true">POST {{ pad2(index + 1) }}</span>
    <div class="post-card__media">
      <PhotoCard
        v-for="(image, position) in group.images"
        :key="image.url"
        :src="thumbUrlFor(image.url, group.provider, imageMode)"
        :original-url="image.url"
        :title="group.title"
        :post-url="group.post_url"
        :seq="seqLabel(position + 1)"
        :no="''"
        :width="image.width ?? undefined"
        :height="image.height ?? undefined"
        in-post
        :lead="position === 0"
        mode="post"
        :faved="favedKeys.has(image.url)"
        :video="Boolean(image.video_id)"
        @open="emit('open', image.url)"
        @download="emit('download', image.url)"
        @favorite="emit('favorite', image.url)"
      />
    </div>
    <header class="post-head">
      <div class="post-head__byline">
        <span
          class="post-head__avatar"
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
        <p class="post-head__meta">
          <template v-for="(bit, i) in metaBits" :key="bit + i">
            <span :class="{ 'post-head__author': i === 0 }">{{ bit }}</span>
            <span
              v-if="i < metaBits.length - 1"
              class="post-head__dot"
              aria-hidden="true"
            >·</span>
          </template>
          <a
            v-if="postLink"
            class="post-head__link"
            :href="postLink"
            target="_blank"
            rel="noopener noreferrer"
            aria-label="打开原帖（新窗口）"
          >
            原帖
            <svg class="ic" aria-hidden="true"><use href="#i-external" /></svg>
          </a>
        </p>
        <span class="post-head__count"><b>{{ pad2(count) }}</b> 张</span>
      </div>
      <h2 class="post-head__title">
        <button
          class="post-head__title-btn"
          type="button"
          :title="group.title || '无题'"
          :aria-label="'从这帖的第一张看起：' + (group.title || '无题')"
          @click="emit('open', group.images[0].url)"
        >
          {{ group.title || '无题' }}
        </button>
      </h2>
      <ul
        v-if="group.tags.length"
        class="post-tags"
        :data-tags="group.tags.length"
        aria-label="帖子标签"
      >
        <li v-for="tag in shownTags" :key="tag" class="post-tags__item">
          <button
            class="post-tag"
            type="button"
            :data-tag="tag"
            :title="'按「' + tag + '」筛选'"
            :aria-label="'添加筛选关键词：' + tag"
            @click="emit('tag', tag)"
          >#{{ tag }}</button>
        </li>
        <li v-if="hiddenTagCount" class="post-tags__item">
          <span
            class="post-tag post-tag--more"
            :title="(group.tags ?? []).slice(MAX_TAGS).join('、')"
          >+{{ hiddenTagCount }}</span>
        </li>
      </ul>
    </header>
  </article>
</template>

<style scoped>
/* ==========================================================================
   方案 B 帖子卡（PostCard）
   - 非对称圆角 6px 20px + 2px 硬描边 + 1px 倒角高光（令牌全部来自 tokens.css）
   - hover 只在 (hover:hover) and (pointer:fine)；:active 缩放只在 (pointer:coarse)
   - 帖号角标用不透明底，绝不使用 backdrop-filter；序号 / 张数用等宽数字
   ========================================================================== */

.post-card {
  border-radius: var(--r-card-asym);
  border: var(--card-border-w) solid var(--line-card);
  background: var(--surface);
  box-shadow: var(--shadow-card);
  /* 窗口化后卡片可能被包装层包住：外边距自带 0，不依赖 .masonry--posts > .post-card */
  margin: 0;
  /* 只过渡 transform（合成层）；border-color / box-shadow 直接换值，避免 hover 逐帧重绘 */
  transition: transform var(--dur-3) var(--ease-out);
  contain: layout style;
}
.post-card:focus-within {
  border-color: var(--accent);
  box-shadow: var(--shadow-card-hover);
}

/* 帖号角标：不透明底 + 等宽数字（绝不使用 backdrop-filter） */
.post-card .post-card__index {
  font-family: var(--mono);
  font-variant-numeric: tabular-nums;
  letter-spacing: .1em;
  color: var(--badge-ink);
  background: var(--badge-bg);
  border: 1px solid var(--badge-line);
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}

/* 张数：等宽数字，加载更多 / 换源时数字不抖动 */
.post-card .post-head__count,
.post-card .post-head__count b {
  font-family: var(--mono);
  font-variant-numeric: tabular-nums;
}

/* ---- 作者头像：20px 圆牌，落在 meta 行里（行高不变，卡片高度几乎不动）----
   - 尺寸写死 20px（img 也是 20px 内缩放）→ 图片加载前后不产生 CLS；
   - 兜底首字圆牌与图片态共用同一个 20px 盒子，切换时不跳版；
   - 有 avatar 才描 strong 边，兜底态用卡片描边色，弱化成「占位」而非「按钮」。 */
.post-card .post-head__byline {
  /* 头像与昵称之间 8px：和 meta 行的 6px 间隔同一节奏 */
  gap: 8px;
}
.post-card .post-head__avatar {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  overflow: hidden;
  border-radius: var(--r-chip);
  border: 1px solid var(--line-card);
  background: var(--surface-2);
  color: var(--ink-2);
  font-family: var(--sans);
  font-size: 11px;
  line-height: 1;
  user-select: none;
}
.post-card .post-head__avatar.has-img {
  border-color: var(--line-strong);
}
.post-card .post-head__avatar img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

/* ≤720：小屏把头像收到 17px（与昵称 + 时间同一行），宽高仍写死 → 加载前后不跳版 */
@media (max-width: 720px) {
  .post-card .post-head__byline { gap: 6px; }
  .post-card .post-head__avatar {
    width: 17px;
    height: 17px;
    font-size: 9.5px;
  }
}

/* ≤720：桌面签名圆角 6px 20px 在窄卡上占比过大（圆角吃掉封面四角），小屏收到 5px 14px
   —— 仍是非对称签名，只是不再「胖」。这里必须写在组件里：scoped 规则特异性高于
   gallery-theme.css 的 .post-card，主题里的移动端圆角会被它覆盖。 */
@media (max-width: 720px) {
  .post-card {
    border-radius: 5px 14px;
  }
}

/* ---- hover 只给鼠标设备 ---- */
@media (hover: hover) and (pointer: fine) {
  .post-card:hover {
    transform: translateY(-4px);
    border-color: var(--accent);
    box-shadow: var(--shadow-card-hover);
  }
  .post-card:hover .post-head__avatar.has-img {
    border-color: var(--accent);
  }
}

/* ---- 触屏：清掉全局未包媒体的 hover 位移（.post-card:hover translateY(-2px)）---- */
@media (hover: none), (pointer: coarse) {
  .post-card:hover {
    transform: none;
    border-color: var(--line-card);
    box-shadow: var(--shadow-card);
  }
}

/* ---- 按压缩放只在触屏 ---- */
@media (pointer: coarse) {
  .post-card:active { transform: scale(.985); }
}

/* ---- 入场级联：只用 transform / opacity，延迟由 --enter-i 限制在 12 档 ---- */
.post-card.is-entering {
  animation: cos-post-enter var(--dur-enter) var(--ease-out) both;
  animation-delay: calc(var(--enter-step) * var(--enter-i, 0));
}
@keyframes cos-post-enter {
  from { opacity: 0; transform: translateY(12px) scale(.985); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}

@media (prefers-reduced-motion: reduce) {
  .post-card { transition: none; }
  .post-card.is-entering { animation: none; }
}
</style>
