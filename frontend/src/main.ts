import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import router from './router'
import './styles/style.css'
import './styles/app.css'
import './styles/tokens.css'
import './styles/gallery-theme.css'

createApp(App).use(createPinia()).use(router).mount('#app')

// 图片缓存 Service Worker 已在 index.html 的 <head> 中尽早注册（见该文件内联脚本）。
