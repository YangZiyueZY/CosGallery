<script setup lang="ts">
import { computed } from 'vue'
import { RouterLink, useRoute } from 'vue-router'
import LevelBar from '@/components/LevelBar.vue'
import { useSettingsStore } from '@/stores/settings'

/**
 * MastheadBar —— 方案 B 两行页头（桌面端常驻，≤720px 收成「品牌 + 图标 + 菜单」）。
 *
 * 结构：
 *   .masthead__ribbon   顶部 3.5px 黄黑斜纹警条
 *   .mh-top             行 1：品牌 / LV 徽章位 / 搜索位（#search slot）/ 收藏·连播 / 刷新·设置·主题 / 状态
 *   .mh-sub             行 2：#sub slot（频道 tabs + 排序分段由外部 Teleport 传入；没人传时整行高度 0）
 *
 * 吸顶与滚动隐藏：本组件不是 position:sticky，也不接管滚动。
 *   App.vue 在 .scroll-area 上用 passive 监听，按阈值（向下累计 ≥24 / 向上累计 ≤-28 / 距顶 ≤48）
 *   把 collapsed / scrolled 传进来；页头是 .app 这个 flex 列里的固定项，只做 transform 位移。
 *
 * 无障碍：图标按钮全部有 aria-label；可切换项带 aria-pressed；菜单按钮带 aria-expanded / aria-controls。
 */
withDefaults(
  defineProps<{
    statusText: string
    statusTone: 'pending' | 'ok' | 'down'
    drawerOpen: boolean
    /** 向下累计 ≥24px 后收起（由 App.vue 判定） */
    collapsed?: boolean
    /** 已离开顶部（>16px）：加深底边阴影 */
    scrolled?: boolean
    /** 收藏数量：>0 时显示在收藏夹按钮上 */
    favoritesCount?: number
    /** 自动连播开关状态（状态源在上层：settings.autoplay） */
    autoplay?: boolean
  }>(),
  {
    collapsed: false,
    scrolled: false,
    favoritesCount: 0,
    autoplay: false
  }
)

const emit = defineEmits<{ menu: []; refresh: []; 'toggle-autoplay': [] }>()

const route = useRoute()
const settings = useSettingsStore()

/**
 * 画廊路由会异步把频道行 Teleport 到第二行（#mastheadSub）。
 * 这里先按实测高度（54px）预留，避免频道行到达时整页内容下移（CLS）。
 */
const reserveSub = computed(() => route.name === 'gallery')

const isDark = computed(() => settings.theme === 'dark')
const themeLabel = computed(() => (isDark.value ? '切换到白日写真（亮色）' : '切换到夜间展廊（暗色）'))

function toggleTheme(): void {
  settings.setTheme(isDark.value ? 'light' : 'dark')
}
</script>

<template>
  <header
    class="masthead"
    id="masthead"
    :class="{ 'is-hidden': collapsed, 'is-scrolled': scrolled }"
  >
    <div class="masthead__ribbon" aria-hidden="true" />

    <div class="mh-inner">
      <div class="mh-top">
        <RouterLink
          class="brand"
          to="/gallery"
          data-route="gallery"
          aria-label="COS 档案 · 返回画廊"
        >
          <span class="brand__mark" aria-hidden="true">
            <svg
              viewBox="0 0 28 28"
              fill="none"
              stroke="currentColor"
              stroke-width="1.9"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path d="M4.5 10V4.5H10M18 4.5h5.5V10M23.5 18v5.5H18M10 23.5H4.5V18" />
              <rect class="brand__focus" x="11.4" y="11.4" width="5.2" height="5.2" rx="1.2" />
            </svg>
          </span>
          <span class="brand__text">
            <span class="brand__name">COS 档案</span>
            <span class="brand__sub">写真展廊</span>
          </span>
        </RouterLink>

        <!-- LV 徽章位：LevelBar 自己读 profile store（cosgallery:xp:v1），紧凑态只用徽章 + 进度条 -->
        <div class="mh-level" id="levelBadge">
          <LevelBar compact aria-label="本地等级进度" />
        </div>

        <!-- 搜索位：留给 SearchBox（本波搜索表单仍在 GalleryView 页内，这里只留位） -->
        <div class="mh-search" id="mastheadSearch">
          <slot name="search" />
        </div>

        <div class="mh-actions" role="group" aria-label="快捷操作">
          <RouterLink
            class="mh-btn"
            to="/favorites"
            data-route="favorites"
            aria-label="收藏夹"
            :aria-current="route.path === '/favorites' ? 'page' : undefined"
            :class="{ 'is-active': route.path === '/favorites' }"
          >
            <svg class="ic" aria-hidden="true"><use href="#i-heart" /></svg>
            <span class="mh-btn__label">收藏</span>
            <span v-if="favoritesCount > 0" class="mh-btn__count mono">{{ favoritesCount }}</span>
          </RouterLink>

          <button
            class="mh-btn"
            id="mastheadAutoplay"
            type="button"
            aria-label="自动连播"
            title="自动连播"
            :aria-pressed="autoplay ? 'true' : 'false'"
            :class="{ 'is-on': autoplay }"
            @click="emit('toggle-autoplay')"
          >
            <svg class="ic" aria-hidden="true"><use href="#i-play" /></svg>
            <span class="mh-btn__label">连播</span>
          </button>

          <button
            class="mh-btn"
            id="mastheadRefresh"
            type="button"
            aria-label="刷新列表"
            title="刷新列表"
            @click="emit('refresh')"
          >
            <svg class="ic" aria-hidden="true"><use href="#i-refresh" /></svg>
            <span class="mh-btn__label">刷新</span>
          </button>

          <RouterLink
            class="mh-btn"
            to="/settings"
            data-route="settings"
            aria-label="设置"
            :aria-current="route.path === '/settings' ? 'page' : undefined"
            :class="{ 'is-active': route.path === '/settings' }"
          >
            <svg class="ic" aria-hidden="true"><use href="#i-sliders" /></svg>
            <span class="mh-btn__label">设置</span>
          </RouterLink>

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
        </div>

        <p class="mh-status" aria-live="polite">
          <span
            class="status-dot"
            :class="{ 'is-on': statusTone === 'ok', 'is-down': statusTone === 'down', 'is-pending': statusTone === 'pending' }"
            aria-hidden="true"
          />
          <span class="mh-status__text">{{ statusText }}</span>
        </p>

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

      <div v-if="$slots.sub" class="mh-sub" :class="{ 'is-reserved': reserveSub }">
        <slot name="sub" />
      </div>
    </div>
  </header>
