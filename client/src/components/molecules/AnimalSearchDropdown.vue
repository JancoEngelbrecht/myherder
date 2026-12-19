<template>
  <div ref="containerRef" class="search-dropdown">
    <input
      v-model="query"
      type="text"
      class="form-input"
      :class="{ error: !!error }"
      :placeholder="placeholder"
      autocomplete="off"
      @input="onInput"
      @focus="onFocus"
      @blur="onBlur"
    />

    <Transition name="fade">
      <div v-if="showDropdown && results.length > 0" class="dropdown-list">
        <button
          v-for="animal in results"
          :key="animal.id"
          type="button"
          class="dropdown-item"
          @mousedown.prevent="select(animal)"
        >
          <span class="item-icon">
            <AppIcon
              :name="animal.sex === 'male' ? speciesIcon.male : speciesIcon.female"
              :size="16"
            />
          </span>
          <span class="item-tag mono">{{ animal.tag_number }}</span>
          <span v-if="animal.name" class="item-name">{{ animal.name }}</span>
        </button>
      </div>
    </Transition>

    <Transition name="fade">
      <div
        v-if="showDropdown && query.length >= 2 && results.length === 0 && !searching"
        class="dropdown-empty"
      >
        {{ t('animals.noResults') }}
      </div>
    </Transition>

    <div v-if="selectedAnimal" class="selected-animal">
      <span
        ><AppIcon
          :name="selectedAnimal.sex === 'male' ? speciesIcon.male : speciesIcon.female"
          :size="16"
      /></span>
      <span class="mono">{{ selectedAnimal.tag_number }}</span>
      <span>{{ selectedAnimal.name }}</span>
      <button type="button" class="clear-btn" @click="clear">
        <AppIcon name="x" :size="14" />
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, watch, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { useSpeciesTerms } from '../../composables/useSpeciesTerms'
import api from '../../services/api'
import db from '../../db/indexedDB'
import { connection } from '../../services/syncManager'
import { readLocalFirst } from '../../services/offlineRead'
import { mayAskForAnimals } from '../../utils/animalAccess'
import { filterAnimals } from '../../utils/animalListFilter'
import AppIcon from '../atoms/AppIcon.vue'

const { icon: speciesIcon } = useSpeciesTerms()

const props = defineProps({
  modelValue: { type: [String, null], default: null }, // animal id
  placeholder: { type: String, default: 'Search...' },
  sexFilter: { type: String, default: null }, // 'male' | 'female'
  // Dead animals are history: left out unless a screen looks up past records
  includeDead: { type: Boolean, default: false },
  error: { type: String, default: null },
})

const emit = defineEmits(['update:modelValue'])
const { t } = useI18n()

const query = ref('')
const results = ref([])
const selectedAnimal = ref(null)
const showDropdown = ref(false)
const searching = ref(false)
const containerRef = ref(null)
let debounceTimer = null
let searchGeneration = 0
let loadGeneration = 0

// If initial value set, load the animal: from the phone at once, then the server's copy
watch(
  () => props.modelValue,
  async (id) => {
    if (!id || selectedAnimal.value) return
    const gen = ++loadGeneration
    const show = (animal) => {
      // The user may have picked or cleared something else meanwhile
      if (props.modelValue !== id) return
      selectedAnimal.value = animal
      query.value = ''
    }
    await readLocalFirst({
      isLatest: () => gen === loadGeneration,
      allowed: mayAskForAnimals(),
      tryServerWithoutLocal: true,
      local: async () => {
        const local = await db.animals.get(id)
        return local && !local.deleted_at ? local : null
      },
      remote: async (config) => (await api.get(`/animals/${id}`, config)).data,
      apply: show,
    })
  },
  { immediate: true }
)

function onInput() {
  selectedAnimal.value = null
  loadGeneration++
  emit('update:modelValue', null)

  clearTimeout(debounceTimer)
  if (query.value.length < 2) {
    // An answer still on its way must not open the list for a shorter term
    searchGeneration++
    searching.value = false
    results.value = []
    showDropdown.value = false
    return
  }
  // The phone's matches show at once; the server's replace them after the debounce
  searching.value = connection.value === 'online'
  showDropdown.value = true
  // Only the newest input may show its matches (a slower read of an older term lands late)
  const gen = ++searchGeneration
  searchIndexedDB(query.value, props.sexFilter, props.includeDead).then((rows) => {
    if (gen === searchGeneration) results.value = rows
  })
  debounceTimer = setTimeout(search, 300)
}

