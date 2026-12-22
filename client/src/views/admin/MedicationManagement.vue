<template>
  <div class="page">
    <AppHeader :title="$t('medications.title')" show-back back-to="/settings" />

    <div class="page-content med-content">
      <!-- Add / Edit Form -->
      <div v-if="showForm" class="card form-card">
        <h3 class="form-title">
          {{ editing ? $t('medications.editTitle') : $t('medications.addTitle') }}
        </h3>
        <form @submit.prevent="save">
          <MedicationFormFields v-model="form" :show-follow-hint="!!editing" />

          <p v-if="formError" class="form-error">{{ formError }}</p>

          <div class="form-actions">
            <button type="button" class="btn-secondary" @click="cancelForm">
              {{ $t('common.cancel') }}
            </button>
            <button type="submit" class="btn-primary" :disabled="saving">
              {{ saving ? $t('common.saving') : $t('common.save') }}
            </button>
          </div>
        </form>
      </div>

      <!-- Phase 27: what a withdrawal change did to animals on this medicine -->
      <section
        v-if="recalc && !showForm"
        class="card recalc-card"
        role="status"
        aria-labelledby="recalc-title"
      >
        <h3 id="recalc-title" class="recalc-title">
          {{ $t('medications.recalcTitle', { n: recalc.animals.length }) }}
        </h3>
        <ul class="recalc-list">
          <li v-for="item in recalc.animals" :key="item.treatment_id">
            <span class="mono recalc-tag">{{ item.tag_number }}</span>
            <span>
              {{
                item.new_end_milk
                  ? $t('medications.recalcEnd', { date: formatDateTime(item.new_end_milk) })
                  : $t('medications.recalcEndNone')
              }}
            </span>
          </li>
        </ul>
        <template v-if="recalc.discarded_milk.length">
          <h4 class="recalc-subtitle">
            {{ $t('medications.recalcMilk', { n: recalc.discarded_milk.length }) }}
          </h4>
          <ul class="recalc-list">
            <li v-for="row in recalc.discarded_milk" :key="row.id">
              <span class="mono recalc-tag">{{ row.tag_number }}</span>
              <span>
                {{ formatDate(row.recording_date) }} · {{ $t(`milkHistory.${row.session}`) }} ·
                <span class="mono">{{ row.litres }} L</span>
              </span>
            </li>
          </ul>
        </template>
        <button type="button" class="btn-secondary btn-sm" @click="recalc = null">
          {{ $t('medications.recalcClose') }}
        </button>
      </section>

      <!-- Search (hidden while form is open) -->
      <div v-if="!showForm" class="search-bar">
        <SearchInput
          v-model="searchQuery"
          :placeholder="$t('common.search.placeholder')"
          @update:model-value="onSearch"
        />
      </div>

      <!-- Loading -->
      <div v-if="loading" class="spinner-wrap"><div class="spinner" /></div>

      <!-- Empty -->
      <div v-else-if="!showForm && allMedications.length === 0" class="empty-state">
        <p>{{ $t('medications.empty') }}</p>
      </div>

      <!-- List -->
      <div v-else-if="!showForm" class="med-list">
        <div
          v-for="med in allMedications"
          :key="med.id"
          class="card med-card"
          :class="{ inactive: !med.is_active }"
        >
          <div class="med-header">
            <div>
              <span class="med-name">{{ med.name }}</span>
              <span v-if="med.active_ingredient" class="med-ingredient">{{
                med.active_ingredient
              }}</span>
            </div>
            <span class="badge" :class="med.is_active ? 'badge-active' : 'badge-inactive'">
              {{ med.is_active ? $t('common.active') : $t('common.inactive') }}
            </span>
          </div>

          <div class="withdrawal-info">
            <span
              v-if="med.withdrawal_milk_hours > 0 || med.withdrawal_milk_days > 0"
              class="withdrawal-pill milk"
            >
              <AppIcon name="droplets" :size="13" />
              <template v-if="med.withdrawal_milk_days > 0"
                >{{ med.withdrawal_milk_days }}d </template
              ><template v-if="med.withdrawal_milk_hours > 0"
                >{{ med.withdrawal_milk_hours }}h </template
              >{{ $t('medications.milkWithdrawal') }}
            </span>
            <span
              v-if="med.withdrawal_meat_hours > 0 || med.withdrawal_meat_days > 0"
              class="withdrawal-pill meat"
            >
              <AppIcon name="utensils" :size="13" />
              <template v-if="med.withdrawal_meat_days > 0"
                >{{ med.withdrawal_meat_days }}d </template
              ><template v-if="med.withdrawal_meat_hours > 0"
                >{{ med.withdrawal_meat_hours }}h </template
              >{{ $t('medications.meatWithdrawal') }}
            </span>
            <span
              v-if="
                med.withdrawal_milk_hours === 0 &&
                med.withdrawal_milk_days === 0 &&
                med.withdrawal_meat_hours === 0 &&
                med.withdrawal_meat_days === 0
              "
              class="withdrawal-pill none"
            >
              {{ $t('medications.noWithdrawal') }}
            </span>
          </div>

          <div v-if="med.default_dosage" class="med-dosage">
            {{ $t('medications.defaultDosage') }}:
            <span class="mono"
              >{{ parseFloat(med.default_dosage) }}{{ med.unit ? ` ${med.unit}` : '' }}</span
            >
          </div>

          <div class="med-actions">
            <button class="btn-secondary btn-sm" @click="openEdit(med)">
              {{ $t('common.edit') }}
            </button>
            <button v-if="med.is_active" class="btn-danger btn-sm" @click="confirmDeactivate(med)">
              {{ $t('medications.deactivate') }}
            </button>
            <button class="btn-danger btn-sm" @click="confirmDelete(med)">
              {{ $t('common.delete') }}
            </button>
          </div>
        </div>
      </div>

      <!-- Pagination -->
      <PaginationBar
        v-if="!showForm"
        :total="store.total"
        :page="page"
        :limit="limit"
        @update:page="onPageChange"
        @update:limit="onLimitChange"
      />
    </div>

    <!-- FAB -->
    <button v-if="!showForm" class="fab" :title="$t('medications.addMedication')" @click="openAdd">
      +
    </button>

    <!-- Delete ConfirmDialog -->
    <ConfirmDialog
      :show="!!deleteTarget"
      :message="deleteTarget ? $t('medications.deleteConfirm', { name: deleteTarget.name }) : ''"
      :confirm-label="$t('common.delete')"
      :cancel-label="$t('common.cancel')"
      :loading="deleting"
      @confirm="doDelete"
      @cancel="deleteTarget = null"
    />

    <!-- Deactivate ConfirmDialog -->
    <ConfirmDialog
      :show="!!deactivateTarget"
      :message="
        deactivateTarget ? $t('medications.deactivateConfirm', { name: deactivateTarget.name }) : ''
      "
      :confirm-label="$t('medications.deactivate')"
      :cancel-label="$t('common.cancel')"
      :loading="deactivating"
      @confirm="doDeactivate"
      @cancel="deactivateTarget = null"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import { useMedicationsStore } from '../../stores/medications'
