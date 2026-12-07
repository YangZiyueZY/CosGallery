<script setup lang="ts">
import { RouterLink, useRoute } from 'vue-router'

defineProps<{
  pageLabel: string
  statusText: string
  statusTone: 'pending' | 'ok' | 'down'
  drawerOpen: boolean
}>()

const emit = defineEmits<{ menu: [] }>()
const route = useRoute()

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
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.1">
            <rect x="3.2" y="3.2" width="17.6" height="17.6" />
            <circle cx="12" cy="12" r="4.3" />
            <path d="M12 3.2v4.5M12 16.3v4.5M3.2 12h4.5M16.3 12h4.5" />
          </svg>
        </span>
        <span class="brand__text">
          <span class="brand__name">COS 档案</span>
          <span class="brand__sub">COSGALLERY</span>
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
        <span class="status-dot" :class="{ 'is-down': statusTone === 'down' }" aria-hidden="true" />
        <span class="masthead__status-text">{{ statusText }}</span>
      </p>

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
