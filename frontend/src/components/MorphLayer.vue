<script setup lang="ts">
/**
 * 全屏 morph 飞行层：ghost 的宿主容器。
 *
 * - 固定全屏、`pointer-events: none`、`z-index` 取 tokens 的 `--z-morph`（130，高于灯箱 100 / 对话框 120）。
 * - `Teleport to="body"`：飞行层不进 `#app` 的 diff 树，避免与 Vue 补丁抢节点。
 * - ghost 由 `lib/morph.ts` 用 `document.createElement` 建好后 `appendChild` 进来，
 *   **不写进本组件模板**；本组件也**不保存任何 ghost / Animation 句柄**（避免 Vue 代理 DOM 与无谓重渲）。
 * - 挂载时把容器登记给 lib（`setMorphHost`），卸载时清掉所有 ghost 与动画再注销。
 *
 * 用法（App 壳里放一次即可）：`<MorphLayer />`。
 * 若调用方想显式传宿主：`runMorph({ ..., host: morphLayerRef.getContainer() })`。
 */
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { cleanupMorph, setMorphHost } from '../lib/morph'

/** 模板锚点：挂载后立刻转存到普通变量并置空，响应式里不留 DOM 引用 */
const layer = ref<HTMLDivElement | null>(null)

/** 容器元素（普通变量，不是 ref/reactive —— 不参与响应式系统） */
let container: HTMLDivElement | null = null

onMounted(() => {
  container = layer.value
  layer.value = null
  setMorphHost(container)
})

onBeforeUnmount(() => {
  // 顺序要紧：先清 ghost（否则宿主一移除，lib 记的句柄就指向游离节点）
  cleanupMorph()
  setMorphHost(null)
  container = null
})

/** 显式取容器（想自己传 `host` 时用；一般不必，lib 已登记默认宿主） */
function getContainer(): HTMLDivElement | null {
  return container
}

defineExpose({ getContainer })
</script>

<template>
  <Teleport to="body">
    <div ref="layer" class="morph-layer" data-morph-layer aria-hidden="true"></div>
  </Teleport>
</template>

<style scoped>
.morph-layer {
  position: fixed;
  inset: 0;
  /* tokens.css 的层级表；写字面兜底值以防 token 未加载 */
  z-index: var(--z-morph, 130);
  pointer-events: none;
  overflow: hidden;
  /* 注意：不要加 contain: layout/paint —— 那会让本层成为 fixed 后代的包含块，
     而 ghost 的 left/top 是按视口坐标写的（getBoundingClientRect 的结果）。 */
}
</style>
