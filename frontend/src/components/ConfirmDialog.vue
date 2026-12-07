<script setup lang="ts">
defineProps<{
  open: boolean
  title: string
  message: string
  confirmLabel?: string
}>()

const emit = defineEmits<{ confirm: []; cancel: [] }>()
</script>

<template>
  <div
    class="modal"
    :class="{ 'is-open': open }"
    role="dialog"
    aria-modal="true"
    aria-labelledby="modalTitle"
    :aria-hidden="open ? 'false' : 'true'"
  >
    <div class="modal__panel">
      <p class="eyebrow">CONFIRM</p>
      <h2 class="modal__title" id="modalTitle">{{ title }}</h2>
      <p class="modal__msg">{{ message }}</p>
      <div class="modal__actions">
        <button class="btn btn--ghost" type="button" @click="emit('cancel')">取消</button>
        <button class="btn btn--accent" type="button" @click="emit('confirm')">
          {{ confirmLabel || '确定' }}
        </button>
      </div>
    </div>
  </div>
</template>
