<script setup lang="ts">
import { ref } from 'vue'

withDefaults(
  defineProps<{
    src: string
    title: string
    author?: string
    provider?: string
    /** 位次角标：001 */
    no?: string
    /** 帖内序号：1 / 4 */
    seq?: string
    /** 帖内图片（不重复显示标题） */
    inPost?: boolean
    /** 显示信息栏（画廊单图 / 收藏页） */
    info?: boolean
    mode?: 'post' | 'single' | 'fav'
    faved?: boolean
    meta?: string
    postUrl?: string
    /** 视频帖封面：角标「▶ 视频」 */
    video?: boolean
  }>(),
  {
    author: '',
    provider: '',
    no: '',
    seq: '',
    inPost: false,
    info: false,
    mode: 'post',
    faved: false,
    meta: '',
    postUrl: '',
    video: false
  }
)

const emit = defineEmits<{
  open: []
  download: []
  favorite: []
  unfavorite: []
}>()

const broken = ref(false)

function onOpen(): void {
  emit('open')
}
</script>

<template>
  <article
    class="photo-card"
    :class="{ 'photo-card--in-post': inPost }"
    @click="onOpen"
  >
    <div class="photo-card__frame">
      <div class="photo-card__media">
        <button
          class="photo-card__open"
          type="button"
          :aria-label="'查看大图：' + (title || '无题')"
          @click.stop="onOpen"
        >
          <img
            v-if="!broken"
            :src="src"
            :alt="title"
            loading="lazy"
            decoding="async"
            referrerpolicy="no-referrer"
            @error="broken = true"
          />
          <div v-else class="photo-card__fallback">
            <div>
              <svg class="ic" aria-hidden="true"><use href="#i-image" /></svg>
              <p>图片加载失败</p>
            </div>
          </div>
        </button>
        <span v-if="no" class="photo-card__no">{{ no }}</span>
        <span v-if="seq" class="photo-card__seq" aria-hidden="true">{{ seq }}</span>
        <span v-if="video" class="photo-card__video">▶ 视频</span>
        <span v-if="mode === 'fav'" class="photo-card__remove">
          <button
            class="act"
            type="button"
            aria-label="从收藏移除"
            @click.stop="emit('unfavorite')"
          >
            <svg class="ic"><use href="#i-trash" /></svg>
          </button>
        </span>
        <div class="photo-card__actions">
          <a
            v-if="postUrl && !inPost"
            class="act"
            :href="postUrl"
            target="_blank"
            rel="noopener noreferrer"
            aria-label="打开原帖"
            title="原帖"
            @click.stop
          >
            <svg class="ic" aria-hidden="true"><use href="#i-post" /></svg>
          </a>
          <button
            v-if="mode === 'fav'"
            class="act is-on"
            type="button"
            aria-label="取消收藏"
            @click.stop="emit('favorite')"
          >
            <svg class="ic"><use href="#i-heart" /></svg>
          </button>
          <button
            v-else
            class="act"
            :class="{ 'is-on': faved }"
            type="button"
            :aria-label="faved ? '取消收藏' : '收藏'"
            :aria-pressed="faved ? 'true' : 'false'"
            @click.stop="emit('favorite')"
          >
            <svg class="ic"><use href="#i-heart" /></svg>
          </button>
          <button class="act" type="button" aria-label="下载" @click.stop="emit('download')">
            <svg class="ic"><use href="#i-download" /></svg>
          </button>
          <a
            class="act"
            :href="src"
            target="_blank"
            rel="noopener noreferrer"
            aria-label="新窗口打开原图"
            @click.stop
          >
            <svg class="ic"><use href="#i-external" /></svg>
          </a>
        </div>
      </div>
      <div v-if="info" class="photo-card__info">
        <h3 class="photo-card__title">{{ title || '无题' }}</h3>
        <p class="photo-card__meta">
          <span v-if="author">{{ author }}</span>
          <span v-if="author && meta" class="dot">·</span>
          <span v-if="meta">{{ meta }}</span>
        </p>
      </div>
    </div>
  </article>
</template>
