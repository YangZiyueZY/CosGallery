<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { RouterLink } from 'vue-router'
import type { FeedImage } from '@/api'
import { downloadImage } from '@/lib/download'
import { pad3 } from '@/lib/format'
import { useFavoritesStore } from '@/stores/favorites'
import { useGalleryStore } from '@/stores/gallery'
import { useSettingsStore, PAGE_SIZE_OPTIONS } from '@/stores/settings'
import { useToastStore } from '@/stores/toast'
import { useViewerStore } from '@/stores/viewer'
import type { ViewerItem } from '@/stores/viewer'
import SkeletonGrid from '@/components/SkeletonGrid.vue'
import StateBlock from '@/components/StateBlock.vue'
import PostCard from '@/components/PostCard.vue'

const gallery = useGalleryStore()
const favorites = useFavoritesStore()
const settings = useSettingsStore()
const toast = useToastStore()
const viewer = useViewerStore()

const sentinel = ref<HTMLElement | null>(null)
let observer: IntersectionObserver | null = null

const booting = computed(() => !gallery.meta && !gallery.metaError)
const counts = PAGE_SIZE_OPTIONS
const searchHint = computed(() => gallery.isSearch && !gallery.keyword.trim())

/** 二步筛选输入框草稿；回车 / 点「添加」后交给 store 归一化并触发服务端重新请求 */
const filterDraft = ref('')
const filterHint = computed(() =>
  gallery.filterActive ? `已筛选 · 本页 ${gallery.postCount} 帖` : '未筛选'
)

/** 服务端已返回空结果且筛选生效（用于空状态与 #filterEmptyMore 判断） */
const filteredEmpty = computed(() => gallery.filterActive && !gallery.images.length)

const filterEmptyText = computed(() =>
  gallery.hasMore
    ? '服务端已按关键词筛选，本页没有命中；可以继续加载下一页，或删掉一个关键词。'
    : '没有帖子同时命中全部关键词；可以删掉一个关键词，或清除筛选回到全部。'
)

const feedNote = computed(() => {
  const bits: string[] = []
  if (gallery.activeGame) bits.push(gallery.activeGame.name)
  if (gallery.sourceLabel) bits.push(gallery.sourceLabel)
  const head = bits.join(' · ')
  const visible = `${gallery.postCount} 帖 · ${gallery.frameCount} 张`
  // 服务端不再返回未筛选总数：筛选态只说明「已筛选 + 本页当前结果」
  const body = gallery.filterActive
    ? `已筛选 · 本页 ${gallery.postCount} 帖 · ${gallery.frameCount} 张`
    : visible
  const cache = gallery.cacheState ? ` · ${gallery.cacheState}` : ''
  return head ? `${head} — ${body}${cache}` : `${body}${cache}`
})

/** 添加筛选关键词：支持逗号 / 中文逗号一次拆多个；加进去后清空输入框（store 内部只 reload 一次） */
function addFilter(): void {
  const added = gallery.addFilterKeyword(filterDraft.value)
  if (added.length) filterDraft.value = ''
}

/** 点帖子标签 → 加进二步筛选 */
function addTagFilter(tag: string): void {
  gallery.addFilterKeyword(tag)
}

function clearFilter(): void {
  gallery.clearFilterKeywords()
  filterDraft.value = ''
}

function viewerItems(): ViewerItem[] {
  // 服务端已按 keywords 过滤，灯箱直接使用当前 images
  return gallery.images.map((image) => ({
    url: image.url,
    title: image.title,
    author: image.author,
    post_url: image.post_url,
    provider: image.provider,
    post_id: image.post_id,
    game: gallery.activeGame?.name ?? '',
    source: gallery.sourceLabel,
    width: image.width ?? null,
    height: image.height ?? null,
    index: image.index,
    total: image.total,
    crumb: gallery.crumb,
    video_id: image.video_id ?? null
  }))
}

function openImage(url: string): void {
  const index = gallery.images.findIndex((image) => image.url === url)
  viewer.show(viewerItems(), index < 0 ? 0 : index)
}

async function download(url: string, provider: string): Promise<void> {
  try {
    const mode = await downloadImage(url, provider)
    toast.push(mode === 'relay' ? '已交给服务端中转下载' : '已开始下载')
  } catch (cause) {
    toast.push(cause instanceof Error ? cause.message : '下载失败', 'error')
  }
}

function toggleFavorite(image: FeedImage): void {
  if (favorites.has(image.url)) {
    void favorites.remove(image.url).then(() => toast.push('已取消收藏'))
    return
  }
  void favorites
    .add({
      url: image.url,
      provider: image.provider,
      post_id: image.post_id,
      post_url: image.post_url,
      title: image.title,
      author: image.author,
      game: gallery.activeGame?.name ?? '',
      source: gallery.sourceLabel,
      width: image.width ?? null,
      height: image.height ?? null
    })
    .then((added) => toast.push(added ? '已收藏' : '已在收藏中'))
}

function submitSearch(): void {
  void gallery.reload()
}

