<script setup lang="ts">
/**
 * 设置页里的 API 参考。
 *
 * 文档真源是后端 `/api/docs.md`（由仓库 docs/API.md 提供），前端只负责渲染：
 * - 用 marked 解析 Markdown（gfm 表格）；
 * - 解析结果过一遍 DOMParser：剥掉 script/style/iframe 与所有 on* 内联事件，
 *   把相对链接降级成不可点文本（静态站里 ./API-CONTRACT.md 这类路径没有意义）；
 * - 自动生成 h2/h3 目录，点击在容器内滚动定位。
 */
import { onMounted, ref } from 'vue'
import { marked } from 'marked'
import { apiUrl } from '@/api/client'

interface TocItem {
  id: string
  text: string
  level: number
}

const html = ref('')
const toc = ref<TocItem[]>([])
const loading = ref(true)
const error = ref('')
const expanded = ref(true)
const bodyEl = ref<HTMLElement | null>(null)

/** 同一次会话内只拉一次 */
let cached: { html: string; toc: TocItem[] } | null = null

function sanitizeAndDecorate(markdown: string): { html: string; toc: TocItem[] } {
  const raw = marked.parse(markdown, { async: false }) as string
  const doc = new DOMParser().parseFromString(raw, 'text/html')

  doc.querySelectorAll('script, style, iframe, object, embed').forEach((node) => node.remove())
  doc.querySelectorAll('*').forEach((el) => {
    for (const attr of Array.from(el.attributes)) {
      if (/^on/i.test(attr.name)) el.removeAttribute(attr.name)
    }
  })

  const items: TocItem[] = []
  doc.querySelectorAll('h2, h3').forEach((heading, index) => {
    const id = `api-doc-h${index}`
    heading.id = id
    items.push({
      id,
      text: (heading.textContent || '').trim(),
      level: heading.tagName === 'H2' ? 2 : 3
    })
  })

  doc.querySelectorAll('a[href]').forEach((anchor) => {
    const href = anchor.getAttribute('href') || ''
    if (/^https?:/i.test(href)) {
      anchor.setAttribute('target', '_blank')
      anchor.setAttribute('rel', 'noopener noreferrer')
    } else if (!href.startsWith('#')) {
      anchor.removeAttribute('href')
      anchor.classList.add('api-doc__deadlink')
    }
  })

  return { html: doc.body.innerHTML, toc: items }
}

async function load(): Promise<void> {
  if (cached) {
    html.value = cached.html
    toc.value = cached.toc
    loading.value = false
    return
  }
  loading.value = true
  error.value = ''
  try {
    const response = await fetch(apiUrl('/api/docs.md'), { credentials: 'omit' })
    if (!response.ok) throw new Error('HTTP ' + response.status)
    const markdown = await response.text()
    cached = sanitizeAndDecorate(markdown)
    html.value = cached.html
    toc.value = cached.toc
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '文档加载失败'
  } finally {
    loading.value = false
  }
}

function jumpTo(id: string): void {
  const target = bodyEl.value?.querySelector('#' + id)
  if (target && bodyEl.value) {
    bodyEl.value.scrollTo({ top: (target as HTMLElement).offsetTop - 8, behavior: 'smooth' })
  }
}

onMounted(load)
</script>

<template>
  <div class="api-doc">
    <div class="api-doc__bar">
      <button class="btn btn--ghost" type="button" @click="expanded = !expanded">
        {{ expanded ? '收起文档' : '展开文档' }}
      </button>
      <a class="btn btn--ghost" :href="apiUrl('/api/docs.md')" target="_blank" rel="noopener noreferrer">
        Markdown 原文
      </a>
      <a class="btn btn--ghost" :href="apiUrl('/api/openapi.json')" target="_blank" rel="noopener noreferrer">
        OpenAPI JSON
      </a>
      <span class="api-doc__hint mono">{{ apiUrl('/api') }}</span>
    </div>

    <p v-if="loading" class="settings-note">正在加载接口文档…</p>
    <p v-else-if="error" class="settings-note">
      文档加载失败（{{ error }}）。可直接打开
      <a :href="apiUrl('/api/docs.md')" target="_blank" rel="noopener noreferrer">/api/docs.md</a>。
    </p>

    <div v-else-if="expanded" class="api-doc__layout">
      <nav class="api-doc__toc" aria-label="接口文档目录">
        <button
          v-for="item in toc"
          :key="item.id"
          class="api-doc__toc-item"
          :class="{ 'api-doc__toc-item--sub': item.level === 3 }"
          type="button"
          @click="jumpTo(item.id)"
        >
          {{ item.text }}
        </button>
      </nav>
      <!-- 内容来自本站后端提供的 Markdown，已在 sanitizeAndDecorate 中剥离脚本与内联事件 -->
      <article ref="bodyEl" class="api-doc__body" v-html="html"></article>
    </div>
  </div>
</template>
