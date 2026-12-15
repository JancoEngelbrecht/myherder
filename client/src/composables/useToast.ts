import { ref } from 'vue'

const toasts = ref([])
let nextId = 0

export function useToast() {
  // action = { label, onClick }: shows a button in the toast (e.g. Undo)
  function show(message, type = 'error', duration = 4000, action = null) {
    const id = ++nextId
    toasts.value.push({ id, message, type, action })
    if (duration > 0) setTimeout(() => dismiss(id), duration)
    return id
  }

  function dismiss(id) {
    toasts.value = toasts.value.filter((t) => t.id !== id)
  }

  return { toasts, show, showToast: show, dismiss }
}
