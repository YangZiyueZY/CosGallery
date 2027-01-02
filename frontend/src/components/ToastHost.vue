<script setup lang="ts">
import { useToastStore } from '@/stores/toast'

/**
 * ToastHost —— 轻量提示（方案 B 视觉）：底部居中、role=status + aria-live=polite、
 * 不拦截点击（pointer-events:none）；≤720px 上抬 78px 避开底部的返回顶部 FAB。
 */
const toast = useToastStore()
</script>

<template>
  <div class="toasts" role="status" aria-live="polite" aria-atomic="false">
    <div
      v-for="item in toast.items"
      :key="item.id"
      class="toast"
      :class="{ 'toast--error': item.tone === 'error' }"
    >
      <svg class="ic toast__icon" aria-hidden="true"><use :href="item.tone === 'error' ? '#i-alert' : '#i-check'" /></svg>
      <span class="toast__text">{{ item.message }}</span>
    </div>
  </div>
</template>

<style scoped>
.toasts {
  position: fixed;
  left: 50%;
  bottom: calc(20px + env(safe-area-inset-bottom));
  transform: translateX(-50%);
  z-index: var(--z-toast);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  width: max-content;
  max-width: min(92vw, 420px);
  pointer-events: none;
}

.toast {
  display: flex;
  align-items: center;
  gap: 8px;
  max-width: 100%;
  padding: 10px 14px;
  border-radius: 10px;
  border: 2px solid var(--line-strong);
  background: var(--surface-3);
  color: var(--ink);
  box-shadow: var(--panel-shadow);
  font-size: 12.5px;
  line-height: 1.5;
  animation: toast-pop var(--dur-3) var(--ease-out) both;
}

.toast--error { border-color: var(--danger); }

.toast__icon { width: 16px; height: 16px; flex: 0 0 auto; color: var(--accent); }
.toast--error .toast__icon { color: var(--danger); }

@keyframes toast-pop {
  from { opacity: 0; transform: translateY(12px) scale(.94); }
  to { opacity: 1; transform: none; }
}

/* ≤720px：上抬避开底部返回顶部 FAB（44px + 底部安全区） */
@media (max-width: 720px) {
  .toasts { bottom: calc(78px + env(safe-area-inset-bottom)); }
}
</style>
