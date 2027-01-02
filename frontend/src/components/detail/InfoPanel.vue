<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { imageUrlFor } from '@/api/client'
import type { PostDetailResponse } from '@/api/types'
import { relTime } from '@/lib/format'
import { isAiMarked, resolveLicense } from '@/lib/governance'
import type { ImageMode } from '@/stores/settings'
import type { ViewerItem } from '@/stores/viewer'
import type { MoreWorkItem } from './types'

/**
 * InfoPanel —— 详情浮层右栏（标题 / 正文 / 话题 / 时间 / 互动数 / 同作者更多作品）
 *
 * 约束：
 *   - 保留 ui_check 与组织约定依赖的 #lbTitle / #lbMeta；
 *   - 内容全部来自 props（详情数据由壳拉取后传下来），本组件不请求、不读 store；
 *   - 正文是纯文本（帖子 content 的 text 块），一律插值不用 v-html，避免 XSS；
 *   - 所有可选字段（author_info / tags / forum / copyright / is_ai / stats.bookmarks）
 *     缺失时静默降级，不报错、不补 0 充数。
 */
interface Props {
  item: ViewerItem | null
  detail: PostDetailResponse | null
  detailLoading: boolean
  detailFailed: boolean
  /** 副标题（作者 · 第 x / y 张 / 视频时长），由壳拼好 */
  meta: string
  moreWorks: MoreWorkItem[]
  imageMode: ImageMode
}

const props = defineProps<Props>()

const emit = defineEmits<{
  (event: 'open-work', index: number): void
}>()

const avatarBroken = ref(false)

const author = computed(() => {
  const info = props.detail?.author_info
  const fromDetail = typeof info?.nickname === 'string' ? info.nickname.trim() : ''
  return fromDetail || props.item?.author || '—'
})

const authorInitial = computed(() => author.value.slice(0, 1) || '·')

/** 作者头像原址（author_info.avatar；缺失 = 没有头像，走首字圆牌兜底） */
const avatarSource = computed(() => {
  const avatar = props.detail?.author_info?.avatar
  return typeof avatar === 'string' ? avatar.trim() : ''
})

/** 头像地址：按 provider 走 imageUrlFor（weibo/skland 强制 stream=1、x 直连、其余按 imageMode） */
const avatarUrl = computed(() => {
  if (avatarBroken.value) return ''
  if (!avatarSource.value) return ''
  const provider = props.item?.provider ?? ''
  return imageUrlFor(avatarSource.value, provider, props.imageMode)
})

// 换帖 / 详情晚到 / 换数据源时重置「加载失败」标记：
// 否则一次失败会让后续所有作品都退回首字圆牌（明明有 avatar 也不显示）。
watch(
  () => (props.item?.post_id ?? '') + '|' + (props.item?.provider ?? '') + '|' + avatarSource.value,
  () => {
    avatarBroken.value = false
  }
)

const introduce = computed(() => {
  const value = props.detail?.author_info?.introduce
  return typeof value === 'string' ? value.trim() : ''
})

/** 作者副信息：认证 / 等级（都缺失时不占位） */
const authorMeta = computed(() => {
  const info = props.detail?.author_info
  const bits: string[] = []
  const cert = typeof info?.certification === 'string' ? info.certification.trim() : ''
  if (cert) bits.push(cert)
  const level = info?.level
  if (typeof level === 'number' && Number.isFinite(level) && level > 0) bits.push('LV ' + level)
  return bits.join(' · ')
})

const title = computed(() => props.item?.title || props.detail?.title || '—')

const timeText = computed(() => {
  const created = props.detail?.created_at
  if (typeof created !== 'number' || !Number.isFinite(created) || created <= 0) return ''
  return relTime(created)
})

/** 正文：只取 text 块（图片 / 视频块由舞台负责），换行保留 */
const text = computed(() => {
  const blocks = props.detail?.content ?? []
  const parts = blocks.flatMap((block) => (block.type === 'text' && block.text ? [block.text.trim()] : []))
  return parts.filter(Boolean).join('\n')
})

