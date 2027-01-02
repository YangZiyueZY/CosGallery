<script setup lang="ts">
/**
 * LevelBar —— 等级 / 称号 / XP 进度条（参考站功能 #11，方案 B 黄黑工业风）
 *
 * 结构：斜切 LV 徽章（--accent 底 + --on-accent 字）+ 称号 + 百分比 + --xp-gradient 进度条。
 * 进度条只用 transform: scaleX()（合成层友好，零 layout / 零 paint 重排），
 * 值写进 CSS 变量 --level-progress（0~1）；prefers-reduced-motion 下不加过渡。
 *
 * 可复用性：xp / level 都是**可选 props** ——
 *   不传 → 自动取 profile store（MastheadBar、设置页直接 <LevelBar /> 即可）；
 *   传了 → 组件完全不依赖 store，按传入值渲染（静态样张 / 单测 / 预览页可用）。
 *
 * 无障碍：外层 role=group + aria-label 播报「等级 N · 称号」；
 * 真正的进度语义挂在进度条 .level-bar__track 上：role=progressbar + aria-valuemin/max/now/valuetext。
 *
 * 生命周期：只在挂载后用一次 rAF 打开过渡（避免首帧从 0 滑进来），
 * 通过 useCleanup 登记，组件卸载自动 cancel，不留定时器。
 */
import { computed, onMounted, ref } from 'vue'
import type { CSSProperties } from 'vue'
import { useCleanup } from '@/composables/useCleanup'
import { levelProgress, titleForLevel, useProfileStore } from '@/stores/profile'

const props = withDefaults(
  defineProps<{
    /** 显式 XP（可选）：不传则取 profile store */
    xp?: number
    /** 显式等级（可选）：不传则由 xp 计算；传了则以它为准（称号按等级算） */
    level?: number
    /** 紧凑模式：只留 LV 徽章 + 细进度条，不显示称号与百分比（窄屏可用） */
    compact?: boolean
    /** 进度条的无障碍名称 */
    ariaLabel?: string
  }>(),
  { ariaLabel: '等级进度' }
)

const cleanup = useCleanup()
const ready = ref(false)

/** store 只在能拿到 Pinia 时才用（组件在 Pinia 之外单独渲染时不至于抛错） */
const store = ((): ReturnType<typeof useProfileStore> | null => {
  try {
    return useProfileStore()
  } catch {
    return null
  }
})()

/** 当前 XP：props 优先，其次 store，最后回落 0 */
const currentXp = computed(() => props.xp ?? store?.xp ?? 0)
/** 由 XP 推出的等级 / 称号 / 进度（纯函数，和 store 里同一套口径） */
const info = computed(() => levelProgress(currentXp.value))
/** 展示用等级：显式 level prop 可覆盖 */
const currentLevel = computed(() => {
  const override = props.level
  return typeof override === 'number' && Number.isFinite(override) ? override : info.value.level
})
const currentTitle = computed(() => titleForLevel(currentLevel.value))
const percentText = computed(() => (info.value.isMax ? '已满级' : `${info.value.percent}%`))
const groupLabel = computed(() => `等级 ${currentLevel.value} · ${currentTitle.value}`)
const valueText = computed(() =>
  info.value.isMax
    ? `等级 ${currentLevel.value}，${currentTitle.value}，已满级`
    : `等级 ${currentLevel.value}，${currentTitle.value}，当前等级进度 ${info.value.percent}%`
)
/** 进度写进 CSS 变量，由 .level-bar__fill 的 scaleX() 消费 */
const fillStyle = computed<CSSProperties>(() => ({ '--level-progress': String(info.value.ratio) }))

onMounted(() => {
  // 首帧定位完成后再打开过渡，避免挂载瞬间进度条从 0 滑上来
  cleanup.raf(() => {
    ready.value = true
  })
})
</script>

