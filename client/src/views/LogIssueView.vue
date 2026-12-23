<template>
  <div class="page">
    <AppHeader
      :title="editMode ? $t('healthIssues.editTitle') : $t('healthIssues.logTitle')"
      show-back
      :back-to="backRoute"
    />

    <div class="content">
      <div v-if="loadingIssue" class="center-spinner"><div class="spinner" /></div>
      <p v-else-if="loadError" class="form-error">{{ loadError }}</p>
      <form v-else @submit.prevent="submit">
        <!-- Cow selector (read-only when editing: the animal can't change) -->
        <div class="form-group">
          <label>{{ animalLabel }} *</label>
          <div v-if="editMode" class="cow-readonly">
            <span class="mono">{{ editAnimalLabel }}</span>
          </div>
          <AnimalSearchDropdown
            v-else
            v-model="form.animal_id"
            :placeholder="$t('healthIssues.cowPlaceholder', { animal: animalLabel })"
            :error="errors.animal_id"
          />
        </div>

        <!-- Issue type — big button grid (multi-select) -->
        <div class="form-group">
          <label>
            {{ $t('healthIssues.issueType') }} *
            <span class="label-hint">{{ $t('healthIssues.issueTypeHint') }}</span>
          </label>
          <div class="issue-grid">
            <button
              v-for="type in issueTypes"
              :key="type.code"
              type="button"
              class="issue-btn"
              :class="{ selected: form.issue_types.includes(type.code) }"
              @click="toggleIssueType(type.code)"
            >
              <span class="issue-emoji">{{ type.emoji }}</span>
              <span class="issue-label">{{ type.name }}</span>
            </button>
          </div>
          <span v-if="errors.issue_types" class="field-error">{{ errors.issue_types }}</span>
        </div>

        <!-- Severity — 3 big buttons -->
        <div class="form-group">
          <label>{{ $t('healthIssues.severity') }}</label>
          <div class="severity-row">
            <button
              v-for="sev in severities"
              :key="sev.value"
              type="button"
              class="severity-btn"
              :class="[`sev-${sev.value}`, { selected: form.severity === sev.value }]"
              @click="form.severity = sev.value"
            >
              {{ $t(`healthIssues.${sev.value}`) }}
            </button>
          </div>
        </div>

        <!-- Teat selector — conditional -->
        <div v-if="showTeatSelector" class="form-group">
          <TeatSelector v-model="form.affected_teats" />
        </div>

        <!-- Observed date -->
        <div class="form-group">
          <label for="observed-at">{{ $t('healthIssues.observed') }} *</label>
          <DateTimeInput id="observed-at" v-model="form.observed_at" required />
        </div>

        <!-- Description / notes -->
        <div class="form-group">
          <label for="description">{{ $t('healthIssues.description') }}</label>
          <textarea
            id="description"
            v-model="form.description"
            class="form-input"
            rows="3"
            :placeholder="$t('healthIssues.descriptionPlaceholder')"
          />
        </div>

        <p v-if="submitError" class="form-error">{{ submitError }}</p>

        <button type="submit" class="btn-primary btn-full" :disabled="submitting">
          {{
            submitting
              ? $t('common.saving')
              : editMode
                ? $t('common.save')
                : $t('healthIssues.logIssue')
          }}
        </button>
      </form>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useHealthIssuesStore } from '../stores/healthIssues'
import { useIssueTypesStore } from '../stores/issueTypes'
import AppHeader from '../components/organisms/AppHeader.vue'
import DateTimeInput from '../components/molecules/DateTimeInput.vue'
import AnimalSearchDropdown from '../components/molecules/AnimalSearchDropdown.vue'
import TeatSelector from '../components/molecules/TeatSelector.vue'
import { extractApiError, resolveError } from '../utils/apiError'
import { toLocalDateTimeInput } from '../utils/format'
import { NotOnPhoneError } from '../utils/phoneRead'
import { useSpeciesTerms } from '../composables/useSpeciesTerms'