const tags = computed(() => {
  const list = props.detail?.tags ?? []
  return list.map((tag) => String(tag).trim()).filter(Boolean).slice(0, 24)
})

/** 展示用 pill：分区 / 授权（仅提示，真正的下载门禁在 lib/download.ts）/ AI 标记 */
const pills = computed<{ label: string; tone: 'plain' | 'accent' | 'danger' }[]>(() => {
  const out: { label: string; tone: 'plain' | 'accent' | 'danger' }[] = []
  const detail = props.detail
  if (!detail) return out
  const forum = typeof detail.forum?.name === 'string' ? detail.forum.name.trim() : ''
  if (forum) out.push({ label: forum, tone: 'plain' })
  // 版权三态（lib/governance.resolveLicense）：restricted → 仅浏览；allowed → 可保存；缺失 → 未知
  const license = resolveLicense(detail)
  if (license === 'restricted') out.push({ label: '仅浏览', tone: 'danger' })
  else if (license === 'allowed') out.push({ label: '可保存', tone: 'accent' })
  else out.push({ label: '授权未知', tone: 'plain' })
  if (isAiMarked(detail)) out.push({ label: 'AI 生成', tone: 'plain' })
  return out
})

/** 互动数：只显示后端确实给出的数字（缺项不补 0） */
const stats = computed<{ label: string; value: string }[]>(() => {
  const raw = props.detail?.stats
  if (!raw) return []
  const out: { label: string; value: string }[] = []
  const push = (label: string, value: unknown): void => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return
    out.push({ label, value: formatCount(value) })
  }
  push('赞', raw.likes)
  push('评', raw.comments)
  push('藏', raw.bookmarks)
  push('看', raw.views)
  return out
})

/** 大数压缩：1200 → 1.2k，避免右栏被长数字撑破 */
function formatCount(value: number): string {
  if (value >= 10000) return (value / 10000).toFixed(1).replace(/\.0$/, '') + 'w'
  if (value >= 1000) return (value / 1000).toFixed(1).replace(/\.0$/, '') + 'k'
  return String(Math.trunc(value))
}
</script>

<template>
  <div class="info" id="detailInfoPanel">
    <div class="info__scroll" tabindex="0" role="region" aria-label="作品信息">
      <!-- 作者卡：有 author_info 用档案，缺失时降级为 viewer 里的作者昵称 -->
      <div class="info__author">
        <span class="info__avatar" :class="{ 'has-img': !!avatarUrl }">
          <img
            v-if="avatarUrl"
            :src="avatarUrl"
            :alt="author + ' 头像'"
            loading="lazy"
            decoding="async"
            referrerpolicy="no-referrer"
            @error="avatarBroken = true"
          />
          <span v-else aria-hidden="true">{{ authorInitial }}</span>
        </span>
        <span class="info__author-main">
          <span class="info__author-name">{{ author }}</span>
          <span v-if="introduce" class="info__author-bio">{{ introduce }}</span>
          <span v-if="authorMeta" class="info__author-meta mono">{{ authorMeta }}</span>
        </span>
      </div>

      <h2 class="info__title" id="lbTitle">{{ title }}</h2>
      <p class="info__meta mono" id="lbMeta">{{ meta }}</p>

      <ul v-if="pills.length" class="info__pills">
        <li
          v-for="pill in pills"
          :key="pill.label"
          class="info__pill"
          :class="'info__pill--' + pill.tone"
        >
          {{ pill.label }}
        </li>
      </ul>

      <p v-if="text" class="info__text">{{ text }}</p>

      <ul v-if="tags.length" class="info__tags" aria-label="话题">
        <li v-for="tag in tags" :key="tag" class="info__tag">#{{ tag }}</li>
      </ul>

      <p v-if="stats.length || timeText" class="info__facts mono">
        <span v-for="row in stats" :key="row.label" class="info__fact">
          <b>{{ row.value }}</b>{{ row.label }}
        </span>
        <span v-if="timeText" class="info__fact info__fact--time">{{ timeText }}</span>
      </p>

      <p v-if="detailLoading" class="info__hint mono" role="status">作品信息加载中…</p>
      <p v-else-if="detailFailed" class="info__hint mono" role="status">
        作品信息加载失败 · 仅显示当前帧
      </p>

      <section v-if="moreWorks.length" class="info__more" aria-label="同作者更多作品">
        <p class="info__more-head">
          <span class="info__more-title">更多来自 TA</span>
          <span class="info__more-note mono">同页来源</span>
        </p>
        <div class="info__more-grid">
          <button
            v-for="work in moreWorks"
            :key="work.key"
            class="info__more-item"
            type="button"
            :aria-label="'打开作品：' + work.title"
            :title="work.title"
            @click="emit('open-work', work.index)"
          >
            <img
              :src="work.thumb"
              alt=""
              loading="lazy"
              decoding="async"
              referrerpolicy="no-referrer"
            />
          </button>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