import AppHeader from '../../components/organisms/AppHeader.vue'
import AppIcon from '../../components/atoms/AppIcon.vue'
import ConfirmDialog from '../../components/molecules/ConfirmDialog.vue'
import MedicationFormFields, {
  emptyMedicationForm,
  toMedicationPayload,
  type MedicationForm,
} from '../../components/molecules/MedicationFormFields.vue'
import SearchInput from '../../components/atoms/SearchInput.vue'
import PaginationBar from '../../components/atoms/PaginationBar.vue'
import { useI18n } from 'vue-i18n'
import { extractApiError, resolveError } from '../../utils/apiError'
import { useToast } from '../../composables/useToast'
import { formatDate, formatDateTime } from '../../utils/format'

const { t } = useI18n()
const { showToast } = useToast()

const store = useMedicationsStore()

const loading = computed(() => store.loading)
const allMedications = computed(() => store.medications)

const searchQuery = ref('')
const page = ref(1)
const limit = ref(20)

function loadMedications() {
  store.fetchAll(true, {
    search: searchQuery.value || undefined,
    page: page.value,
    limit: limit.value,
  })
}

function onSearch() {
  page.value = 1
  loadMedications()
}

function onPageChange(p) {
  page.value = p
  loadMedications()
}

function onLimitChange(l) {
  limit.value = l
  page.value = 1
  loadMedications()
}

const showForm = ref(false)
const editing = ref(null)
const saving = ref(false)
const formError = ref('')
const deactivateTarget = ref(null)
const deactivating = ref(false)
const deleteTarget = ref(null)
const deleting = ref(false)

const form = ref<MedicationForm>(emptyMedicationForm())
/** The server's answer to a withdrawal change: animals moved, milk discarded. */
const recalc = ref<any>(null)

const WITHDRAWAL_FIELDS = [
  'withdrawal_milk_hours',
  'withdrawal_milk_days',
  'withdrawal_meat_hours',
  'withdrawal_meat_days',
] as const

onMounted(loadMedications)

function openAdd() {
  editing.value = null
  form.value = emptyMedicationForm()
  formError.value = ''
  showForm.value = true
}

