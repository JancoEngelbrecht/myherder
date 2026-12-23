<template>
  <section class="taken-out" data-taken-out>
    <button
      type="button"
      class="taken-out-bar"
      :aria-expanded="open"
      data-taken-out-bar
      @click="open = !open"
    >
      <span>
        {{
          rows.length
            ? t('milkTakenOut.bar', { litres: total, count: rows.length })
            : t('milkTakenOut.barNone')
        }}
      </span>
      <AppIcon :name="open ? 'chevron-up' : 'chevron-down'" :size="16" />
    </button>

    <div v-if="open" class="taken-out-body">
      <p v-if="tooMuch" class="taken-out-warning" role="status" data-taken-out-warning>
        {{ t('milkTakenOut.moreThanUsable') }}
      </p>

      <ul v-if="rows.length" class="taken-out-list">
        <li v-for="row in rows" :key="row.id" class="taken-out-row" data-taken-out-row>
          <div class="taken-out-main">
            <span class="taken-out-litres mono">{{ Number(row.litres) }} L</span>
            <span>{{ t(`milkTakenOut.reasons.${row.reason}`) }}</span>
            <span v-if="row.note" class="taken-out-note">· {{ row.note }}</span>
          </div>
          <div class="taken-out-meta">
            <span v-if="row.recorded_by_name">
              {{ t('milkTakenOut.by', { name: row.recorded_by_name }) }}
            </span>
            <span v-if="canChange(row)" class="taken-out-actions">
              <button
                type="button"
                class="icon-btn"
                :aria-label="t('common.edit')"
                data-taken-out-edit
                @click="startEdit(row)"
              >
                <AppIcon name="edit" :size="16" />
              </button>
              <button
                type="button"
                class="icon-btn"
                :aria-label="t('common.delete')"
                data-taken-out-delete
                @click="askDelete(row)"
              >
                <AppIcon name="trash" :size="16" />
              </button>
            </span>
          </div>
        </li>
      </ul>
      <p v-else class="taken-out-empty">{{ t('milkTakenOut.empty') }}</p>

      <!-- The form keeps the session it was opened for: never saved to another one -->
      <form v-if="form" class="taken-out-form" data-taken-out-form @submit.prevent="save">
        <p v-if="formElsewhere" class="taken-out-for">
          {{
            t('milkTakenOut.forSession', {
              date: formatDate(form.date),
              session: t(`milkRecording.${form.session}`),
            })
          }}
        </p>
        <div class="form-group">
          <label class="form-label" for="taken-out-litres">{{ t('milkTakenOut.litres') }}</label>
          <input
            id="taken-out-litres"
            v-model="form.litres"
            class="form-input"
            :class="{ error: litresError }"
            type="text"
            inputmode="decimal"
            autocomplete="off"
            data-taken-out-litres
          />
          <p v-if="litresError" class="form-error">{{ t('milkTakenOut.litresInvalid') }}</p>
        </div>
        <div class="form-group">
          <span class="form-label">{{ t('milkTakenOut.reason') }}</span>
          <div class="taken-out-reasons" role="group" :aria-label="t('milkTakenOut.reason')">
            <button
              v-for="reason in TAKEN_OUT_REASONS"
              :key="reason"
              type="button"
              class="chip"
              :class="{ active: form.reason === reason }"
              :aria-pressed="form.reason === reason"
              :data-reason="reason"
              @click="form.reason = reason"
            >
              {{ t(`milkTakenOut.reasons.${reason}`) }}
            </button>
          </div>
        </div>
        <div class="form-group">
          <label class="form-label" for="taken-out-note">
            {{ form.reason === 'other' ? t('milkTakenOut.note') : t('milkTakenOut.noteOptional') }}
          </label>
          <input
            id="taken-out-note"
            v-model="form.note"
            class="form-input"
            :class="{ error: noteError }"
            type="text"
            maxlength="255"
            data-taken-out-note
          />
          <p v-if="noteError" class="form-error">{{ t('milkTakenOut.noteRequired') }}</p>
        </div>
        <p v-if="saveError" class="form-error" role="alert">{{ saveError }}</p>
        <div class="taken-out-buttons">
          <button
            type="submit"
            class="btn-primary"
            :disabled="saving || readonly"
            data-taken-out-save
          >
            {{ t('common.save') }}
          </button>
          <button type="button" class="btn-secondary" :disabled="saving" @click="closeForm">
            {{ t('common.cancel') }}
          </button>
        </div>
      </form>
      <button
        v-else-if="!readonly"
        type="button"
        class="btn-secondary taken-out-add"
        data-taken-out-add
        @click="startAdd"
      >
        <AppIcon name="plus" :size="16" />
        {{ t('milkTakenOut.add') }}
      </button>

      <p class="taken-out-hint">{{ t('milkTakenOut.hint') }}</p>
    </div>

    <ConfirmDialog
      :show="!!deleting"
      :message="
        deleting
          ? t('milkTakenOut.deleteConfirm', {
              litres: Number(deleting.litres),
              reason: t(`milkTakenOut.reasons.${deleting.reason}`),
            })
          : ''
      "
      :confirm-label="t('common.delete')"
      :cancel-label="t('common.cancel')"
      :loading="saving"
      @confirm="confirmDelete"
      @cancel="deleting = null"
    />
  </section>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import AppIcon from '../atoms/AppIcon.vue'
