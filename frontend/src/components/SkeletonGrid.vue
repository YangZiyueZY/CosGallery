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
      :style="{ '--sk-i': group }"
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
    <div v-for="i in count" :key="i" class="sk-card" :style="{ '--sk-i': i }">
      <div class="sk-frame">
        <div class="sk-img" :class="'sk-img--' + shapes[i % shapes.length]" />
        <div class="sk-line" />
        <div class="sk-line sk-line--short" />
      </div>
    </div>
  </div>
</template>

<style scoped>
/* ==========================================================================
   骨架屏 shimmer：改成 transform 扫光（合成层友好）
   - 不再用 background-position 循环动画：那是 paint 级动画，铺满网格时每帧重绘
   - 每张骨架卡只挂一个 ::after 扫光层，且按卡片序号的 --sk-i 错开相位
   - 单图模式扫光挂在 .masonry > .sk-card，帖模式挂在 .post-card--skeleton，
     所以骨架块数量 = 卡片数，而不是图片数
   ========================================================================== */
.post-card--skeleton {
  position: relative;
  overflow: hidden;
  border-radius: var(--r-card-asym);
}
.masonry > .sk-card {
  position: relative;
  overflow: hidden;
  border-radius: var(--r-card-asym);
}

.post-card--skeleton::after,
.masonry > .sk-card::after {
  content: "";
  position: absolute;
  inset: 0;
  background: linear-gradient(100deg, transparent 34%, var(--shimmer-highlight) 50%, transparent 66%);
  transform: translateX(-100%);
  animation: cos-sk-sweep 1.35s var(--ease-linear) infinite;
  animation-delay: calc(var(--sk-i, 0) * -0.12s);
  pointer-events: none;
  will-change: transform;
}
@keyframes cos-sk-sweep {
  from { transform: translateX(-100%); }
  to { transform: translateX(100%); }
}

/* 停掉全局那套 background-position 循环，骨架块只留静态底色 */
.sk-card .sk-img,
.post-card--skeleton .sk-img {
  background: var(--photo-bg);
  animation: none;
}

@media (prefers-reduced-motion: reduce) {
  .post-card--skeleton::after,
  .masonry > .sk-card::after {
    animation: none;
    display: none;
  }
}
</style>
