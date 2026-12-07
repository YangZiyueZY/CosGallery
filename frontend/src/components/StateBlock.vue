<script setup lang="ts">
withDefaults(
  defineProps<{
    eyebrow?: string
    title: string
    text?: string
    tone?: 'plain' | 'boxed'
  }>(),
  { eyebrow: 'EMPTY', text: '', tone: 'plain' }
)
</script>

<template>
  <div class="state" :class="{ 'state--boxed': tone === 'boxed' }">
    <p class="eyebrow">{{ eyebrow }}</p>
    <h2 class="state__title">{{ title }}</h2>
    <p class="state__text">{{ text }}</p>
    <div v-if="$slots.default" class="state__actions">
      <slot />
    </div>
  </div>
</template>
