<script setup lang="ts">
import { computed, ref } from 'vue'
import { RouterLink, useRoute } from 'vue-router'
import { useDialogA11y } from '@/lib/dialog'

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
    <div class="drawer__head">
      <span class="drawer__label">MENU / 导航</span>
      <button
        class="menu-btn"
        id="drawerClose"
        type="button"
        aria-label="关闭导航菜单"
        @click="emit('close')"
      >
        <span class="menu-btn__lines menu-btn__lines--close" aria-hidden="true"><i /><i /></span>
      </button>
    </div>
    <nav class="drawer__nav" aria-label="移动端主导航">
      <RouterLink
        v-for="link in links"
        :key="link.path"
        class="dnav"
        :class="{ 'is-active': route.path === link.path }"
        :to="link.path"
        :data-route="link.path.slice(1)"
        @click="emit('navigate', link.path)"
      >
        <span class="dnav__no">{{ link.num }}</span>
        <span class="dnav__cn">{{ link.cn }}</span>
        <span class="dnav__en">{{ link.en }}</span>
      </RouterLink>
    </nav>
    <div class="drawer__foot">
      <span
        class="status-dot"
        :class="{ 'is-on': statusTone === 'ok', 'is-down': statusTone === 'down', 'is-pending': statusTone === 'pending' }"
        aria-hidden="true"
      />
      <span>{{ statusText }}</span>
      <span class="drawer__ver mono">{{ version }}</span>
    </div>
  </div>
</template>