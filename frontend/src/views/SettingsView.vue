<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { apiUrl } from '@/api/client'
import { fmtBytes, pad3 } from '@/lib/format'
import { saveBlob } from '@/lib/download'
import { useFavoritesStore } from '@/stores/favorites'
import { useGalleryStore } from '@/stores/gallery'
import {
  useSettingsStore,
  PAGE_SIZE_OPTIONS,
  MEDIA_FILTER_OPTIONS,
  SETTINGS_KEY,
  SETTINGS_VERSION,
  BLOCKED_AUTHORS_MAX,
  type MediaFilter
} from '@/stores/settings'
import { useToastStore } from '@/stores/toast'
import ConfirmDialog from '@/components/ConfirmDialog.vue'
import ApiReference from '@/components/ApiReference.vue'

const settings = useSettingsStore()
const gallery = useGalleryStore()
const favorites = useFavoritesStore()
const toast = useToastStore()

/** 需要点「保存设置」才落盘的表单字段（开关 / 分段 / 屏蔽名单是即时生效的） */
const form = reactive({
  defaultProvider: settings.defaultProvider,
  defaultGame: settings.defaultGame,
  pageSize: settings.pageSize,
  imageMode: settings.imageMode,
  sortSourceId: settings.sortSourceId
})

const fileInput = ref<HTMLInputElement | null>(null)
/** 二次确认类型：null = 未打开；favorites = 清空收藏；blocked = 清空屏蔽名单 */
const confirmKind = ref<'favorites' | 'blocked' | null>(null)
const savedHint = ref('')
/** 屏蔽作者输入框草稿 */
const blockDraft = ref('')

const providers = computed(() => gallery.providers)
const currentProvider = computed(
  () => providers.value.find((provider) => provider.id === form.defaultProvider) ?? null
)
const games = computed(() => currentProvider.value?.games ?? [])
/** 当前数据源里出现过的排序来源（/api/meta 的 games[].sources，按 id 去重） */
const sortSources = computed(() => {
  const map = new Map<string, string>()
  for (const game of currentProvider.value?.games ?? []) {
    for (const source of game.sources ?? []) {
      if (!map.has(source.id)) map.set(source.id, source.label || source.id)
    }
  }
  return [...map.entries()].map(([id, label]) => ({ id, label }))
})

const confirmTitle = computed(() =>
  confirmKind.value === 'blocked' ? '清空屏蔽名单' : '清空收藏'
)
const confirmMessage = computed(() =>
  confirmKind.value === 'blocked'
    ? `将解除全部 ${settings.blockedAuthors.length} 位被屏蔽的作者，被隐藏的作品会重新出现在画廊里。`
    : `将删除本机浏览器里的 ${favorites.count} 条收藏与已缓存的图片，无法撤销。`
)
const confirmLabel = computed(() => (confirmKind.value === 'blocked' ? '清空名单' : '清空'))

/** provider 变了：默认游戏与默认排序来源都必须仍落在该源的列表里 */
function onProviderChange(): void {
  if (!games.value.some((game) => game.id === form.defaultGame)) {
    form.defaultGame = games.value[0]?.id ?? ''
  }
  if (!sortSources.value.some((source) => source.id === form.sortSourceId)) {
    form.sortSourceId = ''
  }
}

/** 把表单复位到 store 当前值（恢复默认 / 首次加载时用），并保证下拉值合法 */
function syncFormFromStore(): void {
  const provider =
    providers.value.find((item) => item.id === settings.defaultProvider) ?? providers.value[0] ?? null
  form.defaultProvider = provider?.id ?? ''
  const gameList = provider?.games ?? []
  form.defaultGame = gameList.some((game) => game.id === settings.defaultGame)
    ? settings.defaultGame
    : (gameList[0]?.id ?? '')
  form.pageSize = settings.pageSize
  form.imageMode = settings.imageMode
  form.sortSourceId = settings.sortSourceId
  if (!sortSources.value.some((source) => source.id === form.sortSourceId)) form.sortSourceId = ''
}

