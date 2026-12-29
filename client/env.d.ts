/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/vue" />

/** Phase 35: build version, set by vite.config.js (`define`). */
declare const __APP_VERSION__: string

declare module '*.vue' {
  import type { DefineComponent } from 'vue'
  const component: DefineComponent<{}, {}, any>
  export default component
}