const { t } = useI18n()
const { singular: animalLabel } = useSpeciesTerms()
const route = useRoute()
const router = useRouter()
const healthIssuesStore = useHealthIssuesStore()
const issueTypesStore = useIssueTypesStore()

const editId = route.params.id ? String(route.params.id) : ''
const editMode = !!editId
const prefillAnimalId = (route.query.animal_id || route.query.cow_id || '') as string
const backRoute = editMode
  ? `/issues/${editId}`
  : prefillAnimalId
    ? `/animals/${prefillAnimalId}`
    : '/'

const issueTypes = computed(() => issueTypesStore.activeTypes)

const severities = [{ value: 'low' }, { value: 'medium' }, { value: 'high' }]

function localNow() {
  const d = new Date()
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset())
  return d.toISOString().slice(0, 16)
}

const form = ref({
  animal_id: prefillAnimalId,
  issue_types: [],
  severity: 'medium',
  affected_teats: [],
  observed_at: localNow(),
  description: '',
})

const errors = ref<Record<string, string>>({})
const loadingIssue = ref(editMode)
const loadError = ref('')
const editAnimalLabel = ref('')
// The issue as loaded: an edit sends only the fields that differ from it
let loaded: Record<string, any> | null = null
const submitting = ref(false)
const submitError = ref('')

watch(
  form,
  () => {
    submitError.value = ''
  },
  { deep: true }
)

const showTeatSelector = computed(() =>
  form.value.issue_types.some((code) => issueTypesStore.getByCode(code)?.requires_teat_selection)
)

// Editing: the saved teats stay until the farmer changes the issue types themselves
let typesTouched = false

function toggleIssueType(value) {
  typesTouched = true
  const idx = form.value.issue_types.indexOf(value)
  if (idx === -1) {
    form.value.issue_types.push(value)
  } else {
    form.value.issue_types.splice(idx, 1)
  }
}

// Clear teats when no selected type requires teat selection
watch(
  () => form.value.issue_types,
  (types) => {
    const needsTeats = types.some(
      (code) => issueTypesStore.getByCode(code)?.requires_teat_selection
    )
    // Types not known yet (first start without signal): keep the teats as they are
    if (!issueTypesStore.hasData) return
    if (editMode && !typesTouched) return
    if (!needsTeats) form.value.affected_teats = []
  },
  { deep: true }
)

onMounted(async () => {
  if (!issueTypesStore.hasData) issueTypesStore.fetchAll()
  if (editMode) await loadIssue()
})