/* 右栏（桌面）/ 底部抽屉内容（≤960，抽屉外框与位移由壳负责） */
.info {
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
  flex: 1 1 auto;
  background: var(--surface);
}

.info__scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  /* 抽屉内滚动不把滚动传给底层画廊 */
  overscroll-behavior: contain;
  padding: 16px 18px calc(18px + env(safe-area-inset-bottom));
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.info__scroll:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}

/* ---------- 作者卡：0 9px 非对称头像 + 相框描边 ---------- */
.info__author {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  min-width: 0;
}

.info__avatar {
  flex: 0 0 auto;
  display: grid;
  place-items: center;
  width: 44px;
  height: 44px;
  overflow: hidden;
  border-radius: var(--r-avatar);
  border: 2px solid var(--accent);
  background: var(--surface-3);
  color: var(--ink);
  font-family: var(--condensed);
  font-size: 18px;
  line-height: 1;
}

.info__avatar.has-img { border-color: var(--line-strong); }
.info__avatar img { width: 100%; height: 100%; object-fit: cover; display: block; }

.info__author-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.info__author-name {
  font-family: var(--sans);
  font-size: 14px;
  font-weight: 600;
  color: var(--ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.info__author-bio {
  font-size: 12px;
  line-height: 1.5;
  color: var(--muted);
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}

.info__author-meta {
  font-size: 10.5px;
  letter-spacing: 0.06em;
  color: var(--ink-3);
}

/* ---------- 标题 / 副标题 ---------- */
.info__title {
  margin: 0;
  font-family: var(--sans);
  font-size: 18px;
  font-weight: 700;
  line-height: 1.35;
  letter-spacing: 0.01em;
  color: var(--ink);
  overflow-wrap: anywhere;
}

.info__meta {
  margin: 0;
  font-size: 10.5px;
  letter-spacing: 0.1em;
  color: var(--muted);
}

/* ---------- pills / 正文 / 话题 ---------- */
.info__pills,
.info__tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.info__pill {
  padding: 2px 9px;
  border-radius: var(--r-chip);
  border: 1px solid var(--line-strong);
  background: var(--chip-bg);
  font-size: 11px;
  letter-spacing: 0.04em;
  color: var(--ink-2);
}

.info__pill--accent {
  border-color: var(--accent);
  color: var(--accent-ink);
  background: var(--accent-10);
}

.info__pill--danger {
  border-color: var(--danger);
  color: var(--danger);
  background: transparent;
}

.info__text {
  margin: 0;
  font-size: 13.5px;
  line-height: 1.7;
  color: var(--ink-2);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.info__tag {
  padding: 2px 8px;
  border-radius: var(--r-chip);
  background: var(--chip-bg);
  color: var(--ink-3);
  font-size: 11px;
}

/* ---------- 互动数 / 时间 ---------- */
.info__facts {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 12px;
  margin: 0;
  font-size: 11px;
  color: var(--muted);
}

.info__fact b {
  margin-right: 3px;
  font-family: var(--mono);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--ink);
}

.info__fact--time { margin-left: auto; }

.info__hint {
  margin: 0;
  font-size: 11px;
  letter-spacing: 0.06em;
  color: var(--muted);
}

/* ---------- 同作者更多作品：3 列预览 ---------- */
.info__more {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 10px;
  border-top: 1px solid var(--line);
}

.info__more-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  margin: 0;
}

.info__more-title {
  font-family: var(--sans);
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--ink-2);
}

