<script setup lang="ts">
import { computed } from 'vue'
import type { PostGroup } from '@/stores/gallery'
import { pad2, relTime } from '@/lib/format'
import { thumbUrl } from '@/api/client'
import { imageModeFor } from '@/lib/thumb'
import PhotoCard from './PhotoCard.vue'

const props = defineProps<{
  group: PostGroup
  index: number
  /** 设置里的图片偏好；X 的媒体是 X-Proxy 地址，组件内按 group.provider 强制 direct */
  imageMode: 'direct' | 'proxy'
  favedKeys: Set<string>
}>()

const emit = defineEmits<{
  open: [url: string]
  download: [url: string]
  favorite: [url: string]
}>()

const count = computed(() => props.group.images.length)
const author = computed(() => props.group.author)
const time = computed(() => relTime(props.group.created_at))
const metaBits = computed(() => [author.value, time.value].filter(Boolean))

function seqLabel(position: number): string {
  return `${position} / ${count.value}`
}
</script>

<template>
  <article
    class="post-card"
    :data-post="group.key"
    :data-count="count"
    :data-odd="count % 2"
  >
    <header class="post-head">
      <p class="post-head__top">
        <span class="post-head__no">POST {{ pad2(index + 1) }}</span>
        <span class="post-head__count"><b>{{ pad2(count) }}</b> 张 · 同一帖</span>
      </p>
      <h2 class="post-head__title">
        <button
          class="post-head__title-btn"
          type="button"
          :title="group.title || '无题'"
          :aria-label="'从这帖的第一张看起：' + (group.title || '无题')"
          @click="emit('open', group.images[0].url)"
        >
          {{ group.title || '无题' }}
        </button>
      </h2>
      <p class="post-head__meta">
        <template v-for="(bit, i) in metaBits" :key="bit + i">
          <span>{{ bit }}</span>
          <span
            v-if="i < metaBits.length - 1"
            class="post-head__dot"
            aria-hidden="true"
          >·</span>
        </template>
        <a
          v-if="group.post_url"
          class="post-head__link"
          :href="group.post_url"
          target="_blank"
          rel="noopener noreferrer"
          aria-label="打开原帖（新窗口）"
        >
          原帖
          <svg class="ic" aria-hidden="true"><use href="#i-external" /></svg>
        </a>
      </p>
    </header>
    <div class="post-card__media">
      <PhotoCard
        v-for="(image, position) in group.images"
        :key="image.url"
        :src="thumbUrl(image.url, imageModeFor(group.provider, imageMode))"
        :title="group.title"
        :post-url="group.post_url"
        :seq="seqLabel(position + 1)"
        :no="''"
        in-post
        mode="post"
        :faved="favedKeys.has(image.url)"
        :video="Boolean(image.video_id)"
        @open="emit('open', image.url)"
        @download="emit('download', image.url)"
        @favorite="emit('favorite', image.url)"
      />
    </div>
  </article>
</template>