<template>
  <div
    class="level-bar"
    :class="{ 'is-ready': ready, 'is-max': info.isMax, 'is-compact': compact }"
    role="group"
    :aria-label="groupLabel"
    :data-level="currentLevel"
    :data-xp="info.xp"
  >
    <span class="level-bar__lv" aria-hidden="true">
      <span class="level-bar__lv-inner">
        <span class="level-bar__lv-tag">LV</span>
        <span class="level-bar__lv-num">{{ currentLevel }}</span>
      </span>
    </span>
    <span class="level-bar__body">
      <span v-if="!compact" class="level-bar__row">
        <span class="level-bar__title">{{ currentTitle }}</span>
        <span class="level-bar__percent">{{ percentText }}</span>
      </span>
      <span
        class="level-bar__track"
        role="progressbar"
        :aria-label="ariaLabel"
        aria-valuemin="0"
        aria-valuemax="100"
        :aria-valuenow="info.percent"
        :aria-valuetext="valueText"
      >
        <span class="level-bar__fill" :style="fillStyle" />
      </span>
    </span>
  </div>
</template>

<style scoped>
.level-bar {
  display: inline-flex;
  align-items: stretch;
  gap: 8px;
  min-width: 168px;
  height: 36px;
  padding-right: 12px;
  overflow: hidden;
  color: var(--ink);
  background: var(--surface-3);
  border: 1px solid var(--line-strong);
  border-radius: var(--r1);
  box-shadow: inset 1px 1px 0 var(--bevel-top), 0 0 0 2px var(--keyline);
}

/* 斜切 LV 徽章：本体 skewX，内部文字反向矫正，保持可读 */
.level-bar__lv {
  display: inline-flex;
  align-items: center;
  flex: 0 0 auto;
  margin-left: -6px;
  padding: 0 12px 0 14px;
  background: var(--accent);
  color: var(--on-accent);
  font-family: var(--condensed);
  line-height: 1;
  transform: skewX(var(--skew-text));
  box-shadow: inset 1px 1px 0 rgba(255, 255, 255, .32);
}

.level-bar__lv-inner {
  display: inline-flex;
  align-items: baseline;
  gap: 4px;
  transform: skewX(calc(var(--skew-text) * -1));
}

.level-bar__lv-tag {
  font-size: var(--fs-label-sm);
  font-weight: 900;
  letter-spacing: .06em;
}

.level-bar__lv-num {
  font-size: var(--fs-lg);
  font-weight: 900;
  font-variant-numeric: tabular-nums;
}

.level-bar__body {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  justify-content: center;
  gap: 5px;
  min-width: 0;
  padding: 2px 0;
}

.level-bar__row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.level-bar__title {
  overflow: hidden;
  font-size: var(--fs-label);
  font-weight: 700;
  letter-spacing: .04em;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.level-bar__percent {
  flex: 0 0 auto;
  font-family: var(--mono);
  font-size: var(--fs-label-sm);
  font-variant-numeric: tabular-nums;
  color: var(--muted);
}

/* 进度条：轨道内凹，填充层走 --xp-gradient 并用 scaleX 推进 */
.level-bar__track {
  position: relative;
  display: block;
  height: 6px;
  overflow: hidden;
  background: var(--surface-2);
  border-radius: 1px;
  box-shadow: inset 0 0 0 1px var(--line);
}

.level-bar__fill {
  position: absolute;
  inset: 0;
  background: var(--xp-gradient);
  transform-origin: 0 50%;
  transform: scaleX(var(--level-progress, 0)) translateZ(0);
  will-change: transform;
}

.level-bar.is-ready .level-bar__fill {
  transition: transform var(--dur-panel) var(--ease-out);
}

.level-bar.is-max .level-bar__title {
  color: var(--accent-ink);
}

/* 紧凑模式：只留徽章 + 进度条 */
.level-bar.is-compact {
  min-width: 104px;
  height: 28px;
  padding-right: 10px;
}

.level-bar.is-compact .level-bar__lv {
  padding: 0 10px 0 12px;
}

.level-bar.is-compact .level-bar__lv-num {
  font-size: var(--fs-meta);
}

.level-bar.is-compact .level-bar__body {
  padding: 6px 0;
}

/* 窄屏：让徽章与进度条按可用宽度压缩，不撑爆 header 第一行 */
@media (max-width: 720px) {
  .level-bar {
    min-width: 0;
    max-width: 100%;
  }

  .level-bar__title {
    max-width: 9em;
  }
}

@media (prefers-reduced-motion: reduce) {
  .level-bar.is-ready .level-bar__fill {
    transition: none;
  }
}
</style>
