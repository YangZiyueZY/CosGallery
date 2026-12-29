<script setup lang="ts">
import { computed, ref } from 'vue'
import { useDialogA11y } from '@/lib/dialog'

const props = defineProps<{
  open: boolean
  title: string
  message: string
  confirmLabel?: string
}>()

const emit = defineEmits<{ confirm: []; cancel: [] }>()

const rootEl = ref<HTMLElement | null>(null)
const openRef = computed(() => props.open)
const { onBackdropClick } = useDialogA11y(
  openRef,
  rootEl,
  () => emit('cancel'),
  { backdropClose: true }
)
</script>

<template>
  <div
    ref="rootEl"
    class="modal"
    :class="{ 'is-open': open }"
    role="dialog"
    aria-modal="true"
    aria-labelledby="modalTitle"
    :aria-hidden="open ? 'false' : 'true'"
    :inert="!open"
    @click="onBackdropClick"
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