import { defineStore } from 'pinia'
import { computed, ref } from 'vue'

export interface ViewerItem {
  url: string
  title: string
  author: string
  post_url: string
  provider: string
  post_id: string
  game: string
  source: string
  width: number | null
  height: number | null
  /** 这张图在该帖里的序号 / 总数 */
  index: number
  total: number
  /** 灯箱副标题：游戏 · 来源 */
  crumb: string
  /** 非空 = 这一帧是视频帖的封面，灯箱需按 video_id 懒加载详情取播放直链 */
  video_id?: string | null
}

export const useViewerStore = defineStore('viewer', () => {
  const items = ref<ViewerItem[]>([])
  const index = ref(0)
  const open = ref(false)

  const current = computed<ViewerItem | null>(() => items.value[index.value] ?? null)
  const counter = computed(() => {
    const total = items.value.length
    const position = Math.min(index.value + 1, Math.max(total, 1))
    const pad = (value: number) => String(value).padStart(3, '0')
    return `${pad(position)} / ${pad(total)}`
  })

  function show(list: ViewerItem[], startIndex = 0): void {
    if (!list.length) return
    items.value = list.slice()
    const safe = Number.isFinite(startIndex) ? Math.trunc(startIndex) : 0
    index.value = safe >= 0 && safe < list.length ? safe : 0
    open.value = true
  }

  function close(): void {
    open.value = false
  }

  function step(delta: number): void {
    const total = items.value.length
    if (!total) return
    index.value = (index.value + delta + total) % total
  }

  function sync(list: ViewerItem[]): void {
    items.value = list.slice()
    if (!items.value.length) {
      close()
      return
    }
    if (index.value >= items.value.length) index.value = items.value.length - 1
  }

  return { items, index, open, current, counter, show, close, step, sync }
})