function teatsOf(value: unknown): string[] {
  if (Array.isArray(value)) return value
  if (typeof value !== 'string' || !value) return []
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

async function loadIssue() {
  try {
    const data = await healthIssuesStore.fetchOne(editId)
    if (!data) throw new Error('no issue')
    loaded = {
      issue_types: [...(data.issue_types || [])],
      severity: data.severity || 'medium',
      affected_teats: teatsOf(data.affected_teats),
      observed_at: data.observed_at ? toLocalDateTimeInput(data.observed_at) : localNow(),
      description: data.description || '',
    }
    form.value = { animal_id: data.animal_id, ...JSON.parse(JSON.stringify(loaded)) }
    editAnimalLabel.value = data.tag_number
      ? `${data.tag_number}${data.animal_name ? ` · ${data.animal_name}` : ''}`
      : data.animal_id
  } catch (err) {
    loadError.value =
      err instanceof NotOnPhoneError ? t('common.notOnPhoneYet') : t('common.errorLoading')
  } finally {
    loadingIssue.value = false
  }
}

/** The fields of the form that differ from the issue as loaded. */
function changedFields(payload: Record<string, any>) {
  const before = loaded!
  const out: Record<string, any> = {}
  if (JSON.stringify(payload.issue_types) !== JSON.stringify(before.issue_types)) {
    out.issue_types = payload.issue_types
  }
  if (payload.severity !== before.severity) out.severity = payload.severity
  const teatsBefore = before.affected_teats.length ? before.affected_teats : null
  if (JSON.stringify(payload.affected_teats) !== JSON.stringify(teatsBefore)) {
    out.affected_teats = payload.affected_teats
  }
  if ((payload.description || null) !== (before.description || null)) {
    out.description = payload.description
  }
  if (form.value.observed_at !== before.observed_at) out.observed_at = payload.observed_at
  return out
}

function saveError(err: any) {
  if (err?.response?.data?.code === 'ANIMAL_LOCKED') return t('errors.animalLocked')
  return resolveError(extractApiError(err), t)
}

async function submit() {
  errors.value = {}
  submitError.value = ''

  const cowId = form.value.animal_id?.toString().trim() || ''
  if (!cowId) errors.value.animal_id = t('common.required')
  if (!form.value.issue_types.length) errors.value.issue_types = t('common.required')
  if (Object.keys(errors.value).length) return

  submitting.value = true
  const payload = {
    animal_id: cowId,
    issue_types: form.value.issue_types,
    severity: form.value.severity,
    affected_teats: form.value.affected_teats.length ? form.value.affected_teats : null,
    description: form.value.description || null,
    observed_at: new Date(form.value.observed_at).toISOString(),
  }
  try {
    if (editMode) {
      const changes = changedFields(payload)
      if (Object.keys(changes).length) await healthIssuesStore.update(editId, changes)
    } else {
      await healthIssuesStore.create(payload)
    }
    router.replace(backRoute)
  } catch (err) {
    submitError.value = saveError(err)
  } finally {
    submitting.value = false
  }
}
</script>

<style scoped>
.content {
  padding: 80px 16px 100px;
  max-width: 540px;
  margin: 0 auto;
}

.center-spinner {
  display: flex;
  justify-content: center;
  padding: 40px 0;
}

.cow-readonly {
  padding: 0.65rem 0.85rem;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  font-size: 0.95rem;
}

.label-hint {
  font-size: 0.75rem;
  font-weight: 400;
  color: var(--text-muted);
  margin-left: 6px;
}

.field-error {
  color: var(--danger);
  font-size: 0.8rem;
  margin-top: 4px;
  display: block;
}

/* Issue type grid */
.issue-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 8px;
  margin-top: 6px;
}

.issue-btn {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 14px 8px;
  border: 2px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
  cursor: pointer;
  transition:
    border-color 0.15s,
    background 0.15s;
  min-height: 80px;
}

.issue-btn:hover {
  border-color: var(--primary);
  background: var(--primary-bg, #f0f7f4);
}

.issue-btn.selected {
  border-color: var(--primary);
  background: var(--primary-bg, #f0f7f4);
  box-shadow: 0 0 0 2px var(--primary);
}

.issue-emoji {
  font-size: 1.75rem;
  line-height: 1;
}

.issue-label {
  font-size: 0.7rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  text-align: center;
  color: var(--text);
}

/* Severity buttons */
.severity-row {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 8px;
  margin-top: 6px;
}

.severity-btn {
  padding: 14px 8px;
  border: 2px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
  font-weight: 700;
  font-size: 0.875rem;
  cursor: pointer;
  transition:
    border-color 0.15s,
    background 0.15s;
}

.severity-btn.sev-low.selected {
  border-color: var(--primary);
  background: var(--primary-bg);
  color: var(--primary-dark);
}

.severity-btn.sev-medium.selected {
  border-color: var(--warning);
  background: var(--warning-light);
  color: var(--warning);
}

.severity-btn.sev-high.selected {
  border-color: var(--danger);
  background: var(--danger-light);
  color: var(--danger);
}

.severity-btn:not(.selected):hover {
  border-color: var(--primary);
}

.btn-full {
  width: 100%;
  padding: 16px;
  font-size: 1rem;
  margin-top: 8px;
}
</style>
