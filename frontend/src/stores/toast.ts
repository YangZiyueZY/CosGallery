import { defineStore } from 'pinia'
import { ref } from 'vue'

export interface ToastItem {
  id: number
  message: string
  tone: 'info' | 'error'
}

let seq = 0

export const useToastStore = defineStore('toast', () => {
  const items = ref<ToastItem[]>([])

  function push(message: string, tone: 'info' | 'error' = 'info'): void {
    seq += 1
    const item: ToastItem = { id: seq, message, tone }
    items.value = [...items.value, item]
    window.setTimeout(() => dismiss(item.id), tone === 'error' ? 4200 : 2600)
  }

  function dismiss(id: number): void {
    items.value = items.value.filter((item) => item.id !== id)
  }

  return { items, push, dismiss }
})
