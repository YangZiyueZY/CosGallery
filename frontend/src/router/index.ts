import { createRouter, createWebHashHistory } from 'vue-router'
import GalleryView from '@/views/GalleryView.vue'

const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: '/', redirect: '/gallery' },
    {
      path: '/gallery',
      name: 'gallery',
      component: GalleryView,
      meta: { title: '画廊', label: '画廊' }
    },
    {
      path: '/favorites',
      name: 'favorites',
      component: () => import('@/views/FavoritesView.vue'),
      meta: { title: '收藏', label: '收藏' }
    },
    {
      path: '/settings',
      name: 'settings',
      component: () => import('@/views/SettingsView.vue'),
      meta: { title: '设置', label: '设置' }
    },
    { path: '/:pathMatch(.*)*', redirect: '/gallery' }
  ]
})

router.afterEach((to) => {
  const title = (to.meta.title as string) || '画廊'
  document.title = `COS 档案 · ${title}`
})

export default router