/** 统一处理持久化结果提示：浏览器存储不可用时降级为内存态并报错 */
function reportSaved(ok: boolean, okText: string): void {
  if (ok) {
    savedHint.value = `已保存到 localStorage（${SETTINGS_KEY}）`
    toast.push(okText)
  } else {
    savedHint.value = '浏览器存储不可用，仅本次会话生效'
    toast.push('保存失败：浏览器存储不可用，仅本次会话生效', 'error')
  }
}

function save(): void {
  const ok = settings.save({
    defaultProvider: form.defaultProvider,
    defaultGame: form.defaultGame,
    pageSize: Number(form.pageSize),
    imageMode: form.imageMode,
    sortSourceId: form.sortSourceId
  })
  reportSaved(ok, '已保存偏好')
}

/** 即时生效的自绘开关（隐藏 AI / 自动连播） */
function onSwitchChange(field: 'hideAi' | 'autoplay', event: Event): void {
  const checked = (event.target as HTMLInputElement).checked
  const ok =
    field === 'hideAi' ? settings.save({ hideAi: checked }) : settings.save({ autoplay: checked })
  if (ok) {
    savedHint.value = `已保存到 localStorage（${SETTINGS_KEY}）`
  } else {
    savedHint.value = '浏览器存储不可用，仅本次会话生效'
    toast.push('保存失败：浏览器存储不可用，仅本次会话生效', 'error')
  }
}

function mediaFilterLabel(value: MediaFilter): string {
  return MEDIA_FILTER_OPTIONS.find((option) => option.value === value)?.label ?? value
}

/** 即时生效的内容筛选分段（全部 / 图文 / 视频） */
function setMediaFilter(value: MediaFilter): void {
  if (settings.mediaFilter === value) return
  const ok = settings.save({ mediaFilter: value })
  if (ok) {
    savedHint.value = `已保存到 localStorage（${SETTINGS_KEY}）`
    toast.push(`内容筛选：${mediaFilterLabel(value)}`)
  } else {
    savedHint.value = '浏览器存储不可用，仅本次会话生效'
    toast.push('保存失败：浏览器存储不可用，仅本次会话生效', 'error')
  }
}

/** 往黑名单追加一位作者（精确匹配作者昵称，大小写敏感） */
function addBlockedAuthor(): void {
  const name = blockDraft.value.trim()
  if (!name) {
    toast.push('请先输入要屏蔽的作者昵称', 'error')
    return
  }
  if (settings.blockedAuthors.includes(name)) {
    blockDraft.value = ''
    toast.push(`「${name}」已在屏蔽名单里`)
    return
  }
  if (settings.blockedAuthors.length >= BLOCKED_AUTHORS_MAX) {
    toast.push(`屏蔽名单已达上限 ${BLOCKED_AUTHORS_MAX} 位`, 'error')
    return
  }
  const ok = settings.save({ blockedAuthors: [...settings.blockedAuthors, name] })
  if (ok) {
    blockDraft.value = ''
    toast.push(`已屏蔽「${name}」`)
  } else {
    toast.push('保存失败：浏览器存储不可用，仅本次会话生效', 'error')
  }
}

/** chip 上的 × ：解除屏蔽 */
function removeBlockedAuthor(name: string): void {
  const ok = settings.save({
    blockedAuthors: settings.blockedAuthors.filter((item) => item !== name)
  })
  if (ok) toast.push(`已解除屏蔽「${name}」`)
  else toast.push('保存失败：浏览器存储不可用，仅本次会话生效', 'error')
}

function doClearBlocked(): void {
  confirmKind.value = null
  const ok = settings.save({ blockedAuthors: [] })
  if (ok) toast.push('已清空屏蔽名单')
  else toast.push('操作失败：浏览器存储不可用', 'error')
}

/** 恢复默认：重置偏好字段；屏蔽名单属用户手工维护的名单，默认保留 */
function restoreDefaults(): void {
  const ok = settings.reset()
  syncFormFromStore()
  if (ok) {
    savedHint.value = `已恢复默认并保存到 localStorage（${SETTINGS_KEY}）`
    toast.push('已恢复默认设置（屏蔽名单保留）')
  } else {
    savedHint.value = '浏览器存储不可用，仅本次会话生效'
    toast.push('操作失败：浏览器存储不可用，仅本次会话生效', 'error')
  }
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
  confirmKind.value = null
  try {
    await favorites.clear()
    toast.push('已清空收藏')
  } catch {
    toast.push('操作失败：存储不可用或空间不足', 'error')
  }
}

