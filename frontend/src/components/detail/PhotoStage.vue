<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'

/**
 * PhotoStage —— 详情浮层的图片舞台（左栏媒体区）
 *
 * 职责：object-fit:contain 主图 / 低清氛围底图 / 左右箭头 / 计数器 / 点击进灯箱
 * 约束：
 *   - 纯展示组件，不读任何 store（props 收窄依赖，动作 emit 给壳 LightboxPane.vue）；
 *   - 保留 ui_check 依赖的 id：#lbStage #lbImg #lbPrev #lbNext #lbCounter；
 *   - 关闭态不写 img.src（隐藏态不解码、不占带宽），打开才挂源并走一次淡入；
 *   - B1：主图可见性只认「真的有像素」，不认「有没有等到 load 事件」——
 *     `settled` 事件把「这一帧已经能显示（load 或 error）」告诉壳，壳据此给自动连播计时，
 *     避免 2s 到点就换帧、慢图永远 opacity:0（只剩模糊氛围底）。
 */
interface Props {
  /**
   * 舞台主图地址（已按 provider 解析）：weibo / skland 是预览档（client.ts 的 stageUrlFor，
   * 30–500 KB，原图 3–7 MB 不进舞台），其余 provider 就是原图。空串 = 还没拿到内容。
   */
  src: string
  /** 低清氛围底图（160w 缩略）；仅 ≥961px 绘制，≤960 关模糊不画 */
  ambientSrc?: string
  /** 浮层是否打开（false 时不写 img.src） */
  active: boolean
  /** 计数器文案（003 / 020 由 stores/viewer.ts 提供，这里只显示不改格式） */
  counter?: string
  /** 图片替代文字（取作品标题） */
  alt?: string
  /** morph 落位后的边框脉冲（由壳 LightboxPane 控制） */
  landed?: boolean
  /** morph 整段短路（reduced-motion / 无源卡片）时改走 160ms 纯淡入 */
  instantFade?: boolean
}

const props = withDefaults(defineProps<Props>(), {
  ambientSrc: '',
  counter: '—',
  alt: '',
  landed: false,
  instantFade: false
})

const emit = defineEmits<{
  (event: 'prev'): void
  (event: 'next'): void
  (event: 'zoom'): void
  (event: 'close'): void
  /** 当前帧的主图已就绪（load 成功或 error 失败）；自动连播据此决定何时起表 */
  (event: 'settled'): void
}>()

const imgEl = ref<HTMLImageElement | null>(null)
const loaded = ref(false)
const broken = ref(false)

watch(
  () => [props.src, props.active] as const,
  async ([src, active]) => {
    broken.value = false
    // 关闭态（或没有源）时清掉 is-loaded，下次打开重新淡入；
    // 打开态换帧不重置，浏览器会保留上一帧画面直到新图解码完成，避免白闪
    if (!active || !src) {
      loaded.value = false
      return
    }
    // B1 兜底：换源后在下一个微任务自查一次 —— 命中缓存 / 元素复用 / load 事件在挂监听之前
    // 就已经发过（浏览器不会再补发）时，is-loaded 永远轮不到 @load 置位 → 主图恒透明。
    // 只要元素已经 complete 且 naturalWidth > 0（真有像素），就直接亮起来并通知壳。
    await nextTick()
    if (!props.active || props.src !== src) return
    syncLoadedFromElement()
  }
)

/** 按 img 元素自身的状态核对一次：有像素就当已加载（漏了 load 事件也能亮） */
function syncLoadedFromElement(): void {
  const el = imgEl.value
  if (!el || !el.complete || el.naturalWidth <= 0) return
  loaded.value = true
  broken.value = false
  emit('settled')
}

function onLoad(): void {
  loaded.value = true
  broken.value = false
  emit('settled')
}

function onError(): void {
  broken.value = true
  // 失败也算「这一帧已有结论」：不能让自动连播干等一个永远不会来的 load
  emit('settled')
}

/** 点在图片 / 箭头 / 计数器以外的舞台空白处 = 关闭浮层（沿用旧行为） */
function onStageClick(event: MouseEvent): void {
  const target = event.target as HTMLElement | null
  if (!target) return
  if (target.closest('img, button, a, .lb__counter')) return
  emit('close')
}
</script>

<template>
  <div class="lb__stage" id="lbStage" @click="onStageClick">
    <img
      v-if="ambientSrc && active"
      class="lb__ambient"
      :src="ambientSrc"
      alt=""
      aria-hidden="true"
      decoding="async"
      referrerpolicy="no-referrer"
    />
    <button
      class="lb__nav lb__nav--prev"
      id="lbPrev"
      type="button"
      aria-label="上一张（←）"
      @click.stop="emit('prev')"
    >
      <svg class="ic" aria-hidden="true"><use href="#i-chevron-left" /></svg>
    </button>
    <figure class="lb__figure">
      <img
        id="lbImg"
        ref="imgEl"
        class="lb__img"
        :class="{
          'is-loaded': loaded,
          'is-broken': broken,
          'is-idle': !active,
          'is-landed': landed,
          'is-morph-instant': instantFade
        }"
        :src="active ? src : undefined"
        :alt="alt"
        title="点击进入灯箱看原图"
        decoding="async"
        referrerpolicy="no-referrer"
        @load="onLoad"
        @error="onError"
        @click.stop="emit('zoom')"
      />
      <p v-if="broken" class="lb__broken mono" role="status">图片加载失败 · 可尝试「原图」</p>
    </figure>
    <button
      class="lb__nav lb__nav--next"
      id="lbNext"
      type="button"
      aria-label="下一张（→）"
      @click.stop="emit('next')"
    >
      <svg class="ic" aria-hidden="true"><use href="#i-chevron-right" /></svg>
    </button>
    <p class="lb__counter mono" id="lbCounter">{{ counter }}</p>
  </div>
