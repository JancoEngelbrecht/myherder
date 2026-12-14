import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import router from './router/index'
import i18n from './i18n/index'
import './style.css'

const app = createApp(App)

app.config.errorHandler = (err, _instance, info) => {
  console.error('[vue-error]', info, err)
}

window.addEventListener('error', (event) => {
  console.error('[window-error]', event.message, event.error)
})

window.addEventListener('unhandledrejection', (event) => {
  console.error('[unhandledrejection]', event.reason)
})

app.use(createPinia())
app.use(router)
app.use(i18n)

app.mount('#app')

// Service worker registration, update checks and the reload after an update
// live in src/composables/useAppUpdate.ts (vite-plugin-pwa, prompt mode).
// No controllerchange reload here: the plugin already reloads once after the
// farmer's update is applied, and a second listener would reload again.