</template>

<style scoped>
/*
 * 页头只在这里改：全局 style.css / gallery-theme.css 里的旧 .masthead 规则仍在，
 * 但 scoped 选择器优先级更高（.masthead[data-v-xxx]），足以覆盖背景、边框与高度。
 * 注意：不写 position:sticky —— 页头是 .app（flex 列）的固定项，吸顶靠 App.vue
 * 把 .scroll-area 上移一个页头高度实现，滚动隐藏只是一次 transform。
 */
.masthead {
  flex: 0 0 auto;
  position: relative;
  z-index: var(--z-header);
  padding-top: env(safe-area-inset-top);
  background: var(--glass-solid);
  border-bottom: 1px solid var(--line);
  will-change: transform;
  transition: transform var(--dur-3) var(--ease-out), box-shadow var(--dur-2) var(--ease-out);
}

.masthead.is-hidden { transform: translateY(calc(-100% - 6px)); }
/* 页头收起时它已经在屏外：关掉模糊层，滚动中不再为它跑 backdrop render pass（零视觉变化） */
.masthead.is-hidden {
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
.masthead.is-scrolled { box-shadow: var(--shadow-float); border-bottom-color: var(--line-strong); }

/* 毛玻璃只在桌面（≥961px）开启，窄屏换不透明实底，避免常驻模糊拖累滚动帧率 */
@media (min-width: 961px) {
  .masthead {
    background: var(--glass-bg);
    backdrop-filter: blur(var(--masthead-blur, 14px)) saturate(1.15);
    -webkit-backdrop-filter: blur(var(--masthead-blur, 14px)) saturate(1.15);
  }
}

/* 一键切实底：<html data-masthead="solid"> → 不建模糊层（视觉=不透明页头，滚动最省） */
:root[data-masthead="solid"] .masthead {
  background: var(--glass-solid);
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}

/* 顶部警条：3.5px 黄黑斜纹 */
.masthead__ribbon {
  height: 3.5px;
  background-image: var(--hazard);
  background-size: 28px 100%;
}

.mh-inner {
  display: flex;
  flex-direction: column;
  gap: 0;
  max-width: var(--page-max);
  margin: 0 auto;
  padding: 0 var(--gutter);
}

.mh-top {
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 54px;
  min-width: 0;
}

/* ---------- 品牌（沿用 .brand 类名，只做方案 B 的收敛） ---------- */
.brand { gap: 10px; flex: 0 0 auto; }
.brand__mark {
  width: 32px;
  height: 32px;
  border-radius: 9px;
  background: var(--accent-10);
  border: 1px solid var(--accent-22);
  color: var(--accent);
}
.brand__mark svg { width: 21px; height: 21px; }
.brand__name { font-size: 17px; letter-spacing: .12em; color: var(--ink); }
.brand__sub { font-size: 9.5px; letter-spacing: .22em; color: var(--muted); }

/* ---------- LV 徽章位：LevelBar 紧凑态（窄屏隐藏，给品牌与按钮让位） ---------- */
.mh-level {
  display: flex;
  align-items: center;
  flex: 0 1 auto;
  min-width: 0;
  max-width: 220px;
}

/* ---------- 搜索位 ---------- */
.mh-search { display: flex; flex: 1 1 auto; min-width: 0; align-items: center; gap: 8px; }

/* ---------- 快捷操作 ---------- */
.mh-actions { display: flex; align-items: center; gap: 2px; flex: 0 0 auto; margin-left: auto; }

.mh-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
  height: 36px;
  padding: 0 10px;
  border-radius: 10px;
  border: 1px solid transparent;
  color: var(--ink-2);
  font-size: 12.5px;
  letter-spacing: .03em;
  white-space: nowrap;
  transition: color var(--dur-1) var(--ease-snappy), background var(--dur-1) var(--ease-snappy),
    border-color var(--dur-1) var(--ease-snappy);
}
.mh-btn .ic { width: 17px; height: 17px; }
.mh-btn.is-active,
.mh-btn.is-on { color: var(--accent-ink); background: var(--accent-10); border-color: var(--accent-22); }
.mh-btn__count {
  padding: 1px 5px;
  font-size: 10px;
  line-height: 1.4;
  border-radius: 999px;
  color: var(--on-accent);
  background: var(--accent);
}

