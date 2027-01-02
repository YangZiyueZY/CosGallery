<script setup lang="ts">
/**
 * PerfOverlay —— 本地性能浮层（诊断用，默认不挂载）。
 *
 * 挂载条件（见 App.vue / lib/perfOverlay.ts 的 perfOverlayEnabled）：
 *   flag 表 perfOverlay = true（`?flags=perfOverlay` / `?flags=all` / localStorage）**或** `?perf=1`；
 *   两者都没有 → 组件根本不会创建，连 observer / 定时器都没有。
 *
 * 版式：方案 B —— 右下角半透明面板 + 等宽字，`position:fixed` + `pointer-events:none` + `aria-hidden`：
 *   - **不参与布局**（fixed 脱离文档流），所以不会引起 CLS；
 *   - 不可点击、不在无障碍树里（纯诊断读数）；
 *   - 数据来自 PerfOverlayCollector：PerformanceObserver + 1s 低频采样 + 400ms/2s 的 rAF 短窗口，
 *     没有常驻 rAF；
 *   - 卸载时 stop()：observer 全 disconnect、定时器清掉、在飞 rAF 取消（单测断言无泄漏）。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import {
  PerfOverlayCollector,
  emptyPerfSnapshot,
  formatPerfBytes,
  formatPerfCls,
  formatPerfFps,
  formatPerfMs,
  type PerfOverlaySnapshot
} from '@/lib/perfOverlay'

const props = withDefaults(defineProps<{ route?: string }>(), { route: '' })

const snapshot = ref<PerfOverlaySnapshot>(emptyPerfSnapshot())
let collector: PerfOverlayCollector | null = null
let unsubscribe: (() => void) | null = null

const fpsText = computed(() => formatPerfFps(snapshot.value.fps))
const lcpText = computed(() =>
  snapshot.value.supported.lcp ? formatPerfMs(snapshot.value.lcpMs) : '—'
)
const clsText = computed(() =>
  snapshot.value.supported.layoutShift ? formatPerfCls(snapshot.value.cls) : '—'
)
const longTaskText = computed(() => {
  if (!snapshot.value.supported.longtask) return '—'
  const count = snapshot.value.longTasks
  if (count <= 0) return '0 条'
  return count + ' 条 · 最长 ' + Math.round(snapshot.value.longestTaskMs) + ' ms'
})
const bytesText = computed(() => formatPerfBytes(snapshot.value.resourceBytes))
const routeText = computed(() => props.route || '—')

onMounted(() => {
  collector = new PerfOverlayCollector()
  unsubscribe = collector.subscribe((next) => {
    snapshot.value = next
  })
  collector.start()
  snapshot.value = collector.read()
})

onBeforeUnmount(() => {
  unsubscribe?.()
  unsubscribe = null
  collector?.stop()
  collector = null
})
</script>

<template>
  <!-- 纯读数：aria-hidden + pointer-events:none，不进无障碍树、不吃点击 -->
  <aside class="perf-overlay" id="perfOverlay" data-perf-overlay aria-hidden="true">
    <p class="perf-overlay__row">
      <span class="perf-overlay__k">FPS</span>
      <span class="perf-overlay__v" id="perfOverlayFps">{{ fpsText }}</span>
    </p>
    <p class="perf-overlay__row">
      <span class="perf-overlay__k">LCP</span>
      <span class="perf-overlay__v">{{ lcpText }}</span>
    </p>
    <p class="perf-overlay__row">
      <span class="perf-overlay__k">CLS</span>
      <span class="perf-overlay__v">{{ clsText }}</span>
    </p>
    <p class="perf-overlay__row">
      <span class="perf-overlay__k">长任务</span>
      <span class="perf-overlay__v">{{ longTaskText }}</span>
    </p>
    <p class="perf-overlay__row">
      <span class="perf-overlay__k">资源</span>
      <span class="perf-overlay__v">{{ bytesText }}</span>
    </p>
    <p class="perf-overlay__row perf-overlay__row--route">
      <span class="perf-overlay__k">路由</span>
      <span class="perf-overlay__v">{{ routeText }}</span>
    </p>
  </aside>
</template>

<style scoped>
/* 方案 B：右下角半透明面板 + 等宽字。fixed 脱离文档流 → 不影响布局、不产生 CLS。 */
.perf-overlay {
  position: fixed;
  right: calc(10px + env(safe-area-inset-right));
  bottom: calc(10px + env(safe-area-inset-bottom));
  z-index: var(--z-perf);
  display: grid;
  gap: 1px;
  box-sizing: border-box;
  min-width: 152px;
  max-width: min(66vw, 260px);
  margin: 0;
  padding: 7px 9px;
  border: 1px solid rgba(255, 255, 255, 0.16);
  border-radius: 8px;
  background: rgba(14, 13, 16, 0.72);
  color: #ece8df;
  font-family: ui-monospace, SFMono-Regular, 'JetBrains Mono', Menlo, Consolas, monospace;
  font-size: 10.5px;
  line-height: 1.5;
  letter-spacing: 0.01em;
  text-align: left;
  pointer-events: none;
  user-select: none;
  /* 自成一块：布局 / 样式 / 绘制都不外溢，也不参与外部重排 */
  contain: layout style paint;
}

.perf-overlay__row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  margin: 0;
  min-width: 0;
}

.perf-overlay__k {
  flex: 0 0 auto;
  color: rgba(236, 232, 223, 0.6);
  font-size: 9.5px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

.perf-overlay__v {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.perf-overlay__row--route .perf-overlay__v {
  color: rgba(236, 232, 223, 0.78);
}

@media (max-width: 639px) {
  .perf-overlay {
    min-width: 0;
    max-width: 58vw;
    padding: 6px 8px;
    font-size: 10px;
  }
}
</style>
