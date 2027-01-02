<script setup lang="ts">
/**
 * MediaToolbar —— 媒体区底部工具条（左：作品信息触发；右：连播 / 收藏 / 保存分组）
 *
 * 约束：
 *   - 保留 ui_check 依赖的 id：#lbFav #lbDl #lbPost #lbOpen（原名不变）；
 *   - 触屏命中区 ≥44×44（最小高度直接给到 44px，icon-only 也不缩水）；
 *   - 纯展示：动作全部 emit 给壳，本组件不读 store、不发请求。
 */
interface Props {
  /** 是否已收藏（壳读 favorites store 后传入） */
  faved: boolean
  /** 下载进行中（按钮 aria-busy + disabled） */
  busy: boolean
  /** 自动连播开关（值来自 settings.autoplay） */
  autoplay: boolean
  /** 作品信息抽屉是否展开（≤960 有意义，桌面端按钮不显示） */
  infoOpen: boolean
  /** 是否给下载按钮（HLS 流不提供直接下载） */
  canDownload: boolean
  /** 下载按钮 title 提示：视频下载 mp4 / 普通下载 */
  downloadHint: string
  /** 授权门禁：true = 禁止保存原图（lib/download.ts 的 isDownloadBlocked） */
  downloadBlocked: boolean
  /** 被门禁拦下的原因（downloadBlockedReason，直接做 title） */
  downloadBlockedHint: string
  /** 原帖链接（已过 safeHttpUrl；空串则不出按钮） */
  postLink: string
  /** 原图链接（仅图片帧；空串则不出按钮） */
  openImageLink: string
  /** 当前帧是不是视频（视频帧不出「原图」） */
  isVideo: boolean
  /** 作者昵称（左侧展示，长名截断） */
  author: string
}

const props = withDefaults(defineProps<Props>(), {
  downloadHint: '下载',
  downloadBlocked: false,
  downloadBlockedHint: '',
  author: ''
})

const emit = defineEmits<{
  (event: 'toggle-favorite'): void
  (event: 'download'): void
  (event: 'toggle-autoplay'): void
  (event: 'toggle-info'): void
}>()

/** 模板里直接读 props.xxx；保留变量名避免 noUnusedLocals 误报 */
const toolbar = props
</script>

<template>
  <div class="lb__bar" id="detailMediaToolbar">
    <div class="lb__bar-main">
      <button
        class="lb__btn lb__btn--info"
        id="detailInfoBtn"
        type="button"
        :class="{ 'is-on': toolbar.infoOpen }"
        aria-controls="detailDrawer"
        :aria-expanded="toolbar.infoOpen ? 'true' : 'false'"
        aria-label="作品信息"
        @click="emit('toggle-info')"
      >
        <svg class="ic" aria-hidden="true"><use href="#i-list" /></svg>
        <span class="lb__btn-label">作品信息</span>
      </button>
      <p class="lb__author mono" :title="toolbar.author">{{ toolbar.author || '—' }}</p>
    </div>

    <div class="lb__actions" role="group" aria-label="作品操作">
      <button
        class="lb__btn"
        id="lbAutoplay"
        type="button"
        :class="{ 'is-on': toolbar.autoplay }"
        :aria-pressed="toolbar.autoplay ? 'true' : 'false'"
        title="自动连播：图片 2 秒一张，视频播完进下一帧"
        aria-label="自动连播"
        @click="emit('toggle-autoplay')"
      >
        <svg class="ic" aria-hidden="true"><use href="#i-clock" /></svg>
        <span class="lb__btn-label">自动连播</span>
      </button>

      <button
        class="lb__btn"
        id="lbFav"
        type="button"
        :class="{ 'is-on': toolbar.faved }"
        :aria-pressed="toolbar.faved ? 'true' : 'false'"
        @click="emit('toggle-favorite')"
      >
        <svg class="ic" aria-hidden="true"><use href="#i-heart" /></svg>
        <span class="lb__btn-label">{{ toolbar.faved ? '已收藏' : '收藏' }}</span>
      </button>

      <button
        v-if="toolbar.canDownload"
        class="lb__btn"
        id="lbDl"
        type="button"
        :disabled="toolbar.busy || toolbar.downloadBlocked"
        :aria-busy="toolbar.busy ? 'true' : 'false'"
        :title="toolbar.downloadBlocked ? toolbar.downloadBlockedHint : toolbar.downloadHint"
        @click="emit('download')"
      >
        <svg class="ic" aria-hidden="true"><use href="#i-download" /></svg>
        <span class="lb__btn-label">保存</span>
      </button>

      <a
        v-if="toolbar.postLink"
        class="lb__btn"
        id="lbPost"
        :href="toolbar.postLink"
        target="_blank"
        rel="noopener noreferrer"
        title="打开原帖"
      >
        <svg class="ic" aria-hidden="true"><use href="#i-post" /></svg>
        <span class="lb__btn-label">原帖</span>
      </a>

      <a
        v-if="!toolbar.isVideo && toolbar.openImageLink"
        class="lb__btn"
        id="lbOpen"
        :href="toolbar.openImageLink"
        target="_blank"
        rel="noopener noreferrer"
        title="原图"
      >
        <svg class="ic" aria-hidden="true"><use href="#i-external" /></svg>
        <span class="lb__btn-label">原图</span>
      </a>
    </div>
  </div>