.info__more-note { font-size: 10px; color: var(--placeholder); }

.info__more-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}

.info__more-item {
  position: relative;
  width: 100%;
  padding: 0;
  aspect-ratio: 1;
  overflow: hidden;
  border-radius: 4px 10px;
  border: 1px solid var(--line-card);
  background: var(--photo-bg);
  transition: transform var(--dur-2) var(--ease-out), border-color var(--dur-2) var(--ease-out);
}

.info__more-item img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

@media (hover: hover) and (pointer: fine) {
  .info__more-item:hover {
    transform: translateY(-2px);
    border-color: var(--accent);
  }
}

@media (pointer: coarse) {
  .info__more-item:active { transform: scale(0.96); }
}

/* ≤960：底部抽屉 62% 高，内容更紧凑，并给抓手留出顶部空间 */
@media (max-width: 960px) {
  .info__scroll {
    /* 顶部留出抓手高度（抓手是壳里的 34px sibling，这里再留 10px 呼吸位，
       内容不贴抓手；底部让开 home 指示条） */
    padding: 10px 14px calc(16px + env(safe-area-inset-bottom));
    gap: 10px;
  }

  .info__title { font-size: 16px; }
  .info__avatar { width: 40px; height: 40px; }
}

/* ≤639：手机底部抽屉（390 / 360 宽）—— 标题收一号、pills 换行不挤、互动行不溢出、
   作者卡窄屏不压扁（introduce 两行省略号）、更多作品网格 2 列、底部让开 home 指示条。 */
@media (max-width: 639px) {
  .info__scroll {
    padding: 10px 12px calc(14px + env(safe-area-inset-bottom));
    gap: 9px;
  }

  /* 作者卡：头像 40px 固定，正文区 min-width:0（started in .info__author-main） */
  .info__author { gap: 10px; }
  .info__author-name { font-size: 13.5px; }
  .info__author-bio {
    font-size: 11.5px;
    line-height: 1.45;
    -webkit-line-clamp: 2;
    overflow-wrap: anywhere;
  }
  .info__author-meta { font-size: 10px; }

  .info__title {
    font-size: 15px;
    line-height: 1.38;
    /* 极端长标题最多 3 行，避免把互动数 / 正文顶出首屏 */
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 3;
    overflow: hidden;
  }
  .info__meta { font-size: 10px; letter-spacing: 0.06em; overflow-wrap: anywhere; }

  /* pills / 话题：换行 + 行距，长文案自己断行不横向溢出 */
  .info__pills,
  .info__tags { gap: 5px; }
  .info__pill,
  .info__tag { max-width: 100%; overflow-wrap: anywhere; }

  .info__text { font-size: 13px; line-height: 1.65; }

  /* 互动数 + 时间：允许换行，数字不折行，时间不再 margin-left:auto（窄屏会被挤到边缘） */
  .info__facts {
    gap: 4px 10px;
    font-size: 10.5px;
    min-width: 0;
    max-width: 100%;
  }
  .info__fact { white-space: nowrap; }
  .info__fact--time { margin-left: 0; }

  .info__more-note { font-size: 9.5px; }
}

/* ≤480（360 / 390 手机）：更多来自 TA 从 3 列改 2 列，封面不至于小成邮票 */
@media (max-width: 480px) {
  .info__more-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 6px;
  }
}
</style>
