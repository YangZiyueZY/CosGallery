import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import router from './router'
import './styles/style.css'
import './styles/app.css'
import './styles/tokens.css'
import './styles/gallery-theme.css'

createApp(App).use(createPinia()).use(router).mount('#app')

// 图片缓存 Service Worker：只缓存图片请求（/api/image 与图片 CDN），让列表回看命中本地缓存。
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      /* Service Worker 不可用（如局域网 HTTP）时静默降级，HTTP 缓存仍生效 */
    })
  })
}
