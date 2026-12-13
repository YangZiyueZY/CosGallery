<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { RouterView, useRoute } from 'vue-router'
import IconSprite from '@/components/IconSprite.vue'
import MastheadBar from '@/components/MastheadBar.vue'
import DrawerNav from '@/components/DrawerNav.vue'
import LightboxPane from '@/components/LightboxPane.vue'
import ToastHost from '@/components/ToastHost.vue'
import { fetchHealth } from '@/api'
import { useFavoritesStore } from '@/stores/favorites'
import { useGalleryStore } from '@/stores/gallery'
import { useViewerStore } from '@/stores/viewer'

const route = useRoute()
const viewer = useViewerStore()
const gallery = useGalleryStore()
const favorites = useFavoritesStore()

const drawerOpen = ref(false)
const statusTone = ref<'pending' | 'ok' | 'down'>('pending')
const statusText = ref('连接中')
const version = ref('v1.0.0')

const pageLabel = computed(() => (route.meta.label as string) || '画廊')

let healthTimer = 0

async function checkHealth(): Promise<void> {
  try {
    const health = await fetchHealth()
    statusTone.value = health.status === 'ok' ? 'ok' : 'down'
    statusText.value = health.status === 'ok' ? '服务正常' : '服务异常'
    version.value = `v${health.version}`
  } catch {
    statusTone.value = 'down'
    statusText.value = '服务离线'
  }
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    if (viewer.open) {
      viewer.close()
      return
    }
    if (drawerOpen.value) drawerOpen.value = false
    return
  }
  if (!viewer.open) return
  // 视频帧：←/→ 交给播放器做快退/快进（见 LightboxPane 的键盘处理），不切换帧
  if (viewer.current?.video_id) return
  if (event.key === 'ArrowRight') {
    event.preventDefault()
    viewer.step(1)
  } else if (event.key === 'ArrowLeft') {
    event.preventDefault()
    viewer.step(-1)
  }
}

watch(
  () => route.fullPath,
  () => {
    drawerOpen.value = false
    viewer.close()
  }
)

onMounted(() => {
  void checkHealth()
  healthTimer = window.setInterval(() => void checkHealth(), 60_000)
  void favorites.load()
  void gallery.ensureMeta()
  window.addEventListener('keydown', onKeydown)
})

onBeforeUnmount(() => {
  window.clearInterval(healthTimer)
  window.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <IconSprite />
  <div class="app">
    <MastheadBar
      :page-label="pageLabel"
      :status-text="statusText"
      :status-tone="statusTone"
      :drawer-open="drawerOpen"
      @menu="drawerOpen = !drawerOpen"
    />

    <div class="scroll-area" id="scrollArea" :class="{ 'is-locked': viewer.open }">
      <main class="page" id="page" tabindex="-1">
        <RouterView />
      </main>

      <footer class="site-foot">
        <div class="site-foot__inner">
          <p class="site-foot__copy">
            COS 档案 · 五源 Cos 画廊 <span class="mono">{{ version }}</span>
          </p>
          <p class="site-foot__note">
            图像版权归原作者所有 · 数据来自米游社 / 森空岛 / 库街区 / HoYoLAB / X (Twitter) 公开接口
          </p>
          <p class="site-foot__hint mono">← → 切换 · ESC 关闭 · 点击作品查看大图</p>
        </div>
      </footer>
    </div>
  </div>

  <DrawerNav
    :open="drawerOpen"
    :status-text="statusText"
    :version="version"
    @close="drawerOpen = false"
    @navigate="drawerOpen = false"
  />
  <ToastHost />
  <LightboxPane />
</template>