function onFocus() {
  if (query.value.length >= 2 && results.value.length > 0) {
    showDropdown.value = true
  }
}

let blurTimer = null

function onBlur() {
  blurTimer = setTimeout(() => {
    showDropdown.value = false
  }, 200)
}

async function search() {
  const term = query.value
  if (term.length < 2) return
  const gen = ++searchGeneration
  searching.value = true
  showDropdown.value = true
  const params: Record<string, unknown> = { search: term }
  if (props.sexFilter) params.sex = props.sexFilter
  if (!props.includeDead) params.exclude_status = 'dead'
  try {
    // Not online: the phone's matches only, no request
    await readLocalFirst<any[]>({
      isLatest: () => gen === searchGeneration,
      allowed: mayAskForAnimals(),
      local: () => searchIndexedDB(term, props.sexFilter, props.includeDead),
      remote: async (config) => (await api.get('/animals', { params, ...config })).data.slice(0, 8),
      apply: (rows) => {
        results.value = rows
      },
    })
  } finally {
    if (gen === searchGeneration) searching.value = false
  }
}

/** The phone's matches, in the same order and number as the server's. */
async function searchIndexedDB(term, sexFilter, includeDead): Promise<any[]> {
  try {
    const params: Record<string, unknown> = { search: term }
    if (sexFilter) params.sex = sexFilter
    if (!includeDead) params.exclude_status = 'dead'
    return filterAnimals(await db.animals.toArray(), params, {
      lifePhaseOf: () => null,
    }).rows.slice(0, 8)
  } catch {
    return []
  }
}

/** Nothing typed is waiting any more: no search for it may start or show. */
function dropSearch() {
  clearTimeout(debounceTimer)
  searchGeneration++
  searching.value = false
}

function select(animal) {
  dropSearch()
  loadGeneration++
  selectedAnimal.value = animal
  query.value = ''
  showDropdown.value = false
  emit('update:modelValue', animal.id)
}

function clear() {
  dropSearch()
  loadGeneration++
  selectedAnimal.value = null
  query.value = ''
  emit('update:modelValue', null)
}

onUnmounted(() => {
  clearTimeout(debounceTimer)
  clearTimeout(blurTimer)
})
</script>

<style scoped>
.search-dropdown {
  position: relative;
}

.dropdown-list {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  right: 0;
  background: var(--surface);
  border: 1.5px solid var(--primary);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
  z-index: 300;
  max-height: 220px;
  overflow-y: auto;
}

.dropdown-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 10px 14px;
  text-align: left;
  cursor: pointer;
  background: none;
  border: none;
  border-bottom: 1px solid var(--border);
  font-family: var(--font-body);
  font-size: 0.9375rem;
  color: var(--text);
  transition: background 0.1s;
}

.dropdown-item:last-child {
  border-bottom: none;
}

.dropdown-item:hover {
  background: var(--primary-bg);
}

.dropdown-empty {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  right: 0;
  padding: 12px 14px;
  background: var(--surface);
  border: 1.5px solid var(--border);
  border-radius: var(--radius);
  font-size: 0.875rem;
  color: var(--text-muted);
  z-index: 300;
}

.item-icon {
  display: flex;
  align-items: center;
  color: var(--text-secondary);
}

.item-tag {
  font-size: 0.8125rem;
  font-weight: 600;
  color: var(--primary);
}

.item-name {
  flex: 1;
  font-size: 0.9rem;
}

.selected-animal {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
  padding: 8px 12px;
  background: var(--primary-bg);
  border-radius: var(--radius-sm);
  font-size: 0.875rem;
  font-weight: 500;
  color: var(--primary-dark);
}

.selected-animal .mono {
  font-family: var(--font-mono);
  font-size: 0.8125rem;
}

.clear-btn {
  margin-left: auto;
  background: none;
  border: none;
  color: var(--text-muted);
  cursor: pointer;
  padding: 2px 6px;
  border-radius: var(--radius-sm);
  display: flex;
  align-items: center;
}

.clear-btn:hover {
  background: var(--surface-2);
}
</style>
