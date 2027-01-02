import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

/** 后端地址：开发/预览时 /api 反向代理到这里，可用环境变量覆盖 */
const API_TARGET = process.env.API_TARGET || 'http://127.0.0.1:8973'

const proxy = {
  '/api': {
    target: API_TARGET,
    changeOrigin: true
  }
}

export default defineConfig({
  // 全仓组件均为 <script setup>（Composition API），无 Options API 用法：
  // 关掉 Options API 支持可让 @vue/runtime-core 在构建期裁掉 applyOptions / data / methods 等分支。
  plugins: [vue({ features: { optionsAPI: false } })],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) }
  },
  server: { port: 5173, proxy },
  preview: { port: 4173, proxy },
  build: {
    outDir: 'dist',
    assetsDir: 'assets',
    target: 'es2022',
    cssCodeSplit: false,
    reportCompressedSize: true
  }
})
