<template>
  <Transition name="fade">
    <div v-if="show" class="dialog-overlay" @click.self="cancel" @keydown.escape="cancel">
      <div
        ref="dialogEl"
        class="dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="med-quick-add-title"
      >
        <h3 id="med-quick-add-title" class="dialog-title">{{ t('medications.addTitle') }}</h3>
        <!-- Render this dialog outside any other <form>: nested forms submit the outer one -->
        <form @submit.prevent="save">
          <MedicationFormFields v-model="form" id-prefix="quick-" />

          <p v-if="error" class="form-error">{{ error }}</p>

          <div class="dialog-actions">
            <button type="button" class="btn-secondary" :disabled="saving" @click="cancel">
              {{ t('common.cancel') }}
            </button>
            <button type="submit" class="btn-primary" :disabled="saving">
              {{ saving ? t('common.saving') : t('common.save') }}
            </button>
          </div>
        </form>
      </div>
    </div>
  </Transition>
</template>

<script setup lang="ts">
// Create a medication without leaving the treatment form. Works offline:
// the store saves it locally and queues it ahead of the treatment that uses it.
import { ref, watch, nextTick } from 'vue'
import { useI18n } from 'vue-i18n'
import { useMedicationsStore } from '../../stores/medications'
import { extractApiError, resolveError } from '../../utils/apiError'
import MedicationFormFields, {
  emptyMedicationForm,
  toMedicationPayload,
  type MedicationForm,
} from './MedicationFormFields.vue'

const props = defineProps({
  show: { type: Boolean, default: false },
})

const emit = defineEmits<{
  saved: [medication: Record<string, any>]
  cancel: []
}>()

const { t } = useI18n()
const medicationsStore = useMedicationsStore()

const dialogEl = ref<HTMLElement | null>(null)
const form = ref<MedicationForm>(emptyMedicationForm())
const saving = ref(false)
const error = ref('')

// Fresh form each time it opens; focus the name field
watch(
  () => props.show,
  async (visible) => {
    if (!visible) return
    form.value = emptyMedicationForm()
    error.value = ''
    await nextTick()
    dialogEl.value?.querySelector<HTMLInputElement>('#quick-med-name')?.focus()
  }
)

function cancel() {
  if (!saving.value) emit('cancel')
}

async function save() {
  saving.value = true
  error.value = ''
  try {
    const medication = await medicationsStore.create(toMedicationPayload(form.value))
    emit('saved', medication)
  } catch (err) {
    error.value = resolveError(extractApiError(err), t)
  } finally {
    saving.value = false
  }
}
</script>

<style scoped>
.dialog-overlay {
  position: fixed;
  inset: 0;
  background: var(--overlay);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 500;
  padding: 16px;
}

.dialog {
  background: var(--surface);
  border-radius: var(--radius-lg);
  padding: 20px;
  width: 100%;
  max-width: 480px;
  max-height: calc(100dvh - 32px);
  overflow-y: auto;
  box-shadow: var(--shadow-lg);
}

.dialog-title {
  margin: 0 0 16px;
  font-size: 1rem;
  font-weight: 600;
}

.dialog-actions {
  display: flex;
  gap: 12px;
  justify-content: flex-end;
  margin-top: 16px;
}

.dialog-actions .btn-primary,
.dialog-actions .btn-secondary {
  width: auto;
  padding: 10px 20px;
}

.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.2s;
}
.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>
