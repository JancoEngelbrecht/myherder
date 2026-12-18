<template>
  <div class="group-picker">
    <div class="chip-row">
      <span class="row-label">{{ t('animalGroup.phaseRow') }}</span>
      <ChipMultiSelect
        v-model="phaseSel"
        :options="phaseOptions"
        :aria-label="t('animalGroup.phaseRow')"
      />
    </div>
    <div class="chip-row">
      <span class="row-label">{{ t('animalGroup.statusRow') }}</span>
      <ChipMultiSelect
        v-model="statusSel"
        :options="statusOptions"
        :aria-label="t('animalGroup.statusRow')"
      />
    </div>

    <input
      v-model="search"
      type="search"
      class="form-input"
      :placeholder="t('animalGroup.search')"
      :aria-label="t('animalGroup.search')"
      enterkeyhint="search"
      @keydown.enter.prevent
    />

    <div class="pick-head">
      <strong class="selected-count" data-test="selected-count">{{
        t('animalGroup.selected', { n: selected.length })
      }}</strong>
      <span class="pick-actions">
        <button type="button" class="link-btn" data-test="select-all" @click="tickVisible(true)">
          {{ t('animalGroup.selectAll') }}
        </button>
        <button type="button" class="link-btn" data-test="select-none" @click="tickVisible(false)">
          {{ t('animalGroup.selectNone') }}
        </button>
      </span>
    </div>

    <div v-if="herdLoading" class="pick-empty">{{ t('common.loading') }}</div>
    <div v-else-if="!visible.length" class="pick-empty">{{ t('animalGroup.empty') }}</div>
    <ul v-else class="pick-list">
      <li v-for="entry in visible" :key="entry.animal.id">
        <label class="pick-row">
          <input
            type="checkbox"
            :checked="selectedSet.has(entry.animal.id)"
            :data-test="`pick-${entry.animal.id}`"
            @change="toggleOne(entry.animal.id)"
          />
          <span class="pick-tag mono">{{ entry.animal.tag_number }}</span>
          <span v-if="entry.animal.name" class="pick-name">{{ entry.animal.name }}</span>
          <span class="pick-phase">{{ t(`lifePhase.${entry.phase}`) }}</span>
        </label>
      </li>
    </ul>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAnimalsStore } from '../../stores/animals'
import { useBreedTypesStore } from '../../stores/breedTypes'
import { useFeatureFlagsStore } from '../../stores/featureFlags'
import { useSpeciesStore } from '../../stores/species'
import { useSpeciesTerms } from '../../composables/useSpeciesTerms'
import {
  STATUS_CHIPS,
  chipCounts,
  classifyAnimals,
  groupIds,
  phaseChipCodes,
  phaseFor,
  reconcileManual,
  resolveSelection,
  type StatusChip,
} from '../../composables/useAnimalGroupFilter'
import ChipMultiSelect from '../molecules/ChipMultiSelect.vue'

// v-model: ids of the animals to treat. Reusable for any "pick a group of animals" form.
const props = defineProps<{ modelValue: string[] }>()
const emit = defineEmits<{ 'update:modelValue': [value: string[]] }>()

const { t } = useI18n()
const animalsStore = useAnimalsStore()
const breedTypesStore = useBreedTypesStore()
const speciesStore = useSpeciesStore()
const flags = useFeatureFlagsStore()
const { lifePhasesConfig } = useSpeciesTerms()

const phaseSel = ref<string[]>([])
const statusSel = ref<string[]>([])
const search = ref('')
// Hand changes on top of the chips: unticked group members, ticked outsiders
const excluded = ref<Set<string>>(new Set())
const added = ref<Set<string>>(new Set(props.modelValue))

onMounted(() => {
  // The unfiltered list (cached in IndexedDB, so it works offline); the phone's copy
  // shows at once instead of a leftover herd-list page while the server answers
  animalsStore.fetchAll()
  if (!breedTypesStore.hasData) breedTypesStore.fetchActive()
})

// The store may still hold a herd-list page (or a filtered set) until the whole herd
// arrives: a group picked from it would leave animals out
const herdLoading = computed(() => !animalsStore.fullHerd && animalsStore.loading)