function onConfirm(): void {
  if (confirmKind.value === 'blocked') {
    doClearBlocked()
    return
  }
  void doClear()
}

onMounted(async () => {
  await gallery.ensureMeta()
  syncFormFromStore()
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
    <div class="settings set-shell">
      <!-- 01 浏览偏好：数据源 / 游戏 / 每页张数 / 排序来源 / 图片中转 -->
      <details class="set-group" open>
        <summary class="set-group__summary">
          <span class="set-group__no">01</span>
          <span class="section__title set-group__title">浏览偏好</span>
          <span class="set-group__hint">数据源 · 游戏 · 每页张数 · 排序来源 · 图片中转</span>
          <span class="set-group__chev" aria-hidden="true"></span>
        </summary>
        <div class="set-group__body">
          <div class="settings-grid">
            <div class="field">
              <label class="field__label" for="cfgProvider">默认数据源 / PROVIDER</label>
              <div class="select-wrap">
                <select
                  id="cfgProvider"
                  class="select"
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
                <select id="cfgGame" class="select" v-model="form.defaultGame">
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
                <select id="cfgPageSize" class="select" v-model.number="form.pageSize">
                  <option v-for="option in PAGE_SIZE_OPTIONS" :key="option.value" :value="option.value">
                    {{ option.label }}
                  </option>
                </select>
              </div>
              <p class="field__hint">「全部」表示请求不带 count 参数，一次取回本页全部图片。</p>
            </div>
          </div>

          <div class="field field--image-mode">
            <span class="field__label">默认排序来源 / SORT SOURCE</span>
            <div class="select-wrap set-sort-wrap">
              <select id="cfgSortSource" class="select" v-model="form.sortSourceId">
                <option value="">跟随数据源默认（第一项）</option>
                <option v-for="source in sortSources" :key="source.id" :value="source.id">
                  {{ source.label }}
                </option>
              </select>
            </div>
            <p class="field__hint">热门 / 最新等榜单来自 /api/meta 的 sources；换数据源后失效会回到默认。</p>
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

          <div class="settings-actions set-actions">
            <button class="btn btn--accent" id="cfgSave" type="button" @click="save">保存设置</button>
            <button class="btn btn--ghost" type="button" @click="restoreDefaults">恢复默认</button>
            <span class="settings-note" id="cfgNote" aria-live="polite">{{ savedHint }}</span>
          </div>
        </div>
      </details>

      <!-- 02 内容筛选：媒体类型 / 隐藏 AI / 屏蔽作者（即时生效） -->
      <details class="set-group" open>
        <summary class="set-group__summary">
          <span class="set-group__no">02</span>
          <span class="section__title set-group__title">内容筛选</span>
          <span class="set-group__hint">媒体类型 · 隐藏 AI · 屏蔽作者 · 即时生效</span>
          <span class="set-group__chev" aria-hidden="true"></span>
        </summary>
        <div class="set-group__body">
          <div class="field">
            <span class="field__label" id="cfgMediaFilterLabel">媒体类型 / MEDIA</span>
            <div class="set-seg" role="group" aria-labelledby="cfgMediaFilterLabel">
              <button
                v-for="option in MEDIA_FILTER_OPTIONS"
                :key="option.value"
                class="set-seg__btn"
                :class="{ 'is-active': settings.mediaFilter === option.value }"
                type="button"
                :aria-pressed="settings.mediaFilter === option.value"
                @click="setMediaFilter(option.value)"
              >
                {{ option.label }}
              </button>
            </div>
            <p class="field__hint">只影响列表展示，不重新请求接口；当前：{{ mediaFilterLabel(settings.mediaFilter) }}。</p>
          </div>

          <label class="set-toggle">
            <input
              class="set-toggle__input"
              type="checkbox"
              :checked="settings.hideAi"
              @change="onSwitchChange('hideAi', $event)"
            />
            <span class="set-toggle__track" aria-hidden="true"><span class="set-toggle__knob" /></span>
            <span class="set-toggle__text">
              <span class="set-toggle__title">隐藏 AI 标记作品 / HIDE AI</span>
              <span class="set-toggle__desc">
                只隐藏明确被标记为 AI 生成的作品；数据源没给标记时按未知处理并保留（宁漏杀不错杀）。
              </span>
            </span>
          </label>

          <div class="set-blocked">
            <div class="set-blocked__head">
              <span class="field__label" id="cfgBlockedLabel">屏蔽作者 / BLOCKED AUTHORS</span>
              <span class="set-blocked__count mono">{{ settings.blockedAuthors.length }} / {{ BLOCKED_AUTHORS_MAX }}</span>
            </div>
            <ul v-if="settings.blockedAuthors.length" class="set-chips" aria-labelledby="cfgBlockedLabel">
              <li v-for="name in settings.blockedAuthors" :key="name" class="set-chip">
                <span class="set-chip__name">{{ name }}</span>
                <button
                  class="set-chip__x"
                  type="button"
                  :aria-label="'解除屏蔽 ' + name"
                  @click="removeBlockedAuthor(name)"
                >
                  <svg class="ic" aria-hidden="true"><use href="#i-x" /></svg>
                </button>
              </li>
            </ul>
            <p v-else class="settings-note set-blocked__empty">
              还没有屏蔽任何作者。屏蔽后该作者的作品会从画廊 / 搜索 / 收藏页一并隐藏（收藏本身不删除）。
            </p>
            <form class="set-blocked__form" @submit.prevent="addBlockedAuthor">
              <label class="sr-only" for="cfgBlockAuthor">要屏蔽的作者昵称</label>
              <input
                id="cfgBlockAuthor"
                v-model="blockDraft"
                class="set-input"
                type="text"
                placeholder="输入作者昵称（精确匹配，大小写敏感）"
                autocomplete="off"
                maxlength="64"
              />
              <button class="btn btn--ghost" type="submit">屏蔽</button>
              <button
                v-if="settings.blockedAuthors.length"
                class="btn btn--ghost"
                type="button"
                @click="confirmKind = 'blocked'"
              >
                <svg class="ic" aria-hidden="true"><use href="#i-trash" /></svg>清空名单
              </button>
            </form>
          </div>
        </div>
      </details>

      <!-- 03 播放：自动连播（即时生效） -->
      <details class="set-group" open>
        <summary class="set-group__summary">
          <span class="set-group__no">03</span>
          <span class="section__title set-group__title">播放</span>
          <span class="set-group__hint">自动连播 · 即时生效</span>
          <span class="set-group__chev" aria-hidden="true"></span>
        </summary>
        <div class="set-group__body">
          <label class="set-toggle">
            <input
              class="set-toggle__input"
              type="checkbox"
              :checked="settings.autoplay"
              @change="onSwitchChange('autoplay', $event)"
            />
            <span class="set-toggle__track" aria-hidden="true"><span class="set-toggle__knob" /></span>
            <span class="set-toggle__text">
              <span class="set-toggle__title">自动连播 / AUTOPLAY</span>
              <span class="set-toggle__desc">
                详情里图片帧每 2 秒自动切下一张，视频播完自动进下一帧；关掉浮层或切帧立即停表。
              </span>
            </span>
          </label>
          <p class="settings-note set-foot-note">
            系统开启「减少动态效果」时自动连播默认关闭（仍可在这里手动打开）。
          </p>
        </div>
      </details>

      <!-- 04 收藏管理 -->
      <details class="set-group" open>
        <summary class="set-group__summary">
          <span class="set-group__no">04</span>
          <span class="section__title set-group__title">收藏管理</span>
          <span class="set-group__hint">本地 IndexedDB · 导出 / 导入 / 清空</span>
          <span class="set-group__chev" aria-hidden="true"></span>
        </summary>
        <div class="set-group__body">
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
          <div class="settings-actions set-actions">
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
              @click="confirmKind = 'favorites'"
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
          <p class="settings-note set-foot-note">
            图片 blob 存储在 IndexedDB 的 images 表（尽力缓存，浏览器可随时回收）；收藏记录在 favorites 表。
          </p>
        </div>
      </details>

      <!-- 05 关于 -->
      <details class="set-group">
        <summary class="set-group__summary">
          <span class="set-group__no">05</span>
          <span class="section__title set-group__title">关于</span>
          <span class="set-group__hint">存储键 · 接口地址 · 缓存策略</span>
          <span class="set-group__chev" aria-hidden="true"></span>
        </summary>
        <div class="set-group__body">
          <div class="about-grid">
            <p class="about-row">
              <span class="about-row__key mono">PROVIDERS</span>
              <span class="about-row__val">{{ providers.map((p) => p.name).join(' / ') || '—' }}</span>
            </p>
            <p class="about-row">
              <span class="about-row__key mono">LOCALSTORAGE</span>
              <span class="about-row__val">{{ SETTINGS_KEY }} · v{{ SETTINGS_VERSION }}</span>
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
          <p class="settings-note set-foot-note">
            站内不下载整帖、不做定时抓取、不保存服务端设置：画廊、收藏、设置全部发生在浏览器侧。
          </p>
        </div>
      </details>

      <!-- 06 API 参考 -->
      <details class="set-group" open>
        <summary class="set-group__summary">
          <span class="set-group__no">06</span>
          <span class="section__title set-group__title">API 参考</span>
          <span class="set-group__hint">公开只读接口 v1 · 无需鉴权</span>
          <span class="set-group__chev" aria-hidden="true"></span>
        </summary>
        <div class="set-group__body">
          <p class="settings-note set-foot-note">
            本站的公开只读接口（v1）：全部为 GET、无需鉴权、按 IP 限流。可直接用于接入其他项目。
          </p>
          <ApiReference />
        </div>
      </details>
    </div>
  </div>

  <ConfirmDialog
    :open="confirmKind !== null"
    :title="confirmTitle"
    :message="confirmMessage"
    :confirm-label="confirmLabel"
    @confirm="onConfirm"
    @cancel="confirmKind = null"
  />
</template>

<style scoped>
/* ==========================================================================
   设置页（方案 B 黄黑工业风）：分组用原生 <details>/<summary> 折叠，零 JS 可访问。
   令牌一律 var() 引 tokens.css；此文件不写死颜色。
   ========================================================================== */
.set-shell {
  display: grid;
  gap: 14px;
  /* 设置面板内部滚动不把滚动链传给外层 .scroll-area（单滚动容器约定保持不变） */
  overscroll-behavior: contain;
}

/* ---------- 分组卡片 ---------- */
.set-group {
  background: var(--surface);
  border: 1px solid var(--line-strong);
  border-radius: var(--r-card);
  box-shadow: var(--panel-shadow);
  overscroll-behavior: contain;
}
.set-group + .set-group { margin-top: 0; }

.set-group__summary {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 56px;
  padding: 12px 16px;
  cursor: pointer;
  list-style: none;
  background: var(--surface-head);
  border-radius: var(--r-card);
  border-bottom: 1px solid transparent;
  transition: background var(--dur-2) var(--ease-out);
}
.set-group__summary::-webkit-details-marker { display: none; }
.set-group[open] > .set-group__summary {
  border-bottom-color: var(--line);
  border-radius: var(--r-card) var(--r-card) 0 0;
}
.set-group__summary:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }

.set-group__no {
  flex: 0 0 auto;
  display: inline-grid;
  place-items: center;
  min-width: 28px;
  height: 22px;
  padding: 0 6px;
  border-radius: 4px;
  background: var(--accent);
  color: var(--on-accent);
  font-family: var(--mono);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: .08em;
}
.set-group__title {
  flex: 0 0 auto;
  font-family: var(--condensed);
  font-size: 18px;
  font-weight: 700;
  letter-spacing: .04em;
  color: var(--ink);
}
.set-group__hint {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-family: var(--mono);
  font-size: 10.5px;
  letter-spacing: .1em;
  color: var(--muted);
}
.set-group__chev {
  flex: 0 0 auto;
  width: 9px;
  height: 9px;
  margin-left: 2px;
  border-right: 2px solid var(--muted);
  border-bottom: 2px solid var(--muted);
  transform: rotate(45deg) translateY(-2px);
  transition: transform var(--dur-2) var(--ease-out), border-color var(--dur-2) var(--ease-out);
}
.set-group[open] > .set-group__summary .set-group__chev {
  transform: rotate(-135deg) translateY(-2px);
  border-color: var(--accent);
}

.set-group__body { padding: 18px 16px 20px; }
.set-group__body > .field { margin-bottom: 0; }
.set-group__body > .field + .field { margin-top: 18px; }
.set-actions { margin-top: 20px; }
.set-foot-note { margin-top: 14px; }
.set-sort-wrap { max-width: 340px; }

/* ---------- 内容筛选分段 ---------- */
.set-seg {
  display: inline-flex;
  gap: 2px;
  padding: 3px;
  background: var(--surface-2);
  border: 1px solid var(--line-strong);
  border-radius: var(--r-sm);
}
.set-seg__btn {
  min-width: 62px;
  min-height: 34px;
  padding: 0 14px;
  border: 0;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--ink-2);
  font-family: var(--condensed);
  font-size: 13px;
  letter-spacing: .08em;
  cursor: pointer;
  transition: background var(--dur-1) var(--ease-snappy), color var(--dur-1) var(--ease-snappy);
}
.set-seg__btn.is-active { background: var(--accent); color: var(--on-accent); font-weight: 700; }
.set-seg__btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

