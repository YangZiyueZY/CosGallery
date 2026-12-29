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
    <p class="eyebrow">{{ eyebrow }}</p>
    <h2 class="state__title">{{ title }}</h2>
    <p v-if="text" class="state__text">{{ text }}</p>
    <div v-if="$slots.default" class="state__actions">
      <slot />
    </div>
  </div>
</template>
