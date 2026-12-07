<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { imageUrl } from '@/api/client'
import { useFavoritesStore } from '@/stores/favorites'
import { useSettingsStore } from '@/stores/settings'
import { useToastStore } from '@/stores/toast'
import { useViewerStore } from '@/stores/viewer'
import { downloadImage } from '@/lib/download'

const viewer = useViewerStore()
const settings = useSettingsStore()
const favorites = useFavoritesStore()
const toast = useToastStore()

const broken = ref(false)
const busy = ref(false)

const item = computed(() => viewer.current)
const imgSrc = computed(() => (item.value ? imageUrl(item.value.url, settings.imageMode) : ''))
const faved = computed(() => (item.value ? favorites.has(item.value.url) : false))

watch(imgSrc, () => {
  broken.value = false
})

function toggleFavorite(): void {
  const target = item.value
  if (!target) return
  if (favorites.has(target.url)) {
    void favorites.remove(target.url).then(() => toast.push('已取消收藏'))
    return
  }
  void favorites
    .add({
      url: target.url,
      provider: target.provider,
      post_id: target.post_id,
      post_url: target.post_url,
      title: target.title,
      author: target.author,
      game: target.game,
      source: target.source,
      width: target.width,
      height: target.height
    })
    .then((added) => toast.push(added ? '已收藏' : '已在收藏中'))
}

async function download(): Promise<void> {
  const target = item.value
  if (!target || busy.value) return
  busy.value = true
  try {
    const mode = await downloadImage(target.url, target.provider)
    toast.push(mode === 'relay' ? '已交给服务端中转下载' : '已开始下载')
  } catch (cause) {
    toast.push(cause instanceof Error ? cause.message : '下载失败', 'error')
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div
    class="lightbox"
    id="lightbox"
    :class="{ 'is-open': viewer.open }"
    role="dialog"
    aria-modal="true"
    aria-label="图片查看器"
    :aria-hidden="viewer.open ? 'false' : 'true'"
  >
    <div class="lb__top">
      <p class="lb__crumb mono">
        <span id="lbCounter">{{ viewer.counter }}</span>
        <span class="lb__sep">/</span>
        <span id="lbCrumb">{{ item?.crumb || '—' }}</span>
      </p>
      <button class="lb__icon-btn" id="lbClose" type="button" aria-label="关闭（Esc）" @click="viewer.close">
        <svg class="ic"><use href="#i-x" /></svg>
      </button>
    </div>
    <div class="lb__stage" id="lbStage">
      <button class="lb__nav lb__nav--prev" id="lbPrev" type="button" aria-label="上一张（←）" @click="viewer.step(-1)">
        <svg class="ic"><use href="#i-chevron-left" /></svg>
      </button>
      <figure class="lb__figure">
        <img
          class="lb__img"
          id="lbImg"
          :class="{ 'is-broken': broken }"
          :src="viewer.open ? imgSrc : undefined"
          :alt="item?.title || ''"
          decoding="async"
          referrerpolicy="no-referrer"
          @error="broken = true"
          @load="broken = false"
        />
        <p v-if="broken" class="lb__broken mono">图片加载失败 · 可尝试「原图」</p>
      </figure>
      <button class="lb__nav lb__nav--next" id="lbNext" type="button" aria-label="下一张（→）" @click="viewer.step(1)">
        <svg class="ic"><use href="#i-chevron-right" /></svg>
      </button>
    </div>
    <div class="lb__bar">
      <div class="lb__caption">
        <h2 class="lb__title" id="lbTitle">{{ item?.title || '—' }}</h2>
        <p class="lb__meta mono" id="lbMeta">
          {{ item?.author || '—' }}<template v-if="item"> · 第 {{ item.index }} / {{ item.total }} 张</template>
        </p>
      </div>
      <div class="lb__actions">
        <button
          class="lb__btn"
          id="lbFav"
          type="button"
          :class="{ 'is-on': faved }"
          :aria-pressed="faved ? 'true' : 'false'"
          @click="toggleFavorite"
        >
          <svg class="ic"><use href="#i-heart" /></svg><span>{{ faved ? '已收藏' : '收藏' }}</span>
        </button>
        <button class="lb__btn" id="lbDl" type="button" :disabled="busy" @click="download">
          <svg class="ic"><use href="#i-download" /></svg><span>下载</span>
        </button>
        <a
          v-if="item?.post_url"
          class="lb__btn"
          id="lbPost"
          :href="item.post_url"
          target="_blank"
          rel="noopener noreferrer"
          title="打开原帖"
        >
          <svg class="ic"><use href="#i-post" /></svg><span>原帖</span>
        </a>
        <a
          class="lb__btn"
          id="lbOpen"
          :href="item?.url || '#'"
          target="_blank"
          rel="noopener noreferrer"
          title="原图"
        >
          <svg class="ic"><use href="#i-external" /></svg><span>原图</span>
        </a>
      </div>
    </div>
  </div>
</template>