function setupObserver(): void {
  observer?.disconnect()
  if (!sentinel.value || typeof IntersectionObserver === 'undefined') return
  observer = new IntersectionObserver(
    (entries) => {
      const entry = entries[0]
      // 本页 0 条（筛选态空结果）时不自动翻页，交给 #filterEmptyMore 手动继续；
      // 有内容时保持原来的无限滚动行为。
      if (
        entry?.isIntersecting &&
        gallery.hasMore &&
        !gallery.loading &&
        !gallery.loadingMore &&
        gallery.images.length > 0
      ) {
        void gallery.loadMore()
      }
    },
    { root: document.querySelector('.scroll-area'), rootMargin: '400px 0px' }
  )
  observer.observe(sentinel.value)
}

onMounted(async () => {
  await gallery.ensureMeta()
  if (gallery.meta) {
    gallery.applyDefaults()
    await gallery.reload()
  }
  setupObserver()
})

watch(sentinel, () => setupObserver())
watch(
  () => gallery.count,
  () => setupObserver()
)
// 切 provider / game / source 时 store 会清空已选关键词；未提交的输入草稿也一起清掉
watch(
  () => `${gallery.providerId}|${gallery.gameId}|${gallery.sourceId}`,
  () => {
    filterDraft.value = ''
  }
)

onBeforeUnmount(() => {
  observer?.disconnect()
  observer = null
})
</script>

