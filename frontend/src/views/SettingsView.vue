<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { apiUrl } from '@/api/client'
import { fmtBytes, pad3 } from '@/lib/format'
import { saveBlob } from '@/lib/download'
import { useFavoritesStore } from '@/stores/favorites'
import { useGalleryStore } from '@/stores/gallery'
import { useSettingsStore, PAGE_SIZE_OPTIONS, SETTINGS_KEY } from '@/stores/settings'
import { useToastStore } from '@/stores/toast'
import ConfirmDialog from '@/components/ConfirmDialog.vue'
import ApiReference from '@/components/ApiReference.vue'

const settings = useSettingsStore()
const gallery = useGalleryStore()
const favorites = useFavoritesStore()
const toast = useToastStore()

const form = reactive({
  defaultProvider: settings.defaultProvider,
  defaultGame: settings.defaultGame,
  pageSize: settings.pageSize,
  imageMode: settings.imageMode
})

const fileInput = ref<HTMLInputElement | null>(null)
const confirmClear = ref(false)
const savedHint = ref('')

const providers = computed(() => gallery.providers)
const currentProvider = computed(
  () => providers.value.find((provider) => provider.id === form.defaultProvider) ?? null
)
const games = computed(() => currentProvider.value?.games ?? [])

/** provider 变了：默认游戏必须落在该源的游戏列表里 */
function onProviderChange(): void {
  if (!games.value.some((game) => game.id === form.defaultGame)) {
    form.defaultGame = games.value[0]?.id ?? ''
  }
}

function save(): void {
  const ok = settings.save({
    defaultProvider: form.defaultProvider,
    defaultGame: form.defaultGame,
    pageSize: Number(form.pageSize),
    imageMode: form.imageMode
  })
  if (ok) {
    savedHint.value = `已保存到 localStorage（${SETTINGS_KEY}）`
    toast.push('已保存偏好')
  } else {
    savedHint.value = '浏览器存储不可用，仅本次会话生效'
    toast.push('保存失败：浏览器存储不可用，仅本次会话生效', 'error')
  }
}

function restoreDefaults(): void {
  form.defaultProvider = providers.value[0]?.id ?? ''
  form.defaultGame = providers.value[0]?.games[0]?.id ?? ''
  form.pageSize = 0
  form.imageMode = 'direct'
  toast.push('已填入默认值，点「保存设置」生效')
}

