<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { thumbUrlFor } from '@/api/client'
import type { ImageMode } from '@/stores/settings'
import type { ViewerItem } from '@/stores/viewer'
import type { FilmFrame } from './types'

/**
 * ThumbStrip —— 同帖胶片条（46×46、横向滚动、当前帧高亮）
 *
 * 规则（30-features §2.13 / 20-smoothness）：
 *   - 优先「同帖」帧；同帖只有 1 张时退回全部帧（保持旧行为）；上限 48 帧；
 *   - 缩略图一律走 thumbUrlFor(url, provider, imageMode, 160)，绝不拿原图当缩略图；
 *   - 不加 backdrop-filter / 大阴影；只换 opacity / transform；
 *   - 当前帧变化时把它滚进可视区（block:nearest / inline:center）。
 */
interface Props {
  items: ViewerItem[]
  index: number
  imageMode: ImageMode
}

const props = defineProps<Props>()

const emit = defineEmits<{
  (event: 'select', index: number): void
}>()

/** 上限：同帖最多 48 帧（与拆分前的 filmstrip 一致） */
const MAX_FRAMES = 48

const stripEl = ref<HTMLElement | null>(null)

const frames = computed<FilmFrame[]>(() => {
  const current = props.items[props.index]
  if (!current || props.items.length < 2) return []
  const all = props.items.map((entry, i) => ({ entry, i }))
  const samePost = all.filter(
    (row) => row.entry.post_id === current.post_id && row.entry.provider === current.provider
  )
  const chosen = samePost.length > 1 ? samePost : all
  return chosen.slice(0, MAX_FRAMES).map(({ entry, i }) => ({
    key: entry.url + '#' + i,
    index: i,
    src: thumbUrlFor(entry.url, entry.provider, props.imageMode, 160),
    active: i === props.index
  }))
})

/** 把当前帧滚进可视区（不滚动页面、平滑由 CSS 决定；jsdom 里 scrollIntoView 可能不存在） */
function revealActive(): void {
  const strip = stripEl.value
  if (!strip) return
  const active = strip.querySelector<HTMLElement>('.lb-film__item.is-active')
  if (!active) return
  active.scrollIntoView?.({ block: 'nearest', inline: 'center' })
}

watch(
  () => [props.index, frames.value.length] as const,
  () => {
    void nextTick(revealActive)
  }
)
</script>

<template>
  <div
    v-if="frames.length"
    ref="stripEl"
    class="lb-film"
    id="detailThumbStrip"
    role="group"
    aria-label="同帖缩略图胶片"
  >
    <button
      v-for="frame in frames"
      :key="frame.key"
      type="button"
      class="lb-film__item"
      :class="{ 'is-active': frame.active }"
      :aria-label="'跳到第 ' + (frame.index + 1) + ' 张'"
      :aria-current="frame.active ? 'true' : undefined"
      @click="emit('select', frame.index)"
    >
      <img :src="frame.src" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />
    </button>
  </div>
</template>

<style scoped>
/* 胶片条：独立 flex 行，不遮挡舞台；横向滚动、隐藏原生滚动条但保留键盘/触屏滚动 */
.lb-film {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 8px;
  padding: 8px 16px;
  overflow-x: auto;
  overflow-y: hidden;
  overscroll-behavior-x: contain;
  background: var(--surface-2);
  border-top: 1px solid var(--line);
  scrollbar-width: thin;
  scrollbar-color: var(--line-strong) transparent;
}

.lb-film::-webkit-scrollbar { height: 4px; }
.lb-film::-webkit-scrollbar-thumb { background: var(--line-strong); border-radius: 4px; }

/* 46×46 方框 + 参考站圆角 4px 10px；当前帧描边走强调色 */
.lb-film__item {
  flex: 0 0 auto;
  width: 46px;
  height: 46px;
  padding: 0;
  overflow: hidden;
  border-radius: 4px 10px;
  border: 2px solid transparent;
  background: var(--photo-bg);
  opacity: 0.56;
  transition: opacity var(--dur-2) var(--ease-out), transform var(--dur-2) var(--ease-out),
    border-color var(--dur-2) var(--ease-out);
}

.lb-film__item img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.lb-film__item.is-active {
  opacity: 1;
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-22);
}

@media (hover: hover) and (pointer: fine) {
  .lb-film__item:hover {
    opacity: 0.94;
    transform: translateY(-2px);
  }
}

@media (pointer: coarse) {
  .lb-film__item:active { transform: scale(0.95); }
}

@media (max-width: 960px) {
  .lb-film {
    padding: 6px 10px;
    gap: 6px;
  }
}

@media (max-width: 480px) {
  .lb-film__item {
    width: 40px;
    height: 40px;
  }
}
</style>
