/**
 * 详情浮层（detail/*）共用的轻量视图模型。
 *
 * 约定：detail/* 子组件一律「显式 props 收窄依赖」，不直接 useViewerStore()，
 * 所以跨组件传递的数据只用这里定义的纯数据结构（无 store 引用、无响应式对象）。
 */

/** 同帖胶片条的一帧 */
export interface FilmFrame {
  /** 帧唯一键（url + 全局下标，切帖换图都稳定） */
  key: string
  /** 该帧在 viewer.items 里的全局下标（点它就是 step 到这个位置） */
  index: number
  /** 160w 缩略图地址（已按 imageMode 解析） */
  src: string
  /** 是否当前帧 */
  active: boolean
}

/** 「同作者更多作品」的一张预览 */
export interface MoreWorkItem {
  key: string
  /** 该作品首帧在 viewer.items 里的全局下标 */
  index: number
  title: string
  /** 160w 缩略图地址 */
  thumb: string
  author: string
}

/* 授权三态类型统一由 lib/governance 提供（LicenseState），这里不重复定义。 */
