<script setup lang="ts">
import { computed } from 'vue'
import { RouterLink, useRoute } from 'vue-router'
import { useSettingsStore } from '@/stores/settings'

defineProps<{
  pageLabel: string
  statusText: string
  statusTone: 'pending' | 'ok' | 'down'
  drawerOpen: boolean
}>()

const emit = defineEmits<{ menu: [] }>()
const route = useRoute()
const settings = useSettingsStore()

const isDark = computed(() => settings.theme === 'dark')
const themeLabel = computed(() => (isDark.value ? '切换到白日写真（亮色）' : '切换到夜间展廊（暗色）'))

function toggleTheme(): void {
  settings.setTheme(isDark.value ? 'light' : 'dark')
}

const links = [
  { path: '/gallery', num: '01', label: '画廊' },
  { path: '/favorites', num: '02', label: '收藏' },
  { path: '/settings', num: '03', label: '设置' }
]
</script>

<template>
  <header class="masthead" id="masthead">
    <div class="masthead__inner">
      <RouterLink class="brand" to="/gallery" aria-label="COS 档案 · 返回画廊">
        <span class="brand__mark" aria-hidden="true">
          <svg viewBox="0 0 28 28" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
            <path d="M4.5 10V4.5H10M18 4.5h5.5V10M23.5 18v5.5H18M10 23.5H4.5V18" />
            <rect class="brand__focus" x="11.4" y="11.4" width="5.2" height="5.2" rx="1.2" />
          </svg>
        </span>
        <span class="brand__text">
          <span class="brand__name">COS 档案</span>
          <span class="brand__sub">写真展廊</span>
        </span>
      </RouterLink>

      <nav class="nav" aria-label="主导航">
        <RouterLink
          v-for="link in links"
          :key="link.path"
          class="nav__link"
          :class="{ 'is-active': route.path === link.path }"
          :to="link.path"
          :data-route="link.path.slice(1)"
        >
          <span class="nav__num">{{ link.num }}</span><span>{{ link.label }}</span>
        </RouterLink>
      </nav>

      <p class="masthead__status" aria-live="polite">
        <span
          class="status-dot"
          :class="{ 'is-on': statusTone === 'ok', 'is-down': statusTone === 'down', 'is-pending': statusTone === 'pending' }"
          aria-hidden="true"
        />
        <span class="masthead__status-text">{{ statusText }}</span>
      </p>

      <button
        class="theme-toggle"
        id="themeToggle"
        type="button"
        :aria-label="themeLabel"
        :title="themeLabel"
        :aria-pressed="isDark ? 'true' : 'false'"
        @click="toggleTheme"
      >
        <svg class="ic" aria-hidden="true"><use :href="isDark ? '#i-sun' : '#i-moon'" /></svg>
      </button>

      <div class="masthead__mobile">
        <span class="masthead__page">{{ pageLabel }}</span>
        <button
          class="menu-btn"
          id="menuBtn"
          type="button"
          aria-label="打开导航菜单"
          :aria-expanded="drawerOpen ? 'true' : 'false'"
          aria-controls="drawer"
          @click="emit('menu')"
        >
          <span class="menu-btn__lines" aria-hidden="true"><i /><i /></span>
        </button>
      </div>
    </div>
  </header>
</template>
