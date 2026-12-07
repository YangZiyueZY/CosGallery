/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** 后端 API 基地址；留空表示与站点同源（走 dev/preview 代理） */
  readonly VITE_API_BASE?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
