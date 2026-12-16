// A breeding alert was tapped while the app was open: the service worker focuses
// the window and sends { type: 'NAVIGATE', url }. Going there is safe unless the
// worker is typing in a form (route meta.form): then nothing moves; a toast offers
// the alerts and the worker opens them when the form is done.
import { onMounted, onUnmounted } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useToast } from './useToast'

const TOAST_MS = 15_000

/** Only a path inside the app: the message must not send the app elsewhere. */
export function isAppPath(url: unknown): url is string {
  return typeof url === 'string' && url.startsWith('/') && !url.startsWith('//')
}

export function usePushNavigation() {
  const router = useRouter()
  const { t } = useI18n()
  const toast = useToast()

  function onMessage(event: MessageEvent) {
    if (event.data?.type !== 'NAVIGATE' || !isAppPath(event.data.url)) return
    const url: string = event.data.url
    if (router.currentRoute.value.meta.form) {
      toast.show(t('profile.push.alertWaiting'), 'success', TOAST_MS, {
        label: t('profile.push.alertOpen'),
        onClick: () => router.push(url),
      })
      return
    }
    router.push(url)
  }

  onMounted(() => navigator.serviceWorker?.addEventListener('message', onMessage))
  onUnmounted(() => navigator.serviceWorker?.removeEventListener('message', onMessage))
}