/* ---------- 自绘开关：原生 checkbox 铺满整行（保留键盘与屏读语义），视觉只画轨道 ---------- */
.set-toggle {
  position: relative;
  display: flex;
  align-items: flex-start;
  gap: 12px;
  margin-top: 16px;
  padding: 12px 14px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  border-radius: 0 var(--r2) 0 var(--r2);
  cursor: pointer;
}
.set-toggle__input {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  margin: 0;
  opacity: 0;
  cursor: pointer;
}
.set-toggle__track {
  position: relative;
  flex: 0 0 auto;
  width: 44px;
  height: 26px;
  margin-top: 1px;
  border-radius: var(--r-chip);
  background: var(--chip-bg);
  border: 1px solid var(--line-strong);
  transition: background var(--dur-2) var(--ease-out), border-color var(--dur-2) var(--ease-out);
}
.set-toggle__knob {
  position: absolute;
  top: 3px;
  left: 3px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: var(--muted);
  transition: transform var(--dur-2) var(--ease-snappy), background var(--dur-2) var(--ease-out);
}
.set-toggle__input:checked + .set-toggle__track { background: var(--accent-22); border-color: var(--accent); }
.set-toggle__input:checked + .set-toggle__track .set-toggle__knob {
  transform: translateX(18px);
  background: var(--accent);
}
.set-toggle__input:focus-visible + .set-toggle__track { outline: 2px solid var(--accent); outline-offset: 3px; }
.set-toggle__text { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.set-toggle__title { font-size: 13px; font-weight: 600; letter-spacing: .02em; color: var(--ink); }
.set-toggle__desc { font-size: 11.5px; line-height: 1.65; color: var(--muted); }
.set-group__body > .set-toggle:first-child { margin-top: 0; }

/* ---------- 屏蔽作者 chip 区 ---------- */
.set-blocked {
  margin-top: 18px;
  padding-top: 16px;
  border-top: 1px solid var(--line);
}
.set-blocked__head { display: flex; align-items: baseline; gap: 10px; }
.set-blocked__count { font-size: 11px; color: var(--muted); letter-spacing: .06em; }
.set-blocked__empty { margin-top: 10px; }
.set-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin: 12px 0 0;
  padding: 0;
  list-style: none;
}
.set-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  padding: 3px 4px 3px 12px;
  background: var(--chip-bg);
  border: 1px solid var(--line-strong);
  border-radius: var(--r-chip);
}
.set-chip__name {
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: 12px;
  color: var(--ink-2);
}
.set-chip__x {
  position: relative;
  flex: 0 0 auto;
  display: inline-grid;
  place-items: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
  transition: color var(--dur-1) var(--ease-snappy), background var(--dur-1) var(--ease-snappy);
}
/* 触屏热区补到 42px，不放大视觉尺寸 */
.set-chip__x::after { content: ''; position: absolute; inset: -8px; }
.set-chip__x .ic { width: 11px; height: 11px; }
.set-chip__x:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }

