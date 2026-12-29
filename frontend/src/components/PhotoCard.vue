<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { safeHttpUrl } from '@/lib/url'

const props = withDefaults(
  defineProps<{
    src: string
    /** 原图直链：「新窗口打开原图」优先用它，未传时回退到 src */
    originalUrl?: string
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
    /** 视频帖封面：角标「视频」 */
    video?: boolean
  }>(),
  {
    originalUrl: '',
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
const loaded = ref(false)
const isLoading = computed(() => !loaded.value && !broken.value)

watch(
  () => props.src,
  () => {
    broken.value = false
    loaded.value = false
  }
)

function onImgLoad(): void {
  loaded.value = true
  broken.value = false
}

const postLink = computed(() => safeHttpUrl(props.postUrl))
const imageLink = computed(() => safeHttpUrl(props.originalUrl || props.src))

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
      <div class="photo-card__media" :class="{ 'is-loaded': loaded && !broken, 'is-loading': isLoading }">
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
            @error="broken = true; loaded = false"
            @load="onImgLoad"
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
        <span v-if="video" class="photo-card__video"><svg class="ic" aria-hidden="true"><use href="#i-play" /></svg>视频</span>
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
            v-if="postLink && !inPost"
            class="act"
            :href="postLink"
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
            class="act is-on act--fav-heart"
            type="button"
            aria-label="下载收藏原图"
            title="下载"
            @click.stop="emit('download')"
          >
            <svg class="ic"><use href="#i-download" /></svg>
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
            v-if="imageLink"
            class="act"
            :href="imageLink"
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