function openEdit(med) {
  editing.value = med
  form.value = {
    name: med.name,
    active_ingredient: med.active_ingredient || '',
    withdrawal_milk_hours: med.withdrawal_milk_hours,
    withdrawal_milk_days: med.withdrawal_milk_days ?? 0,
    withdrawal_meat_hours: med.withdrawal_meat_hours ?? 0,
    withdrawal_meat_days: med.withdrawal_meat_days,
    default_dosage: med.default_dosage != null ? Number(med.default_dosage) : null,
    unit: med.unit || '',
    notes: med.notes || '',
    is_active: med.is_active,
  }
  formError.value = ''
  showForm.value = true
}

function cancelForm() {
  showForm.value = false
  editing.value = null
}

async function save() {
  saving.value = true
  formError.value = ''
  try {
    const payload = toMedicationPayload(form.value)
    if (editing.value) {
      const before = editing.value
      const withdrawalChanged = WITHDRAWAL_FIELDS.some(
        (field) => Number(payload[field] ?? 0) !== Number(before[field] ?? 0)
      )
      const { queued, extras } = await store.updateWithInfo(before.id, payload)
      const result = extras.withdrawal_recalc as any
      recalc.value = result?.treatments > 0 ? result : null
      if (queued && withdrawalChanged) showToast(t('medications.recalcQueued'), 'success')
    } else {
      await store.create(payload)
    }
    showForm.value = false
    editing.value = null
  } catch (err) {
    formError.value = resolveError(extractApiError(err), t)
  } finally {
    saving.value = false
  }
}

function confirmDeactivate(med) {
  deactivateTarget.value = med
}

async function doDeactivate() {
  deactivating.value = true
  try {
    await store.deactivate(deactivateTarget.value.id)
    deactivateTarget.value = null
  } catch (err) {
    showToast(resolveError(extractApiError(err), t), 'error')
  } finally {
    deactivating.value = false
  }
}

function confirmDelete(med) {
  deleteTarget.value = med
}

async function doDelete() {
  deleting.value = true
  try {
    await store.remove(deleteTarget.value.id)
    deleteTarget.value = null
  } catch (err) {
    showToast(resolveError(extractApiError(err), t), 'error')
  } finally {
    deleting.value = false
  }
}
</script>

<style scoped>
.recalc-card {
  margin: 0 auto 16px;
  max-width: 600px;
  padding: 16px;
  border-left: 4px solid var(--warning);
}

.recalc-title {
  margin: 0 0 8px;
  font-size: 1rem;
  font-weight: 600;
}

.recalc-subtitle {
  margin: 12px 0 6px;
  font-size: 0.875rem;
  font-weight: 600;
}

.recalc-list {
  list-style: none;
  margin: 0 0 12px;
  padding: 0;
  display: grid;
  gap: 4px;
  font-size: 0.875rem;
}

.recalc-list li {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.recalc-tag {
  font-weight: 600;
}

.med-content {
  padding-bottom: 100px;
}

.form-card {
  margin: 0 auto 20px;
  padding: 20px;
  max-width: 600px;
}

.form-title {
  margin: 0 0 16px;
  font-size: 1rem;
  font-weight: 600;
}

.form-actions {
  display: flex;
  gap: 12px;
  justify-content: flex-end;
  margin-top: 16px;
}

.form-actions .btn-primary,
.form-actions .btn-secondary {
  width: auto;
  padding: 10px 20px;
}

.search-bar {
  margin-bottom: 16px;
}

.spinner-wrap {
  display: flex;
  justify-content: center;
  padding: 40px;
}

.med-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 14px;
}

.med-card {
  padding: 16px;
  display: flex;
  flex-direction: column;
}

.med-card.inactive {
  opacity: 0.6;
}

.med-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  margin-bottom: 10px;
}

.med-name {
  font-weight: 600;
  font-size: 1rem;
  display: block;
}

.med-ingredient {
  font-size: 0.8rem;
  color: var(--text-muted);
  display: block;
  margin-top: 2px;
}

.withdrawal-info {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 10px;
}

.withdrawal-pill {
  font-size: 0.8rem;
  font-family: var(--font-mono);
  padding: 4px 10px;
  border-radius: var(--radius-full);
  font-weight: 500;
}

.withdrawal-pill.milk {
  background: var(--warning-light);
  color: var(--warning);
}

.withdrawal-pill.meat {
  background: var(--danger-light);
  color: var(--danger);
}

.withdrawal-pill.none {
  background: var(--success-light);
  color: var(--primary);
}

.med-dosage {
  font-size: 0.85rem;
  color: var(--text-muted);
  margin-bottom: 12px;
  flex: 1;
}

.med-actions {
  display: flex;
  gap: 8px;
}

.badge-active {
  background: var(--success-light);
  color: var(--primary-dark);
}

.badge-inactive {
  background: var(--border);
  color: var(--text-secondary);
}
</style>
