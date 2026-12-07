<script setup lang="ts">
import { useToastStore } from '@/stores/toast'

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
      {{ item.message }}
    </div>
  </div>
</template>