.set-blocked__form {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 14px;
}
.set-input {
  flex: 1 1 220px;
  min-width: 0;
  height: 40px;
  padding: 0 12px;
  background: var(--surface-2);
  color: var(--ink);
  border: 1px solid var(--line-strong);
  border-radius: var(--r-sm);
  font-size: 13px;
}
.set-input::placeholder { color: var(--placeholder); }
.set-input:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; border-color: var(--accent); }

/* ---------- 只允许在真 hover 设备上给 hover 反馈（防触屏 sticky hover） ---------- */
@media (hover: hover) and (pointer: fine) {
  .set-group__summary:hover { background: var(--surface-3); }
  .set-seg__btn:hover { color: var(--ink); }
  .set-toggle:hover { border-color: var(--line-card); }
  .set-chip__x:hover { color: var(--accent); background: var(--accent-15); }
}

@media (pointer: coarse) {
  .set-seg__btn { min-height: 44px; }
  .set-input { height: 44px; }
  .set-chip__x { width: 32px; height: 32px; }
}

@media (max-width: 720px) {
  /* 页头精简（与画廊同一套口径）：标题小一号、统计并排、副标题截断 */
  .page-head { gap: 8px; padding-bottom: 8px; }
  .page-head__title { font-size: 21px; line-height: 1.12; }
  .page-head__eyebrow { margin-bottom: 3px; font-size: 9px; letter-spacing: .1em; }
  .page-head__sub {
    margin-top: 3px;
    max-width: 24ch;
    font-size: 11px;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .page-head__aside { gap: 10px; padding-bottom: 1px; }
  .head-stat__num { font-size: 15px; }
  .head-stat__label { margin-top: 1px; font-size: 8.5px; letter-spacing: .08em; }

  /* 折叠组头：图标块 + 标题 + 折叠箭头都要在 360px 放得下 */
  .set-group__hint { display: none; }
  .set-group__summary { min-height: 48px; padding: 10px 12px; gap: 8px; }
  .set-group__title { font-size: 16px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .set-group__body { padding: 14px 12px 16px; }
  .set-toggle { padding: 10px 10px; gap: 10px; }
  .set-sort-wrap { max-width: none; }

  /* 分段控件占满一行，按钮各占 1/3，不再在窄屏挤成小方块 */
  .set-seg { display: flex; width: 100%; }
  .set-seg__btn { flex: 1 1 0; min-width: 0; min-height: 40px; padding: 0 8px; }

  /* 屏蔽作者：输入框整行，按钮各占一半并撑到 40px */
  .set-blocked__head { flex-wrap: wrap; gap: 4px 8px; }
  .set-blocked__form { gap: 6px; }
  .set-blocked__form .set-input { flex: 1 1 100%; }
  .set-blocked__form .btn { flex: 1 1 auto; min-height: 40px; padding: 10px 12px; }

  /* 保存 / 恢复默认 / 说明：按钮等宽换行，说明单独占行避免被挤成竖排 */
  .set-actions { flex-wrap: wrap; gap: 8px; margin-top: 16px; }
  .set-actions .btn { flex: 1 1 auto; min-height: 40px; padding: 10px 14px; }
  .settings-note { flex: 1 1 100%; font-size: 11.5px; }
  .stats { gap: 8px; }
  .about-row { grid-template-columns: 92px minmax(0, 1fr); gap: 8px; padding: 8px 0; }
}

@media (prefers-reduced-motion: reduce) {
  .set-group__chev,
  .set-seg__btn,
  .set-toggle__track,
  .set-toggle__knob,
  .set-chip__x,
  .set-group__summary { transition: none; }
}
</style>