function exportFavorites(): void {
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
    const result = await favorites.importJson(await file.text())
    toast.push(`导入 ${result.added} 条 · 已存在 ${result.skipped} 条`)
  } catch {
    toast.push('导入失败：文件不是合法的收藏 JSON', 'error')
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
  form.defaultProvider =
    providers.value.find((provider) => provider.id === settings.defaultProvider)?.id ??
    providers.value[0]?.id ??
    ''
  form.defaultGame = games.value.some((game) => game.id === settings.defaultGame)
    ? settings.defaultGame
    : games.value[0]?.id || ''
  form.pageSize = settings.pageSize
  form.imageMode = settings.imageMode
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
      <p class="page-head__eyebrow eyebrow">SETTINGS / 设置</p>
      <h1 class="page-head__title">设置</h1>
      <p class="page-head__sub">
        偏好只存在这台设备的浏览器（localStorage），收藏存在 IndexedDB；服务端不保存任何用户数据。
      </p>
    </div>
    <div class="page-head__aside">
      <p class="head-stat">
        <span class="head-stat__num">v1.0.0</span>
        <span class="head-stat__label">VERSION</span>
      </p>
      <p class="head-stat">
        <span class="head-stat__num">{{ (gallery.meta?.api_version ? 'v' + gallery.meta.api_version : '—') }}</span>
        <span class="head-stat__label">API</span>
      </p>
    </div>
  </header>

  <div class="page-body settings-body-wrap">
    <div class="settings">
    <section class="section">
      <div class="section__head">
        <span class="section__no">01</span>
        <h2 class="section__title">浏览偏好</h2>
      </div>
      <div class="section__body">
        <div class="settings-grid">
          <div class="field">
            <label class="field__label" for="cfgProvider">默认数据源 / PROVIDER</label>
            <div class="select-wrap">
              <select
                class="select"
                id="cfgProvider"
                v-model="form.defaultProvider"
                @change="onProviderChange"
              >
                <option v-for="provider in providers" :key="provider.id" :value="provider.id">
                  {{ provider.name }}
                </option>
              </select>
            </div>
            <p class="field__hint">打开画廊时默认进入的数据源。</p>
          </div>
          <div class="field">
            <label class="field__label" for="cfgGame">默认游戏 / GAME</label>
            <div class="select-wrap">
              <select class="select" id="cfgGame" v-model="form.defaultGame">
                <option v-for="game in games" :key="game.id" :value="game.id">
                  {{ game.name }}
                </option>
              </select>
            </div>
            <p class="field__hint">选项来自该数据源的 /api/meta 游戏列表。</p>
          </div>
          <div class="field">
            <label class="field__label" for="cfgPageSize">每页张数 / PAGE SIZE</label>
            <div class="select-wrap">
              <select class="select" id="cfgPageSize" v-model.number="form.pageSize">
                <option v-for="option in PAGE_SIZE_OPTIONS" :key="option.value" :value="option.value">
                  {{ option.label }}
                </option>
              </select>
            </div>
            <p class="field__hint">「全部」表示请求不带 count 参数，一次取回本页全部图片。</p>
          </div>
        </div>

        <div class="field field--image-mode">
          <span class="field__label">图片来源 / IMAGE MODE</span>
          <div class="radio-row">
            <label class="radio">
              <input v-model="form.imageMode" type="radio" name="imageMode" value="direct" />
              <span class="radio__mark" />
              <span class="radio__text">
                <span class="radio__title">Direct · 直连源站</span>
                <span class="radio__desc">浏览器直连 CDN，速度最快，后端不参与。</span>
              </span>
            </label>
            <label class="radio">
              <input v-model="form.imageMode" type="radio" name="imageMode" value="proxy" />
              <span class="radio__mark" />
              <span class="radio__text">
                <span class="radio__title">Proxy · 流式中转</span>
                <span class="radio__desc">经 /api/image 中转（默认 302 到源站直连，需要字节流时由服务端转发；微博图床有防盗链、森空岛图床缺少缓存响应头，始终走服务端流式透传）。</span>
              </span>
            </label>
          </div>
        </div>

        <div class="settings-actions">
          <button class="btn btn--accent" id="cfgSave" type="button" @click="save">保存设置</button>
          <button class="btn btn--ghost" type="button" @click="restoreDefaults">恢复默认</button>
          <span class="settings-note" id="cfgNote">{{ savedHint }}</span>
        </div>
      </div>
    </section>

    <section class="section">
      <div class="section__head">
        <span class="section__no">02</span>
        <h2 class="section__title">收藏管理</h2>
      </div>
      <div class="section__body">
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
        <div class="settings-actions">
          <button class="btn btn--ghost" type="button" @click="exportFavorites">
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
        <p class="settings-note">
          图片 blob 存储在 IndexedDB 的 images 表（尽力缓存，浏览器可随时回收）；收藏记录在 favorites 表。
        </p>
      </div>
    </section>

    <section class="section">
      <div class="section__head">
        <span class="section__no">03</span>
        <h2 class="section__title">关于</h2>
      </div>
      <div class="section__body">
        <div class="about-grid">
          <p class="about-row">
            <span class="about-row__key mono">PROVIDERS</span>
            <span class="about-row__val">{{ providers.map((p) => p.name).join(' / ') || '—' }}</span>
          </p>
          <p class="about-row">
            <span class="about-row__key mono">LOCALSTORAGE</span>
            <span class="about-row__val">{{ SETTINGS_KEY }}</span>
          </p>
          <p class="about-row">
            <span class="about-row__key mono">INDEXEDDB</span>
            <span class="about-row__val">cosgallery / favorites · images</span>
          </p>
          <p class="about-row">
            <span class="about-row__key mono">API BASE</span>
            <span class="about-row__val">{{ apiUrl('/api') }}</span>
          </p>
          <p class="about-row">
            <span class="about-row__key mono">服务端缓存</span>
            <span class="about-row__val">feed 600s · post 1800s · meta 600s（只缓存 JSON）</span>
          </p>
          <p class="about-row">
            <span class="about-row__key mono">收藏条数</span>
            <span class="about-row__val">{{ pad3(favorites.count) }}</span>
          </p>
        </div>
        <p class="settings-note">
          站内不下载整帖、不做定时抓取、不保存服务端设置：画廊、收藏、设置全部发生在浏览器侧。
        </p>
      </div>
    </section>

    <section class="section">
      <div class="section__head">
        <span class="section__no">04</span>
        <h2 class="section__title">API 参考</h2>
      </div>
      <div class="section__body">
        <p class="settings-note">
          本站的公开只读接口（v1）：全部为 GET、无需鉴权、按 IP 限流。可直接用于接入其他项目。
        </p>
        <ApiReference />
      </div>
    </section>
    </div>
  </div>

  <ConfirmDialog
    :open="confirmClear"
    title="清空收藏"
    :message="'将删除本机浏览器里的 ' + favorites.count + ' 条收藏与已缓存的图片，无法撤销。'"
    confirm-label="清空"
    @confirm="doClear"
    @cancel="confirmClear = false"
  />
</template>
