<script setup lang="ts">
import { computed, ref } from 'vue'
import { RouterLink, useRoute } from 'vue-router'
import { useDialogA11y } from '@/lib/dialog'

/**
 * DrawerNav —— ≤720px 的移动端菜单抽屉（方案 B 视觉）。
 *
 * 桌面端（≥721px）整个抽屉 display:none：桌面导航留在 MastheadBar 的品牌 / 收藏 / 设置按钮上。
 * 断言依赖（不要改名）：#drawer、.is-open、aria-hidden、"true"/"false"、3 个 .dnav 且带 data-route。
 * 无障碍（焦点圈定 / 背景 inert / Esc / 关闭后归还焦点）继续走 lib/dialog.ts 的 useDialogA11y。
 */
const props = withDefaults(
  defineProps<{
    open: boolean
    statusText: string
    version: string
    statusTone?: 'pending' | 'ok' | 'down'
  }>(),
  { statusTone: 'pending' }
)

const emit = defineEmits<{ close: []; navigate: [path: string] }>()

const route = useRoute()
const rootEl = ref<HTMLElement | null>(null)
useDialogA11y(computed(() => props.open), rootEl, () => emit('close'))

const links = [
  { path: '/gallery', num: '01', cn: '画廊', en: 'GALLERY' },
  { path: '/favorites', num: '02', cn: '收藏', en: 'FAVORITES' },
  { path: '/settings', num: '03', cn: '设置', en: 'SETTINGS' }
]
</script>

<template>
  <div
    ref="rootEl"
    class="drawer"
    id="drawer"
    :class="{ 'is-open': open }"
    role="dialog"
    aria-modal="true"
    aria-label="导航菜单"
    :aria-hidden="open ? 'false' : 'true'"
    :inert="!open"
  >
    <div class="dw-ribbon" aria-hidden="true" />

    <div class="dw-head">
      <span class="dw-label mono">MENU / 导航</span>
      <button
        class="dw-close"
        id="drawerClose"
        type="button"
        aria-label="关闭导航菜单"
        @click="emit('close')"
      >
        <span class="menu-btn__lines menu-btn__lines--close" aria-hidden="true"><i /><i /></span>
      </button>
    </div>

    <nav class="dw-nav" aria-label="移动端主导航">
      <RouterLink
        v-for="link in links"
        :key="link.path"
        class="dnav"
        :class="{ 'is-active': route.path === link.path }"
        :to="link.path"
        :data-route="link.path.slice(1)"
        :aria-current="route.path === link.path ? 'page' : undefined"
        @click="emit('navigate', link.path)"
      >
        <span class="dnav__no mono">{{ link.num }}</span>
        <span class="dnav__cn">{{ link.cn }}</span>
        <span class="dnav__en mono">{{ link.en }}</span>
      </RouterLink>
    </nav>

    <div class="dw-foot">
      <span
        class="status-dot"
        :class="{ 'is-on': statusTone === 'ok', 'is-down': statusTone === 'down', 'is-pending': statusTone === 'pending' }"
        aria-hidden="true"
      />
      <span class="dw-status">{{ statusText }}</span>
      <span class="dw-ver mono">{{ version }}</span>
    </div>
  </div>
</template>

<style scoped>
/*
 * 抽屉只在这里改（scoped 优先级高于 style.css 的 .drawer 基础规则）。
 * ≤720px：全屏面板，从右滑入（translateX(100%) → 0），visibility 延迟切换避免过渡期误点。
 * ≥721px：不参与布局（display:none），桌面用页头里的按钮导航。
 */
.drawer {
  position: fixed;
  inset: 0;
  z-index: var(--z-drawer);
  display: flex;
  flex-direction: column;
  padding: calc(12px + env(safe-area-inset-top)) calc(20px + env(safe-area-inset-right)) calc(18px + env(safe-area-inset-bottom)) calc(20px + env(safe-area-inset-left));
  background-color: var(--bg);
  background-image: var(--dot-a), var(--dot-a);
  background-position: 0 0, 2.5px 2.5px;
  background-size: var(--dot-s) var(--dot-s);
  transform: translateX(100%);
  visibility: hidden;
  will-change: transform;
  transition: transform var(--dur-panel) var(--ease-out), visibility 0s linear var(--dur-panel);
}

.drawer.is-open {
  transform: none;
  visibility: visible;
  transition: transform var(--dur-panel) var(--ease-out), visibility 0s linear 0s;
}

@media (min-width: 721px) {
  .drawer { display: none; }
}

.dw-ribbon { height: 3.5px; background-image: var(--hazard); background-size: 28px 100%; }

.dw-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-top: 10px;
}

.dw-label {
  font-size: 10px;
  letter-spacing: .2em;
  text-transform: uppercase;
  color: var(--accent);
}

.dw-close {
  display: grid;
  place-items: center;
  width: 44px;
  height: 44px;
  border-radius: 12px;
  border: 1px solid var(--line);
  color: var(--ink);
}

.dw-nav {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  margin-top: 16px;
  border-top: 1px solid var(--line);
}

.dnav {
  display: flex;
  align-items: baseline;
  gap: 12px;
  /* 覆盖 gallery-theme.css 的 `margin: 4px -12px 0`：负外边距会把行撑到抽屉外，右侧英文标签被裁 */
  margin: 0;
  border-radius: 10px;
  min-height: 64px;
  padding: 18px 2px;
  border-bottom: 1px solid var(--line);
  transition: background var(--dur-1) var(--ease-snappy), color var(--dur-1) var(--ease-snappy);
}

.dnav__no { font-size: 11px; letter-spacing: .1em; color: var(--muted); }

.dnav__cn {
  font-family: var(--condensed);
  font-size: clamp(26px, 8vw, 34px);
  font-weight: 700;
  letter-spacing: .04em;
  line-height: 1;
  color: var(--ink);
}

.dnav__en {
  margin-left: auto;
  font-size: 9px;
  letter-spacing: .2em;
  text-transform: uppercase;
  color: var(--muted);
}

.dnav.is-active .dnav__cn,
.dnav.is-active .dnav__no { color: var(--accent-ink); }

@media (hover: hover) and (pointer: fine) {
  .dnav:hover { background: var(--accent-10); }
  .dw-close:hover { background: var(--surface-2); border-color: var(--line-strong); }
}

@media (pointer: coarse) {
  .dnav:active { transform: scale(.985); }
}

.dw-foot {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: 0 0 auto;
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px solid var(--line);
  font-family: var(--mono);
  font-size: 10px;
  letter-spacing: .1em;
  color: var(--muted);
}

.dw-ver { margin-left: auto; }
</style>
