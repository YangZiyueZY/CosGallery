import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import router from './router'
// 样式引入顺序固定：tokens.css 必须是第一份（设计令牌唯一真源），
// 其余三份只做 var() 引用；style.css → app.css → gallery-theme.css
// 保持既有层叠顺序，后引入者可覆盖同选择器的声明。
import './styles/tokens.css'
import './styles/style.css'
import './styles/app.css'
import './styles/gallery-theme.css'

createApp(App).use(createPinia()).use(router).mount('#app')

// 图片缓存 Service Worker 已在 index.html 的 <head> 中尽早注册（见该文件内联脚本）。

// 首屏空闲后预取「详情浮层」chunk（与 App.vue 的 defineAsyncComponent 同一模块，Vite 只切一份）：
// 首屏 JS 预算只含壳层 + 画廊；浮层的下载与求值挪到空闲时段，首次点开详情时命中模块缓存，
// 不会额外等待。requestIdleCallback 不可用时退化为一次短延时。
function prefetchLightbox(): void {
  void import('./components/LightboxPane.vue')
}
if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
  window.requestIdleCallback(prefetchLightbox, { timeout: 1500 })
} else {
  window.setTimeout(prefetchLightbox, 600)
}