</template>

<style scoped>
.lb__bar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 16px calc(10px + env(safe-area-inset-bottom));
  border-top: 1px solid var(--line);
  background: var(--surface);
}

.lb__bar-main {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.lb__author {
  margin: 0;
  overflow: hidden;
  font-size: 11px;
  letter-spacing: 0.06em;
  color: var(--muted);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.lb__actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex: 0 0 auto;
}

.lb__btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  min-height: 44px;
  /* ≤480 时文字标签整排隐藏（按钮变 44×44 纯图标），宽度一律不随内容变化 */
  flex: 0 0 auto;
  white-space: nowrap;
  padding: 0 14px;
  border-radius: var(--r-chip);
  border: 2px solid var(--line-strong);
  background: var(--surface-3);
  color: var(--ink);
  font-family: var(--sans);
  font-size: 12.5px;
  letter-spacing: 0.02em;
  line-height: 1;
  text-decoration: none;
  transition: background var(--dur-2) var(--ease-out), border-color var(--dur-2) var(--ease-out),
    color var(--dur-2) var(--ease-out), transform var(--dur-1) var(--ease-out);
}

.lb__btn .ic {
  width: 17px;
  height: 17px;
  flex: 0 0 auto;
}

.lb__btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.lb__btn.is-on {
  border-color: var(--accent);
  color: var(--accent-ink);
  background: var(--accent-10);
}

.lb__btn.is-on .ic {
  fill: var(--accent);
  stroke: var(--accent);
}

/* 作品信息触发按钮：≤960 是抽屉入口（移动端等于抓手），桌面端隐藏 */
.lb__btn--info { display: none; }

@media (hover: hover) and (pointer: fine) {
  .lb__btn:not(:disabled):hover {
    border-color: var(--accent);
    background: var(--accent-15);
    color: var(--ink);
  }

  .lb__btn.is-on:hover {
    background: var(--accent-22);
  }
}

@media (pointer: coarse) {
  .lb__btn:not(:disabled):active { transform: scale(0.95); }
}

/* ---------- ≤960：全屏浮层，工具条贴底 ---------- */
@media (max-width: 960px) {
  .lb__bar {
    /* C1 追加：移动端工具条收薄一点，把高度让给舞台；底边始终留 env(safe-area-inset-bottom) */
    padding: 6px 10px calc(8px + env(safe-area-inset-bottom));
    gap: 8px;
    flex-wrap: nowrap;
  }

  .lb__btn--info { display: inline-flex; }

  .lb__author { display: none; }

  /* 721–960：自动连播只留图标（文字标签让位给更重要的操作） */
  #lbAutoplay .lb__btn-label { display: none; }

  #lbAutoplay {
    width: 44px;
    padding: 0;
  }
}

/* ---------- ≤480：全部按钮只留图标 ---------- */
@media (max-width: 480px) {
  .lb__btn-label { display: none; }

  .lb__btn {
    width: 44px;
    padding: 0;
  }

  .lb__actions { gap: 6px; }

  /* 作品信息按钮与其它工具按钮同排对齐：icon-only 44×44（旧版 44 宽里塞 4 个字 → 竖排换行成 54 高）；
     #detailInfoBtn / aria-label / aria-controls / aria-expanded 一个都没动 */
  .lb__btn--info {
    width: 44px;
    padding: 0;
  }
}
</style>
