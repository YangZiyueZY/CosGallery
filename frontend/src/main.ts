import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import router from './router'
import './styles/style.css'
import './styles/app.css'
import './styles/tokens.css'
import './styles/gallery-theme.css'

createApp(App).use(createPinia()).use(router).mount('#app')