.theme-toggle {
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  width: 36px;
  height: 36px;
  border-radius: 10px;
  border: 1px solid transparent;
  color: var(--ink-2);
  transition: color var(--dur-1) var(--ease-snappy), background var(--dur-1) var(--ease-snappy),
    border-color var(--dur-1) var(--ease-snappy);
}
.theme-toggle .ic { width: 18px; height: 18px; }

@media (hover: hover) and (pointer: fine) {
  .mh-btn:hover,
  .theme-toggle:hover { color: var(--accent-ink); background: var(--accent-10); border-color: var(--accent-22); }
}

/* 触屏：命中区撑到 44px（不允许 sticky hover） */
@media (pointer: coarse) {
  .mh-btn { height: 44px; min-width: 44px; justify-content: center; }
  .theme-toggle { width: 44px; height: 44px; }
}

.mh-status {
  display: flex;
  align-items: center;
  gap: 7px;
  flex: 0 0 auto;
  margin-left: 4px;
  padding-left: 14px;
  border-left: 1px solid var(--line);
  font-family: var(--mono);
  font-size: 10.5px;
  letter-spacing: .1em;
  color: var(--muted);
  white-space: nowrap;
}

/* 菜单按钮只在 ≤720px 出现（DrawerNav 降级为移动端抽屉） */
.menu-btn {
  display: none;
  place-items: center;
  flex: 0 0 auto;
  width: 44px;
  height: 44px;
  margin-left: 4px;
  border-radius: 12px;
  border: 1px solid var(--line);
  color: var(--ink);
}
@media (hover: hover) and (pointer: fine) {
  .menu-btn:hover { background: var(--surface-2); border-color: var(--line-strong); }
}

/* ---------- 第二行：频道 tabs + 排序分段（外部 Teleport 进来；空时高度 0） ---------- */
.mh-sub { display: flex; align-items: center; gap: 10px; min-width: 0; }
/* 画廊路由预留频道行高度：内容异步到达时不产生布局位移 */
.mh-sub.is-reserved { min-height: 54px; }

/* ---------- 响应式：961 / 720 / 480（断点登记见 tokens.css §7） ---------- */
@media (max-width: 960px) {
  .mh-status { display: none; }
  .mh-btn__label { display: none; }
  .mh-btn { padding: 0 9px; }
}

@media (max-width: 720px) {
  /* 左右留出刘海 / 圆角的安全区（桌面不动） */
  .mh-inner {
    padding-left: calc(14px + env(safe-area-inset-left));
    padding-right: calc(14px + env(safe-area-inset-right));
  }
  /* 首屏瘦身：行高 52 → 48，品牌图标 32 → 26，图标按钮保持 44px 命中区 */
  .mh-top { gap: 4px; min-height: 48px; }
  .brand { gap: 7px; }
  .brand__mark { width: 26px; height: 26px; border-radius: 8px; }
  .brand__mark svg { width: 17px; height: 17px; }
  .brand__name { font-size: 16px; letter-spacing: .1em; }
  .brand__sub { display: none; }
  .mh-level { display: none; }
  .mh-actions { gap: 0; }
  .mh-btn { height: 44px; min-width: 44px; padding: 0 8px; }
  .theme-toggle { width: 44px; height: 44px; }
  .menu-btn { display: grid; width: 44px; height: 44px; margin-left: 0; }
  /* 第二行（频道 + 排序 + 内容筛选）窄屏改成单行横向滚动，高度按一行预留 */
  .mh-sub.is-reserved { min-height: 50px; }
  /* 窄屏只留收藏与主题，其余（连播 / 刷新 / 设置）走抽屉菜单 */
  #mastheadAutoplay,
  #mastheadRefresh,
  a[data-route='settings'].mh-btn { display: none; }
}

@media (max-width: 480px) {
  .brand__name { font-size: 15px; letter-spacing: .1em; }
  .brand__mark { width: 28px; height: 28px; }
  .brand__mark svg { width: 18px; height: 18px; }
}
</style>
