<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { RouterLink } from 'vue-router'
import { fmtBytes, fmtDateTime, pad3 } from '@/lib/format'
import { downloadImage, saveBlob } from '@/lib/download'
import { useFavoritesStore } from '@/stores/favorites'
import { useGalleryStore } from '@/stores/gallery'
import { useSettingsStore } from '@/stores/settings'
import { useToastStore } from '@/stores/toast'
import { useViewerStore } from '@/stores/viewer'
import type { ViewerItem } from '@/stores/viewer'
import ConfirmDialog from '@/components/ConfirmDialog.vue'
import PhotoCard from '@/components/PhotoCard.vue'
import SkeletonGrid from '@/components/SkeletonGrid.vue'
import StateBlock from '@/components/StateBlock.vue'

const favorites = useFavoritesStore()
const gallery = useGalleryStore()
const settings = useSettingsStore()
const viewer = useViewerStore()
const toast = useToastStore()

const fileInput = ref<HTMLInputElement | null>(null)
const confirmClear = ref(false)

const providerNames = computed(() =>
  Object.fromEntries(gallery.providers.map((provider) => [provider.id, provider.name]))
)

function providerLabel(provider: string): string {
  return providerNames.value[provider] || provider || '未知来源'
}

function displayName(name: string): string {
  return providerNames.value[name] || name
}

function openFavorite(url: string): void {
  const list: ViewerItem[] = favorites.items.map((item, index) => ({
    url: item.url,
    title: item.title,
    author: item.author,
    post_url: item.post_url,
    provider: item.provider,
    post_id: item.post_id,
    game: item.game,
    source: item.source,
    width: item.width,
    height: item.height,
    index: index + 1,
    total: favorites.items.length,
    crumb: [displayName(item.provider), item.game, item.source].filter(Boolean).join(' · ')
  }))
  const index = favorites.items.findIndex((item) => item.url === url)
  viewer.show(list, index < 0 ? 0 : index)
}

async function downloadFavorite(url: string, provider: string): Promise<void> {
  try {
    const mode = await downloadImage(url, provider)
    toast.push(mode === 'relay' ? '已交给服务端中转下载' : '已开始下载')
  } catch (cause) {
    toast.push(cause instanceof Error ? cause.message : '下载失败', 'error')
  }
}

function exportJson(): void {
  if (!favorites.items.length) {
    toast.push('还没有收藏可导出', 'error')
    return
  }
  const stamp = new Date().toISOString().slice(0, 10)
  saveBlob(
    new Blob([favorites.exportJson()], { type: 'application/json' }),
    `cosgallery-favorites-${stamp}.json`
  )
  toast.push(`已导出 ${favorites.count} 条收藏`)
}

function pickImport(): void {
  fileInput.value?.click()
}

async function onFileChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  try {
    const text = await file.text()
    const result = await favorites.importJson(text)
    const bits = [`导入 ${result.added} 条`]
    if (result.skipped) bits.push(`已存在 ${result.skipped} 条`)
    if (result.invalid) bits.push(`无效 ${result.invalid} 条`)
    toast.push(bits.join(' · '))
  } catch {
    toast.push('导入失败：文件不是合法的收藏 JSON', 'error')
  }
}

async function removeFavorite(url: string): Promise<void> {
  try {
    await favorites.remove(url)
    toast.push('已取消收藏')
  } catch {
    toast.push('操作失败：存储不可用或空间不足', 'error')
  }
}

async function doClear(): Promise<void> {
  confirmClear.value = false
  try {
    await favorites.clear()
    toast.push('已清空收藏')
  } catch {
    toast.push('操作失败：存储不可用或空间不足', 'error')
  }
}

onMounted(async () => {
  await gallery.ensureMeta()
  try {
    await favorites.load()
  } catch {
    toast.push('操作失败：存储不可用或空间不足', 'error')
  }
})
</script>

