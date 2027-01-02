<script setup lang="ts">
/**
 * ContextBar —— 上下文横幅（搜索词 / 作者主页 / 收藏夹）
 *
 * 契约（GalleryView 按此 import 与传参，勿改名）：
 *   props : mode('search' | 'author' | 'favorites' | '') / title? / subtitle? / count?
 *   emits : exit
 *
 * - mode 为空串时不渲染（调用方无需再包 v-if）。
 * - 关键词、结果数全部由调用方从 gallery / feed 传入，组件内不读取 store、不发请求。
 * - 只有文案区是 role=status（aria-live=polite），退出按钮留在 live region 之外，
 *   避免读屏在每次播报时把按钮也念一遍。
 * - 进入动画：translateY(-8px) → 0 + opacity，--dur-panel / --ease-out（key=mode 重播）。
 */
import { computed } from 'vue'

type ContextMode = 'search' | 'author' | 'favorites' | ''

interface ModeCopy {
  /** 顶部拉丁小标（mono / uppercase） */
  eyebrow: string
  /** 调用方没给 title 时的兜底标题 */
  fallbackTitle: string
  /** 计数的量词后缀 */
  countUnit: string
  /** 退出按钮可见文案 */
  exitText: string
  /** 退出按钮 aria-label（比可见文案更完整） */
  exitLabel: string
}

const COPY: Record<Exclude<ContextMode, ''>, ModeCopy> = {
  search: {
    eyebrow: 'SEARCH / 搜索',
    fallbackTitle: '搜索结果',
    countUnit: '条结果',
    exitText: '退出搜索',
    exitLabel: '退出搜索，回到默认信息流'
  },
  author: {
    eyebrow: 'AUTHOR / 作者',
    fallbackTitle: '作者作品',
    countUnit: '件作品',
    exitText: '退出作者',
    exitLabel: '退出作者主页'
  },
  favorites: {
    eyebrow: 'FAVORITES / 收藏',
    fallbackTitle: '收藏夹',
    countUnit: '件收藏',
    exitText: '清除筛选',
    exitLabel: '清除收藏夹内的本地筛选'
  }
}

const props = defineProps<{
  mode: ContextMode
  title?: string
  subtitle?: string
  count?: number
}>()

const emit = defineEmits<{ exit: [] }>()

const copy = computed<ModeCopy | null>(() => (props.mode ? COPY[props.mode] : null))
const heading = computed(() => props.title?.trim() || copy.value?.fallbackTitle || '')
const sub = computed(() => props.subtitle?.trim() || '')
const countText = computed(() => {
  const unit = copy.value?.countUnit
  const value = props.count
  if (!unit || typeof value !== 'number' || !Number.isFinite(value) || value < 0) return ''
  return `${Math.round(value).toLocaleString('zh-CN')} ${unit}`
})
</script>

<template>
  <div v-if="copy" :key="mode" class="ctx-bar" :data-mode="mode">
    <div class="ctx-bar__text">
      <p class="ctx-bar__eyebrow">{{ copy.eyebrow }}</p>
      <p class="ctx-bar__summary" role="status" aria-live="polite">
        <span class="ctx-bar__title">{{ heading }}</span>
        <span v-if="countText" class="ctx-bar__count">{{ countText }}</span>
      </p>
      <p v-if="sub" class="ctx-bar__sub">{{ sub }}</p>
    </div>
    <button
      type="button"
      class="ctx-bar__exit"
      :aria-label="copy.exitLabel"
      @click="emit('exit')"
    >
      <svg class="ic" aria-hidden="true" focusable="false"><use href="#i-x" /></svg>
      <span>{{ copy.exitText }}</span>
    </button>
  </div>
</template>

<style scoped>
.ctx-bar {
  position: relative;
  z-index: var(--z-context);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--s2) var(--s3);
  min-height: 54px;
  padding: 8px 12px 8px 14px;
  background: var(--surface);
  border: 1px solid var(--line-strong);
  border-left: 3px solid var(--accent);
  box-shadow: inset 1px 1px 0 var(--bevel-top);
  animation: ctx-bar-in var(--dur-panel) var(--ease-out) both;
}

.ctx-bar__text {
  display: grid;
  gap: 2px;
  flex: 1 1 220px;
  min-width: 0;
}

.ctx-bar__eyebrow {
  font-family: var(--mono);
  font-size: var(--fs-label-sm);
  font-weight: 500;
  letter-spacing: .18em;
  text-transform: uppercase;
  color: var(--accent);
}

.ctx-bar__summary {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  min-width: 0;
}

.ctx-bar__title {
  font-size: var(--fs-body);
  font-weight: 600;
  line-height: 1.35;
  color: var(--ink);
  overflow-wrap: anywhere;
}

.ctx-bar__count {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border: 1px solid var(--accent-38);
  border-radius: var(--r-chip);
  background: var(--accent-10);
  font-family: var(--mono);
  font-size: var(--fs-label);
  letter-spacing: .02em;
  white-space: nowrap;
  color: var(--accent);
}

.ctx-bar__sub {
  font-size: var(--fs-meta);
  line-height: 1.4;
  color: var(--muted);
}

.ctx-bar__exit {
  position: relative;
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 36px;
  padding: 0 12px;
  border: 1px solid var(--line-strong);
  border-radius: var(--r1);
  background: var(--chip-bg);
  font-size: var(--fs-meta);
  white-space: nowrap;
  color: var(--ink-2);
  transition: color var(--dur-2) var(--ease-out), border-color var(--dur-2) var(--ease-out),
    background-color var(--dur-2) var(--ease-out);
}

.ctx-bar__exit .ic {
  width: 14px;
  height: 14px;
}

@media (hover: hover) and (pointer: fine) {
  .ctx-bar__exit:hover {
    color: var(--accent);
    border-color: var(--accent);
    background: var(--accent-10);
  }
}

@media (pointer: coarse) and (prefers-reduced-motion: no-preference) {
  .ctx-bar__exit:active {
    transform: scale(.95);
    transition: transform var(--dur-1) var(--ease-snappy);
  }
}

/* ≤960px 触屏命中区补偿：36px 本体 + 上下各 4px 伪元素 = 44px */
@media (max-width: 960px) {
  .ctx-bar__exit::after {
    content: '';
    position: absolute;
    left: 0;
    right: 0;
    top: -4px;
    bottom: -4px;
  }
}

@media (max-width: 600px) {
  .ctx-bar {
    padding: 8px 10px 8px 12px;
    gap: 6px 8px;
  }
  /* 窄屏：文案列可压缩到 150px，退出按钮留在同一行（原先被挤到第二行，横条高 96px） */
  .ctx-bar__text { flex: 1 1 150px; }
  /* 副标题最多两行，再长省略，不让上下文条吃满一屏 */
  .ctx-bar__sub {
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .ctx-bar__exit { min-height: 40px; padding: 0 10px; font-size: var(--fs-label); }
}

@keyframes ctx-bar-in {
  from {
    opacity: 0;
    transform: translateY(-8px);
  }

  to {
    opacity: 1;
    transform: translateY(0);
  }
}

@media (prefers-reduced-motion: reduce) {
  .ctx-bar {
    animation: none;
  }

  .ctx-bar__exit {
    transition: none;
  }
}
</style>