const entries = computed(() =>
  animalsStore.fullHerd
    ? classifyAnimals(animalsStore.animals, (animal) =>
        phaseFor(
          animal,
          animal.breed_type_id ? breedTypesStore.getById(animal.breed_type_id) : null,
          speciesStore.lifePhasesFor(animal)
        )
      )
    : []
)

const phaseCodes = computed(() => phaseChipCodes(lifePhasesConfig.value))
// Melk and Droog only mean something on a farm that records milk
const statusCodes = computed<StatusChip[]>(() =>
  STATUS_CHIPS.filter((c) => c === 'pregnant' || flags.flags.milkRecording)
)

const phaseSet = computed(() => new Set(phaseSel.value))
const statusSet = computed(() => new Set(statusSel.value as StatusChip[]))
const counts = computed(() =>
  chipCounts(entries.value, phaseCodes.value, phaseSet.value, statusSet.value)
)

const phaseOptions = computed(() =>
  phaseCodes.value.map((code) => ({
    value: code,
    label: t(`animalGroup.phases.${code}`),
    count: counts.value.phase[code],
  }))
)
const statusOptions = computed(() =>
  statusCodes.value.map((chip) => ({
    value: chip,
    label: t(`animalGroup.status.${chip}`),
    count: counts.value.status[chip],
  }))
)

const group = computed(() => groupIds(entries.value, phaseSet.value, statusSet.value))
const groupSet = computed(() => new Set(group.value))
const selected = computed(() => resolveSelection(group.value, excluded.value, added.value))
const selectedSet = computed(() => new Set(selected.value))

watch(selected, (ids) => emit('update:modelValue', ids), { immediate: true })

// New chips: keep hand-unticks only for animals still in the group
watch([phaseSel, statusSel], () => {
  const next = reconcileManual(group.value, excluded.value, added.value)
  excluded.value = next.excluded
  added.value = next.added
})

const visible = computed(() => {
  const q = search.value.trim().toLowerCase()
  return entries.value
    .filter(
      (e) =>
        !q ||
        String(e.animal.tag_number ?? '')
          .toLowerCase()
          .includes(q) ||
        String(e.animal.name ?? '')
          .toLowerCase()
          .includes(q)
    )
    .sort((a, b) =>
      String(a.animal.tag_number).localeCompare(String(b.animal.tag_number), undefined, {
        numeric: true,
      })
    )
})

function tick(id: string, on: boolean) {
  const nextExcluded = new Set(excluded.value)
  const nextAdded = new Set(added.value)
  if (groupSet.value.has(id)) {
    if (on) nextExcluded.delete(id)
    else nextExcluded.add(id)
  } else if (on) nextAdded.add(id)
  else nextAdded.delete(id)
  excluded.value = nextExcluded
  added.value = nextAdded
}

function toggleOne(id: string) {
  tick(id, !selectedSet.value.has(id))
}

/** Select all / none acts on what the search box shows. */
function tickVisible(on: boolean) {
  for (const entry of visible.value) tick(entry.animal.id, on)
}
</script>

<style scoped>
.group-picker {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.chip-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.row-label {
  font-size: 0.75rem;
  font-weight: 600;
  color: var(--text-secondary);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}

.pick-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.selected-count {
  font-size: 0.9rem;
}

.pick-actions {
  display: flex;
  gap: 12px;
}

.link-btn {
  background: none;
  border: none;
  padding: 4px 0;
  width: auto;
  color: var(--primary);
  font-size: 0.8125rem;
  font-weight: 600;
  cursor: pointer;
}

.pick-list {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: 320px;
  overflow-y: auto;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface);
}

.pick-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  min-height: 44px;
  border-bottom: 1px solid var(--border);
  cursor: pointer;
}

.pick-row input {
  width: 20px;
  height: 20px;
  flex-shrink: 0;
}

.pick-tag {
  font-weight: 600;
}

.pick-name {
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pick-phase {
  margin-left: auto;
  font-size: 0.75rem;
  color: var(--text-secondary);
  white-space: nowrap;
}

.pick-empty {
  padding: 16px;
  text-align: center;
  color: var(--text-secondary);
  font-size: 0.875rem;
}
</style>