<template>
  <div v-if="booting" class="boot">
    <p class="eyebrow">GALLERY / 载入中</p>
    <h1 class="page-title">画廊</h1>
    <SkeletonGrid :posts="6" />
  </div>
  <template v-else>
    <header class="page-head">
      <div class="page-head__main">
        <p class="page-head__eyebrow eyebrow">
          GALLERY / {{ gallery.activeGame?.name || '全部' }}
        </p>
        <h1 class="page-head__title">画廊</h1>
        <p class="page-head__sub">
          米游社 / 森空岛 / 库街区 / HoYoLAB / X (Twitter) 公开 cos 作品的每日选辑。按行铺排，每帖首图标注标题与张数，
          点开查看大图，也可收藏或下载。
        </p>
      </div>
      <div class="page-head__aside">
        <p class="head-stat">
          <span class="head-stat__num">{{ pad3(gallery.postCount) }}</span>
          <span class="head-stat__label">POSTS</span>
        </p>
        <p class="head-stat">
          <span class="head-stat__num">{{ pad3(gallery.frameCount) }}</span>
          <span class="head-stat__label">FRAMES</span>
        </p>
      </div>
    </header>

    <section class="filters" aria-label="筛选">
      <div class="filter-row">
        <span class="filter-label">PROVIDER</span>
        <div class="filter-scroll">
          <div class="tabs" id="providerTabs">
            <button
              v-for="provider in gallery.providers"
              :key="provider.id"
              type="button"
              class="tab"
              :class="{ 'is-active': provider.id === gallery.providerId }"
              :data-provider="provider.id"
              @click="gallery.setProvider(provider.id)"
            >
              {{ provider.name }}
            </button>
          </div>
        </div>
      </div>
      <div class="filter-row">
        <span class="filter-label">GAME</span>
        <div class="filter-scroll">
          <div class="tabs" id="gameTabs">
            <button
              v-for="game in gallery.games"
              :key="game.id"
              type="button"
              class="tab"
              :class="{ 'is-active': game.id === gallery.activeGame?.id }"
              :data-game="game.id"
              @click="gallery.setGame(game.id)"
            >
              {{ game.name }}
            </button>
          </div>
        </div>
      </div>
      <div class="filter-row">
        <span class="filter-label">SOURCE</span>
        <div class="filter-scroll">
          <div class="tabs" id="kindTabs">
            <button
              v-for="source in gallery.sources"
              :key="source.id"
              type="button"
              class="tab"
              :class="{ 'is-active': source.id === gallery.activeSource?.id }"
              :data-source="source.id"
              @click="gallery.setSource(source.id)"
            >
              {{ source.label }}
            </button>
          </div>
        </div>
        <div class="filter-tools">
          <div class="counts" role="group" aria-label="图片数量">
            <button
              v-for="option in counts"
              :key="option.value"
              type="button"
              class="counts__btn"
              :class="{ 'is-active': gallery.count === option.value }"
              :data-count="option.value === 0 ? 'all' : option.value"
              :aria-pressed="gallery.count === option.value ? 'true' : 'false'"
              @click="gallery.setCount(option.value)"
            >
              {{ option.label }}
            </button>
          </div>
          <button
            class="icon-btn"
            id="refreshBtn"
            type="button"
            aria-label="刷新"
            @click="gallery.reload()"
          >
            <svg class="ic"><use href="#i-refresh" /></svg>
          </button>
        </div>
      </div>
      <div v-if="gallery.isSearch" class="search-row" id="searchRow">
        <svg class="ic" aria-hidden="true"><use href="#i-search" /></svg>
        <input
          class="search-input"
          id="searchInput"
          type="search"
          placeholder="输入关键词，回车搜索…"
          :value="gallery.keyword"
          aria-label="搜索关键词"
          enterkeyhint="search"
          @input="gallery.keyword = ($event.target as HTMLInputElement).value"
          @keyup.enter="submitSearch"
        />
        <button class="btn btn--ghost" id="searchBtn" type="button" @click="submitSearch">
          搜索
        </button>
      </div>
      <div class="filter-row filter-row--kw" id="filterRow">
        <span class="filter-label">FILTER</span>
        <div class="kw-field">
          <div class="kw-bar">
            <input
              class="kw-input"
              id="filterInput"
              type="text"
              :value="filterDraft"
              placeholder="加关键词二次筛选（回车添加，可用逗号分隔多个）…"
              aria-label="二次筛选关键词"
              enterkeyhint="enter"
              @input="filterDraft = ($event.target as HTMLInputElement).value"
              @keyup.enter="addFilter"
            />
            <button class="btn btn--ghost kw-btn" id="filterAdd" type="button" @click="addFilter">
              添加
            </button>
            <button
              class="btn btn--ghost kw-btn"
              id="filterClear"
              type="button"
              :disabled="!gallery.filterActive && !filterDraft"
              @click="clearFilter"
            >
              清除
            </button>
            <p class="kw-count" id="filterCount" :class="{ 'is-on': gallery.filterActive }">
              {{ filterHint }}
            </p>
          </div>
          <ul class="kw-chips" id="filterChips" aria-label="已选筛选关键词">
            <li v-for="word in gallery.filterKeywords" :key="word" class="kw-chip">
              <span class="kw-chip__text">#{{ word }}</span>
              <button
                class="kw-chip__x"
                type="button"
                :data-keyword="word"
                :aria-label="'移除筛选关键词 ' + word"
                @click="gallery.removeFilterKeyword(word)"
              >×</button>
            </li>
          </ul>
        </div>
      </div>
    </section>

    <div class="feed-status">
      <p id="feedNote">{{ feedNote }}</p>
      <p class="feed-status__busy" :hidden="!gallery.loading">更新中…</p>
    </div>

    <SkeletonGrid v-if="gallery.loading" :posts="6" />

    <StateBlock
      v-else-if="gallery.error"
      tone="boxed"
      eyebrow="ERROR / 请求失败"
      title="暂时没能取到内容"
      :text="gallery.error"
    >
      <button class="btn btn--accent" type="button" @click="gallery.reload()">重试</button>
    </StateBlock>

    <StateBlock
      v-else-if="searchHint"
      eyebrow="SEARCH / 等待关键词"
      title="输入关键词开始搜索"
      text="搜索只在该源支持 search 时出现；输入关键词后回车即可。"
    />

    <StateBlock
      v-else-if="filteredEmpty"
      class="filter-empty"
      eyebrow="FILTER / 无匹配"
      :title="gallery.hasMore ? '本页没有符合关键词的帖子' : '没有符合关键词的帖子'"
      :text="filterEmptyText"
    >
      <button
        v-if="gallery.hasMore"
        class="btn btn--accent filter-empty__more"
        id="filterEmptyMore"
        type="button"
        :disabled="gallery.loadingMore"
        @click="gallery.loadMore()"
      >
        {{ gallery.loadingMore ? '加载中…' : '继续加载下一页' }}
      </button>
      <button class="btn btn--accent" id="filterEmptyClear" type="button" @click="clearFilter">
        清除筛选
      </button>
    </StateBlock>

    <StateBlock
      v-else-if="!gallery.images.length"
      eyebrow="NO RESULTS / 空"
      title="没有找到相关作品"
      text="试试切换游戏或来源，也可以回到热门榜单重新开始。"
    >
      <RouterLink class="btn btn--accent" to="/gallery">回到画廊</RouterLink>
    </StateBlock>

    <div v-else class="masonry masonry--posts" id="feedGrid">
      <PostCard
        v-for="(group, index) in gallery.groups"
        :key="group.key"
        :group="group"
        :index="index"
        :image-mode="settings.imageMode"
        :faved-keys="favorites.keys"
        @open="openImage"
        @download="(url) => download(url, group.provider)"
        @favorite="(url) => {
          const image = group.images.find((entry) => entry.url === url)
          if (image) toggleFavorite(image)
        }"
        @tag="addTagFilter"
      />
    </div>

    <div
      ref="sentinel"
      class="feed-more"
      :class="{ 'is-loading': gallery.loadingMore, 'is-done': !gallery.hasMore && !!gallery.images.length }"
    >
      <span class="feed-more__line" aria-hidden="true" />
      <div class="feed-more__inner">
        <p class="feed-more__text">
          <template v-if="gallery.loadingMore">加载中…</template>
          <template v-else-if="!gallery.images.length">—</template>
          <template v-else-if="gallery.hasMore">继续下滑加载更多</template>
          <template v-else-if="!gallery.hasMore">
            已加载全部 · 共 {{ gallery.frameCount }} 张
          </template>
        </p>
        <button
          v-if="gallery.hasMore && !filteredEmpty"
          class="feed-more__btn"
          type="button"
          @click="gallery.loadMore()"
        >
          继续加载
        </button>
      </div>
    </div>
  </template>
</template>