<template>
  <header class="page-head">
    <div class="page-head__main">
      <p class="page-head__eyebrow eyebrow">ARCHIVE / FAVORITES</p>
      <h1 class="page-head__title">收藏</h1>
      <p class="page-head__sub">
        收藏保存在这台设备的浏览器里（IndexedDB），图片尽量缓存成 blob；缓存被浏览器回收时自动回落到远程地址。
      </p>
    </div>
    <div class="page-head__aside">
      <p class="head-stat">
        <span class="head-stat__num">{{ pad3(favorites.count) }}</span>
        <span class="head-stat__label">ITEMS</span>
      </p>
      <p class="head-stat">
        <span class="head-stat__num">{{ pad3(favorites.cachedCount) }}</span>
        <span class="head-stat__label">CACHED</span>
      </p>
    </div>
  </header>

  <div v-if="!favorites.ready" class="page-body">
    <SkeletonGrid :count="6" />
  </div>

  <template v-else>
    <div class="fav-tools">
      <div class="fav-tools__actions">
        <button class="btn btn--ghost" type="button" @click="exportJson">
          <svg class="ic"><use href="#i-download" /></svg>导出 JSON
        </button>
        <button class="btn btn--ghost" type="button" @click="pickImport">
          <svg class="ic"><use href="#i-upload" /></svg>导入 JSON
        </button>
        <button
          class="btn btn--ghost"
          type="button"
          :disabled="!favorites.count"
          @click="confirmClear = true"
        >
          <svg class="ic"><use href="#i-trash" /></svg>清空收藏
        </button>
        <input
          ref="fileInput"
          class="sr-only"
          type="file"
          accept="application/json,.json"
          aria-label="选择收藏 JSON 文件"
          @change="onFileChange"
        />
      </div>
      <p class="fav-tools__note mono">
        占用 {{ fmtBytes(favorites.cachedBytes) }} / 配额 {{ fmtBytes(favorites.quotaBytes) }}
      </p>
    </div>

    <div class="stats">
      <div class="stat">
        <span class="stat__num">{{ favorites.count }}</span>
        <span class="stat__label">收藏 / ITEMS</span>
      </div>
      <div class="stat">
        <span class="stat__num">{{ favorites.cachedCount }}</span>
        <span class="stat__label">缓存图片 / CACHED</span>
      </div>
      <div class="stat">
        <span class="stat__num">{{ fmtBytes(favorites.cachedBytes) }}</span>
        <span class="stat__label">占用 / USAGE</span>
      </div>
      <div class="stat">
        <span class="stat__num">{{ favorites.cachedPercent }}%</span>
        <span class="stat__label">配额占比 / QUOTA</span>
      </div>
    </div>

    <StateBlock
      v-if="!favorites.items.length"
      eyebrow="ARCHIVE / 空"
      title="还没有收藏"
      text="在画廊点击照片右下角的心形，就能把作品留在这里。"
    >
      <RouterLink class="btn btn--accent" to="/gallery">去画廊看看</RouterLink>
    </StateBlock>

    <div v-else class="masonry">
      <PhotoCard
        v-for="(item, index) in favorites.items"
        :key="item.key"
        :src="favorites.displayUrl(item.url, item.provider, settings.imageMode)"
        :original-url="item.url"
        :title="item.title"
        :author="item.author"
        :provider="item.provider"
        :post-url="item.post_url"
        :no="pad3(index + 1)"
        :meta="providerLabel(item.provider) + ' · ' + fmtDateTime(item.created_at)"
        info
        mode="fav"
        @open="openFavorite(item.url)"
        @download="downloadFavorite(item.url, item.provider)"
        @favorite="removeFavorite(item.url)"
        @unfavorite="removeFavorite(item.url)"
      />
    </div>
  </template>

  <ConfirmDialog
    :open="confirmClear"
    title="清空收藏"
    :message="'将删除本机浏览器里的 ' + favorites.count + ' 条收藏与已缓存的图片，无法撤销。'"
    confirm-label="清空"
    @confirm="doClear"
    @cancel="confirmClear = false"
  />
</template>
