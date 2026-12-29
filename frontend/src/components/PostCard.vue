<script setup lang="ts">
import { computed } from 'vue'
import type { PostGroup } from '@/stores/gallery'
import { pad2, relTime } from '@/lib/format'
import { thumbUrl } from '@/api/client'
import { imageModeFor } from '@/lib/thumb'
import { safeHttpUrl } from '@/lib/url'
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
  /** 点标签 → 父组件把它加进二步筛选关键词 */
  tag: [name: string]
}>()

/** 卡片上最多显示几个标签，其余收成 +N */
const MAX_TAGS = 4

const count = computed(() => props.group.images.length)
const shownTags = computed(() => (props.group.tags ?? []).slice(0, MAX_TAGS))
const hiddenTagCount = computed(() => Math.max(0, (props.group.tags ?? []).length - MAX_TAGS))
const author = computed(() => props.group.author)
const time = computed(() => relTime(props.group.created_at))
const metaBits = computed(() => [author.value, time.value].filter(Boolean))
const postLink = computed(() => safeHttpUrl(props.group.post_url))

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
    <span class="post-card__index" aria-hidden="true">POST {{ pad2(index + 1) }}</span>
    <div class="post-card__media">
      <PhotoCard
        v-for="(image, position) in group.images"
        :key="image.url"
        :src="thumbUrl(image.url, imageModeFor(group.provider, imageMode))"
        :original-url="image.url"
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
    <header class="post-head">
      <div class="post-head__byline">
        <p class="post-head__meta">
          <template v-for="(bit, i) in metaBits" :key="bit + i">
            <span :class="{ 'post-head__author': i === 0 }">{{ bit }}</span>
            <span
              v-if="i < metaBits.length - 1"
              class="post-head__dot"
              aria-hidden="true"
            >·</span>
          </template>
          <a
            v-if="postLink"
            class="post-head__link"
            :href="postLink"
            target="_blank"
            rel="noopener noreferrer"
            aria-label="打开原帖（新窗口）"
          >
            原帖
            <svg class="ic" aria-hidden="true"><use href="#i-external" /></svg>
          </a>
        </p>
        <span class="post-head__count"><b>{{ pad2(count) }}</b> 张</span>
      </div>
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
      <ul
        v-if="group.tags.length"
        class="post-tags"
        :data-tags="group.tags.length"
        aria-label="帖子标签"
      >
        <li v-for="tag in shownTags" :key="tag" class="post-tags__item">
          <button
            class="post-tag"
            type="button"
            :data-tag="tag"
            :title="'按「' + tag + '」筛选'"
            :aria-label="'添加筛选关键词：' + tag"
            @click="emit('tag', tag)"
          >#{{ tag }}</button>
        </li>
        <li v-if="hiddenTagCount" class="post-tags__item">
          <span
            class="post-tag post-tag--more"
            :title="(group.tags ?? []).slice(MAX_TAGS).join('、')"
          >+{{ hiddenTagCount }}</span>
        </li>
      </ul>
    </header>
  </article>
</template>