import ConfirmDialog from '../molecules/ConfirmDialog.vue'
import {
  TAKEN_OUT_REASONS,
  useMilkTakenOutStore,
  type TakenOutReason,
} from '../../stores/milkTakenOut'
import { useAuthStore } from '../../stores/auth'
import { formatDate } from '../../utils/format'
import { extractApiError, resolveError } from '../../utils/apiError'

const props = defineProps({
  date: { type: String, required: true },
  session: { type: String, required: true },
  /** Same rule as the cow cards: no entries while the session can't be trusted. */
  readonly: { type: Boolean, default: false },
  /** The session's usable milk before milk taken out: more taken out than this warns. */
  usable: { type: Number, default: 0 },
})

const { t } = useI18n()
const store = useMilkTakenOutStore()
const auth = useAuthStore()

const open = ref(false)
const saving = ref(false)
const saveError = ref('')
const deleting = ref<any>(null)
const submitted = ref(false)

interface FormState {
  id: string | null
  date: string
  session: string
  litres: string
  reason: TakenOutReason
  note: string
}
const form = ref<FormState | null>(null)

const rows = computed(() => store.rows)
const round2 = (n: number) => Math.round(n * 100) / 100
const total = computed(() => round2(rows.value.reduce((s, r) => s + (Number(r.litres) || 0), 0)))
const tooMuch = computed(() => rows.value.length > 0 && total.value > round2(props.usable))
const formElsewhere = computed(
  () => !!form.value && (form.value.date !== props.date || form.value.session !== props.session)
)

const parsedLitres = computed(() => Number(String(form.value?.litres ?? '').replace(',', '.')))
const litresError = computed(
  () =>
    submitted.value &&
    !(Number.isFinite(parsedLitres.value) && parsedLitres.value > 0 && parsedLitres.value < 10000)
)
const noteError = computed(
  () => submitted.value && form.value?.reason === 'other' && !form.value.note.trim()
)

function canChange(row: any) {
  if (props.readonly) return false
  return auth.isAdmin || (!!row.recorded_by && row.recorded_by === auth.user?.id)
}

function startAdd() {
  submitted.value = false
  saveError.value = ''
  form.value = {
    id: null,
    date: props.date,
    session: props.session,
    litres: '',
    reason: 'calves',
    note: '',
  }
}

function startEdit(row: any) {
  submitted.value = false
  saveError.value = ''
  form.value = {
    id: row.id,
    date: row.recording_date,
    session: row.session,
    litres: String(Number(row.litres)),
    reason: row.reason,
    note: row.note ?? '',
  }
}

function closeForm() {
  form.value = null
  submitted.value = false
  saveError.value = ''
}

async function save() {
  submitted.value = true
  if (!form.value || litresError.value || noteError.value) return
  const f = form.value
  const fields = { litres: round2(parsedLitres.value), reason: f.reason, note: f.note }
  saving.value = true
  saveError.value = ''
  try {
    if (f.id) await store.update(f.id, fields)
    else await store.add(f.date, f.session, fields)
    closeForm()
  } catch (err) {
    saveError.value = resolveError(extractApiError(err), t)
  } finally {
    saving.value = false
  }
}

function askDelete(row: any) {
  deleting.value = row
}

async function confirmDelete() {
  const row = deleting.value
  if (!row) return
  saving.value = true
  try {
    await store.remove(row.id)
    if (form.value?.id === row.id) closeForm()
    deleting.value = null
  } catch (err) {
    saveError.value = resolveError(extractApiError(err), t)
    deleting.value = null
  } finally {
    saving.value = false
  }
}

defineExpose({ hasUnsaved: () => !!form.value })
</script>

<style scoped>
.taken-out {
  margin: 0 0 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
}

.taken-out-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  width: 100%;
  min-height: 44px;
  padding: 10px 14px;
  background: none;
  border: none;
  color: var(--text);
  font-size: 0.95rem;
  font-weight: 600;
  text-align: left;
  cursor: pointer;
}

.taken-out-body {
  padding: 0 14px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.taken-out-warning {
  margin: 0;
  padding: 8px 10px;
  border-left: 4px solid var(--warning);
  background: var(--warning-light, var(--surface));
  font-size: 0.875rem;
}

.taken-out-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.taken-out-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  padding: 6px 0;
  border-bottom: 1px solid var(--border);
}

.taken-out-main {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: baseline;
}

.taken-out-litres {
  font-weight: 700;
}

.taken-out-note,
.taken-out-meta,
.taken-out-empty,
.taken-out-hint,
.taken-out-for {
  color: var(--text-secondary);
  font-size: 0.85rem;
}

.taken-out-empty,
.taken-out-hint,
.taken-out-for {
  margin: 0;
}

.taken-out-meta {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.taken-out-actions {
  display: flex;
}

.icon-btn {
  min-width: 44px;
  min-height: 44px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: none;
  border: none;
  color: var(--text-secondary);
  cursor: pointer;
}

.taken-out-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.taken-out-reasons {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.taken-out-reasons .chip {
  min-height: 44px;
}

.taken-out-buttons {
  display: flex;
  gap: 8px;
}

.taken-out-add {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
}
</style>
