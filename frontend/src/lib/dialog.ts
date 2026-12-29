import { nextTick, onBeforeUnmount, watch } from 'vue'
import type { Ref } from 'vue'

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])'
].join(',')

interface DialogStackEntry {
  close: () => void
}

/** 全局弹窗栈：Escape 只交给最上层弹窗，避免穿透触发其它弹窗或全局快捷键 */
const dialogStack: DialogStackEntry[] = []
let globalKeyHandlerInstalled = false

function onGlobalKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return
  const top = dialogStack[dialogStack.length - 1]
  if (!top) return
  event.preventDefault()
  event.stopImmediatePropagation()
  top.close()
}

function pushStack(entry: DialogStackEntry): void {
  dialogStack.push(entry)
  if (!globalKeyHandlerInstalled) {
    window.addEventListener('keydown', onGlobalKeydown, true)
    globalKeyHandlerInstalled = true
  }
}

function removeStack(entry: DialogStackEntry): void {
  const index = dialogStack.indexOf(entry)
  if (index >= 0) dialogStack.splice(index, 1)
  if (!dialogStack.length && globalKeyHandlerInstalled) {
    window.removeEventListener('keydown', onGlobalKeydown, true)
    globalKeyHandlerInstalled = false
  }
}

/**
 * 从弹窗根节点往上走到 body，对沿途每个祖先节点的「兄弟子树」设置 inert，
 * 这样即使弹窗位于 .app / <main> 内部，也不会把弹窗自身的祖先设为 inert。
 */
function collectInertTargets(rootEl: HTMLElement): HTMLElement[] {
  const result: HTMLElement[] = []
  let current: HTMLElement | null = rootEl
  while (current && current !== document.body) {
    const parent: HTMLElement | null = current.parentElement
    if (!parent) break
    for (const sibling of Array.from(parent.children)) {
      if (sibling instanceof HTMLElement && sibling !== current) {
        result.push(sibling)
      }
    }
    current = parent
  }
  return result
}

export interface DialogA11yOptions {
  /** 弹窗内点击遮罩自身（event.target === event.currentTarget）时触发 onClose */
  backdropClose?: boolean
}

/**
 * 弹窗可达性：初始聚焦、Tab 焦点圈定、背景 inert、Escape 关闭（只关最顶层）、关闭归还焦点。
 * 模板侧配合给根节点绑定 :inert="!open" 即可。
 */
export function useDialogA11y(
  open: Ref<boolean>,
  root: Ref<HTMLElement | null>,
  onClose: () => void,
  options: DialogA11yOptions = {}
): { onBackdropClick: (event: MouseEvent) => void } {
  let triggerEl: HTMLElement | null = null
  let inertedEls: { el: HTMLElement; hadInert: boolean }[] = []
  const stackEntry: DialogStackEntry = { close: onClose }

  function getFocusable(): HTMLElement[] {
    const el = root.value
    if (!el) return []
    return Array.from(el.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
      (node) => node.offsetParent !== null || node.getClientRects().length > 0
    )
  }

  function setBackgroundInert(active: boolean): void {
    if (active) {
      inertedEls = []
      if (!root.value) return
      for (const el of collectInertTargets(root.value)) {
        inertedEls.push({ el, hadInert: el.inert })
        el.inert = true
      }
    } else {
      for (const entry of inertedEls) entry.el.inert = entry.hadInert
      inertedEls = []
    }
  }

  function onKeydown(event: KeyboardEvent): void {
    if (!open.value || event.key !== 'Tab') return
    const focusables = getFocusable()
    const container = root.value
    if (!container) return
    if (!focusables.length) {
      event.preventDefault()
      container.focus()
      return
    }
    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    const active = document.activeElement as HTMLElement | null
    if (event.shiftKey && (active === first || !active || !container.contains(active))) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && (active === last || !active || !container.contains(active))) {
      event.preventDefault()
      first.focus()
    }
  }

  watch(
    open,
    (isOpen, wasOpen) => {
      if (isOpen && !wasOpen) {
        triggerEl = (document.activeElement as HTMLElement | null) ?? null
        pushStack(stackEntry)
        void nextTick(() => {
          if (!open.value || !root.value) return
          setBackgroundInert(true)
        })
        document.addEventListener('keydown', onKeydown)
        void nextTick(() => {
          const container = root.value
          if (!open.value || !container) return
          const preferred =
            container.querySelector<HTMLElement>('[data-dialog-initial-focus]') ||
            container.querySelector<HTMLElement>('#lbClose, .modal__actions .btn, #drawerClose, button:not([disabled]), a[href]')
          const target = preferred || getFocusable()[0]
          if (target) target.focus()
          else {
            if (!container.hasAttribute('tabindex')) container.setAttribute('tabindex', '-1')
            container.focus()
          }
        })
      } else if (!isOpen && wasOpen) {
        removeStack(stackEntry)
        document.removeEventListener('keydown', onKeydown)
        setBackgroundInert(false)
        const prev = triggerEl
        if (prev && typeof prev.focus === 'function' && document.contains(prev)) {
          void nextTick(() => {
            if (document.contains(prev)) prev.focus()
          })
        }
        triggerEl = null
      }
    },
    { immediate: true }
  )

  onBeforeUnmount(() => {
    removeStack(stackEntry)
    document.removeEventListener('keydown', onKeydown)
    setBackgroundInert(false)
  })

  function onBackdropClick(event: MouseEvent): void {
    if (!options.backdropClose || !open.value) return
    if (event.target === event.currentTarget) onClose()
  }

  return { onBackdropClick }
}