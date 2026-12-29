<script setup lang="ts">
withDefaults(defineProps<{ count?: number; posts?: number }>(), { count: 8, posts: 0 })

const shapes = ['a', 'b', 'c', 'd', 'e', 'f']
const layout = [4, 3, 5, 6, 2, 5, 3, 4]
</script>

<template>
  <div v-if="posts" class="masonry masonry--posts" aria-hidden="true">
    <article
      v-for="group in posts"
      :key="'p' + group"
      class="post-card post-card--skeleton"
      :data-count="layout[group % layout.length]"
      :data-odd="layout[group % layout.length] % 2"
    >
      <div class="post-card__media">
        <div v-for="i in layout[group % layout.length]" :key="i" class="sk-card">
          <div class="sk-frame">
            <div class="sk-img" :class="'sk-img--' + shapes[i % shapes.length]" />
          </div>
        </div>
      </div>
      <div class="post-head post-head--sk">
        <div class="sk-line sk-line--meta" />
        <div class="sk-line sk-line--title" />
      </div>
    </article>
  </div>
  <div v-else class="masonry" aria-hidden="true">
    <div v-for="i in count" :key="i" class="sk-card">
      <div class="sk-frame">
        <div class="sk-img" :class="'sk-img--' + shapes[i % shapes.length]" />
        <div class="sk-line" />
        <div class="sk-line sk-line--short" />
      </div>
    </div>
  </div>
</template>
