<script setup lang="ts">
import { ref, watch } from 'vue'

const props = withDefaults(
  defineProps<{
    eyebrow?: string
    title: string
    text?: string
    /** plain 空态 / boxed 盒状空态 / alert 错误横幅（role=alert，可关闭与重试） */
    tone?: 'plain' | 'boxed' | 'alert'
    /** alert 形态的重试按钮文案；传空串则不渲染重试按钮 */
    retryLabel?: string
    /** alert 形态是否可关闭 */
    dismissible?: boolean
  }>(),
  { eyebrow: '', text: '', tone: 'plain', retryLabel: '重试', dismissible: true }
)

const emit = defineEmits<{
  /** alert 形态点击「重试」 */
  retry: []
  /** alert 形态点击「关闭」；组件先自隐，父级可据此把数据也清掉 */
  dismiss: []
}>()

/** 关闭态：先自隐再通知父级，父级没移除也不会再显示 */
const dismissed = ref(false)

/** 新的错误文案到来 → 重新显示 */
watch(
  () => [props.title, props.text],
  () => {
    dismissed.value = false
  }
)

function onDismiss(): void {
  dismissed.value = true
  emit('dismiss')
}
</script>

<template>
  <div
    v-if="!dismissed"
    class="state"
    :class="{ 'state--boxed': tone === 'boxed', 'state--alert': tone === 'alert' }"
    :role="tone === 'alert' ? 'alert' : undefined"
  >
    <!-- 错误横幅（tone=alert）：一行式，可关闭 + 可重试 -->
    <template v-if="tone === 'alert'">
      <span class="state__icon" aria-hidden="true">
        <svg class="ic"><use href="#i-alert" /></svg>
      </span>
      <div class="state__body">
        <p v-if="eyebrow" class="eyebrow">{{ eyebrow }}</p>
        <h2 class="state__title">{{ title }}</h2>
        <p v-if="text" class="state__text">{{ text }}</p>
      </div>
      <div class="state__actions">
        <slot />
        <button
          v-if="retryLabel"
          class="btn btn--accent state__retry"
          type="button"
          @click="emit('retry')"
        >
          <svg class="ic" aria-hidden="true"><use href="#i-refresh" /></svg>{{ retryLabel }}
        </button>
        <button
          v-if="dismissible"
          class="state__close"
          type="button"
          aria-label="关闭提示"
          title="关闭"
          @click="onDismiss"
        >
          <svg class="ic" aria-hidden="true"><use href="#i-x" /></svg>
        </button>
      </div>
    </template>
    <template v-else>
      <div class="state__art" aria-hidden="true">
        <svg viewBox="0 0 120 120" fill="none">
          <circle class="state__art-ring" cx="60" cy="60" r="52" />
          <g class="state__art-frame" stroke-linecap="round" stroke-linejoin="round">
            <path d="M32 48V32h16M72 32h16v16M88 72v16H72M48 88H32V72" />
          </g>
          <circle class="state__art-lens" cx="60" cy="60" r="20" />
          <path class="state__art-blades" d="M60 40 48 61l23 2M44 50l22 20-10 8M78 52 58 73l12 6" />
          <circle class="state__art-dot" cx="91" cy="29" r="4.5" />
        </svg>
      </div>
      <p v-if="eyebrow" class="eyebrow">{{ eyebrow }}</p>
      <h2 class="state__title">{{ title }}</h2>
      <p v-if="text" class="state__text">{{ text }}</p>
      <div v-if="$slots.default" class="state__actions">
        <slot />
      </div>
    </template>
  </div>
</template>

<style scoped>
/* ==========================================================================
   错误横幅（tone=alert）：2px 危险色硬描边 + 不透明底；role=alert 由模板负责
   - 只有 alert 形态有专属样式，plain / boxed 仍走全局 .state 规则
   ========================================================================== */
.state--alert {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-start;
  gap: var(--s3);
  max-width: none;
  margin-top: var(--s4);
  padding: var(--s3) var(--s4);
  text-align: left;
  background: var(--surface-2);
  background: color-mix(in srgb, var(--danger) 12%, var(--surface));
  border: 2px solid var(--danger);
  border-radius: var(--r-card);
  box-shadow: var(--shadow-card);
}
.state--alert .state__icon {
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  width: 32px;
  height: 32px;
  color: var(--danger);
  background: var(--surface);
  border: 1px solid var(--danger);
  border-radius: var(--r-chip);
}
.state--alert .state__icon .ic { width: 18px; height: 18px; }
.state--alert .state__body { flex: 1 1 240px; min-width: 0; }
.state--alert .eyebrow {
  margin: 0;
  font-family: var(--mono);
  font-size: 10px;
  letter-spacing: .14em;
  color: var(--danger);
}
.state--alert .state__title {
  margin: 2px 0 0;
  font-family: var(--sans);
  font-size: var(--fs-body);
  font-weight: 600;
  line-height: 1.35;
  color: var(--ink);
}
.state--alert .state__text {
  margin-top: 4px;
  max-width: 68ch;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--ink-2);
  overflow-wrap: anywhere;
}
.state--alert .state__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: var(--s2);
  margin: 0 0 0 auto;
}
.state--alert .state__retry {
  min-height: 34px;
  padding: 6px 14px;
  font-size: 12.5px;
  gap: 6px;
}
.state--alert .state__retry .ic { width: 13px; height: 13px; }

/* 关闭按钮：34px 视觉 + 44×44 命中区（伪元素扩热区，不放大视觉尺寸） */
.state--alert .state__close {
  position: relative;
  display: grid;
  place-items: center;
  width: 34px;
  height: 34px;
  color: var(--ink-2);
  background: var(--surface);
  border: 1px solid var(--line-strong);
  border-radius: var(--r-chip);
  cursor: pointer;
  transition: color var(--dur-1) var(--ease-out), border-color var(--dur-1) var(--ease-out);
}
.state--alert .state__close .ic { width: 15px; height: 15px; }
.state--alert .state__close::after {
  content: "";
  position: absolute;
  /* 按钮 34px（含 1px 描边 → padding box 32px）：-6px 正好补到 44×44 */
  inset: -6px;
  border-radius: var(--r-chip);
}

@media (hover: hover) and (pointer: fine) {
  .state--alert .state__close:hover {
    color: var(--ink);
    border-color: var(--accent);
    background: var(--accent-10);
  }
}
@media (pointer: coarse) {
  .state--alert .state__close:active { transform: scale(.94); }
  .state--alert .state__retry:active { transform: scale(.98); }
}
@media (prefers-reduced-motion: reduce) {
  .state--alert .state__close { transition: none; }
}
</style>