</template>

<style scoped>
/* ---------- 舞台：占满左栏剩余高度，图片 contain 居中 ---------- */
.lb__stage {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  display: grid;
  place-items: center;
  padding: 16px 64px;
  overflow: hidden;
  background: var(--photo-bg);
  /* 横向滑动切图由壳统一接管（白名单外的 pointerdown 才启动），舞台自身不滚动 */
  touch-action: none;
  overscroll-behavior: contain;
}

/* ---------- 氛围底图：低清缩略 + 小半径 blur（20-smoothness 预算：不做 24px 大模糊） ---------- */
.lb__ambient {
  position: absolute;
  inset: -6%;
  width: 112%;
  height: 112%;
  object-fit: cover;
  filter: blur(10px) saturate(1.3) brightness(0.42);
  opacity: 0.56;
  pointer-events: none;
  user-select: none;
}

.lb__figure {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  min-height: 0;
  margin: 0;
}

.lb__img {
  display: block;
  width: auto;
  height: auto;
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  border-radius: 4px;
  cursor: zoom-in;
  opacity: 0;
  transform: scale(1.035);
  box-shadow: 0 24px 70px -28px rgba(0, 0, 0, 0.9);
  /* 只用 opacity / transform，不动布局属性 */
  transition: opacity var(--dur-3) var(--ease-out), transform var(--dur-3) var(--ease-out);
}

.lb__img.is-loaded {
  opacity: 1;
  transform: none;
}

.lb__img.is-broken {
  visibility: hidden;
}

/* morph 短路（reduced-motion / 无源卡片）→ 只留 160ms 纯淡入，不位移不缩放 */
.lb__img.is-morph-instant {
  transition: opacity 160ms var(--ease-linear, linear);
}

/* morph 落位脉冲：ghost 落点处一圈强调色光环，280ms 自然淡出（只动 box-shadow，不触发布局） */
.lb__img.is-landed {
  animation: cos-lb-land 280ms var(--ease-out, ease-out) both;
}
@keyframes cos-lb-land {
  from {
    box-shadow: 0 0 0 2px var(--accent), 0 24px 70px -28px rgba(0, 0, 0, 0.9);
  }
  to {
    box-shadow: 0 0 0 14px transparent, 0 24px 70px -28px rgba(0, 0, 0, 0.9);
  }
}

/* 关闭态：直接关过渡，避免隐藏后还在跑 opacity/transform（perf B12/B13） */
.lb__img.is-idle {
  transition: none;
  opacity: 0;
  transform: none;
}

/* ---------- 左右箭头 ---------- */
.lb__nav {
  position: absolute;
  top: 50%;
  z-index: 2;
  display: grid;
  place-items: center;
  width: 44px;
  height: 44px;
  border-radius: var(--r-chip);
  color: var(--ink);
  background: var(--surface-3);
  border: 2px solid var(--line-strong);
  transform: translateY(-50%);
  transition: background var(--dur-2) var(--ease-out), border-color var(--dur-2) var(--ease-out),
    transform var(--dur-1) var(--ease-out);
}

.lb__nav .ic {
  width: 20px;
  height: 20px;
}

.lb__nav--prev { left: 14px; }
.lb__nav--next { right: 14px; }

/* ---------- 计数器：常暗底 + 等宽数字（不动宽度，避免数字跳动） ---------- */
.lb__counter {
  position: absolute;
  left: 16px;
  bottom: 12px;
  z-index: 2;
  margin: 0;
  padding: 3px 10px;
  border-radius: var(--r-chip);
  font-size: 11px;
  letter-spacing: 0.12em;
  font-variant-numeric: tabular-nums;
  color: var(--badge-ink);
  background: var(--badge-bg);
  border: 1px solid var(--badge-line);
}

.lb__broken {
  position: absolute;
  left: 50%;
  top: 50%;
  margin: 0;
  transform: translate(-50%, -50%);
  font-size: 11px;
  letter-spacing: 0.1em;
  color: var(--muted);
  white-space: nowrap;
}

/* ---------- hover 只在精确指针设备上生效 ---------- */
@media (hover: hover) and (pointer: fine) {
  .lb__nav:hover {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--on-accent);
  }

  .lb__img.is-loaded:hover {
    transform: scale(1.012);
  }
}

@media (pointer: coarse) {
  .lb__nav:active {
    transform: translateY(-50%) scale(0.94);
  }
}

/* ---------- ≤960：浮层全屏，舞台收紧内边距、关掉氛围图模糊 ---------- */
@media (max-width: 960px) {
  .lb__stage {
    /* C1 追加：底部只为计数器留位（8px 边距 + 约 21px 计数块），其余还给主图 */
    padding: 6px 6px 34px;
    /* 实底：不用 backdrop-filter / 不画 blur 氛围图 */
    background: var(--room-bg);
  }

  .lb__ambient { display: none; }

  .lb__nav {
    width: 44px;
    height: 44px;
    background: var(--surface-2);
  }

  .lb__nav--prev { left: 4px; }
  .lb__nav--next { right: 4px; }

  .lb__counter {
    left: 10px;
    bottom: 8px;
  }
}
</style>
