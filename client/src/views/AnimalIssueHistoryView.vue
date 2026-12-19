<template>
  <div class="page">
    <AppHeader
      :title="animal ? animal.tag_number : ''"
      :show-back="true"
      :back-to="`/animals/${animalId}`"
    />

    <div class="page-content">
      <div v-if="loading" class="center-spinner">
        <div class="spinner" />
      </div>

      <div v-else-if="error" class="error-state">
        <p>{{ error }}</p>
        <button class="btn-secondary" style="width: auto; margin-top: 8px" @click="load">
          {{ t('common.retry') }}
        </button>
      </div>

      <template v-else>
        <div class="list-header">
          <h2 class="list-title">{{ t('healthIssues.title') }}</h2>
          <RouterLink :to="`/log/issue?animal_id=${animalId}`" class="btn-primary btn-sm-pill">
            + {{ t('healthIssues.logIssue') }}
          </RouterLink>
        </div>

        <!-- The phone never finished downloading: an empty list is not "no issues" -->
        <p v-if="healthIssuesStore.animalNotOnPhone" class="offline-note" role="status">
          {{ t('common.notOnPhoneYet') }}
        </p>

        <div
          v-if="animalIssues.length === 0 && !healthIssuesStore.animalNotOnPhone"
          class="empty-state"
        >
          <p class="empty-state-text">{{ t('healthIssues.noIssues') }}</p>
        </div>

        <div v-else class="card issue-list-card">
          <RouterLink
            v-for="issue in animalIssues"
            :key="issue.id"
            :to="`/issues/${issue.id}`"
            class="issue-item"
          >
            <div class="issue-top">
              <span class="issue-icon">{{
                (issue.issue_types || [])
                  .map((c) => issueTypesStore.getByCode(c)?.emoji || '❓')
                  .join(' ')
              }}</span>
              <span class="issue-type-label">{{
                (issue.issue_types || [])
                  .map((c) => issueTypesStore.getByCode(c)?.name || c)
                  .join(' + ')
              }}</span>
              <span class="issue-date mono">{{ formatDate(issue.observed_at) }}</span>
              <span class="issue-chevron">›</span>
            </div>
            <div class="issue-bottom">
              <span class="badge" :class="`issue-sev-${issue.severity}`">{{
                $t(`healthIssues.${issue.severity}`)
              }}</span>
              <span class="badge" :class="`issue-status-${issue.status}`">{{
                $t(`healthIssues.${issue.status}`)
              }}</span>
            </div>
          </RouterLink>
        </div>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import { useRoute } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useAnimalsStore, type AnimalView } from '../stores/animals'
import { useHealthIssuesStore } from '../stores/healthIssues'
import { useIssueTypesStore } from '../stores/issueTypes'
import { resolveError } from '../utils/apiError'
import { formatDate } from '../utils/format'
import AppHeader from '../components/organisms/AppHeader.vue'

const { t } = useI18n()
const route = useRoute()
const animalsStore = useAnimalsStore()
const healthIssuesStore = useHealthIssuesStore()
const issueTypesStore = useIssueTypesStore()

const animalId = route.params.id as string
const animal = ref(null)
const loading = ref(true)
const viewState = ref<AnimalView['state']>('found')
const viewError = ref('')

const animalIssues = computed(() => healthIssuesStore.getAnimalIssues(animalId))

function applyView(view: AnimalView) {
  animal.value = view.animal
  viewState.value = view.state
  viewError.value = view.error ? resolveError(view.error, t) : ''
}

// Why there is no animal to show, or a refusal (4xx) of the list; no answer is not an error
const error = computed(() => {
  if (viewState.value === 'notFound') return t('errors.notFound')
  if (viewState.value === 'notOnPhone') return t('common.notOnPhoneYet')
  if (viewState.value === 'error') return viewError.value || t('common.error')
  return healthIssuesStore.error ? resolveError(healthIssuesStore.error, t) : ''
})

// She and her list load side by side: each shows as soon as the phone (or the server) has it
async function load() {
  loading.value = true
  let updated = false
  const [view] = await Promise.all([
    animalsStore.fetchForView(animalId, (later) => {
      updated = true
      applyView(later)
    }),
    healthIssuesStore.fetchByAnimal(animalId),
  ])
  if (!updated) applyView(view)
  loading.value = false
}

onMounted(() => {
  load()
  if (!issueTypesStore.hasData) issueTypesStore.fetchAll()
})
</script>

<style scoped>
.center-spinner {
  display: flex;
  justify-content: center;
  padding: 40px;
}

.error-state {
  text-align: center;
  padding: 24px;
  color: var(--danger);
}

.empty-state-text {
  font-size: 0.875rem;
  color: var(--text-muted);
  padding: 8px 0;
}

.issue-list-card {
  padding: 0 16px;
}

.issue-item {
  display: block;
  padding: 12px 0;
  border-bottom: 1px solid var(--border);
  text-decoration: none;
  color: var(--text);
}

.issue-item:last-child {
  border-bottom: none;
}

.issue-top {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}

.issue-icon {
  font-size: 1.25rem;
  flex-shrink: 0;
}

.issue-type-label {
  font-weight: 600;
  font-size: 0.9rem;
  flex: 1;
}

.issue-date {
  font-size: 0.78rem;
  color: var(--text-muted);
}

.issue-chevron {
  color: var(--primary);
  font-size: 1.1rem;
  font-weight: 600;
}

.issue-bottom {
  display: flex;
  gap: 6px;
  margin-left: 32px;
}

/* Severity badges */
.issue-sev-low {
  background: var(--primary-bg);
  color: var(--primary-dark);
  border-color: var(--primary-light);
}
.issue-sev-medium {
  background: var(--warning-light);
  color: var(--warning);
  border-color: rgba(217, 119, 6, 0.3);
}
.issue-sev-high {
  background: var(--danger-light);
  color: var(--danger);
  border-color: rgba(220, 38, 38, 0.3);
}

/* Status badges */
.issue-status-open {
  background: var(--warning-light);
  color: var(--warning);
  border-color: rgba(217, 119, 6, 0.3);
}
.issue-status-treating {
  background: var(--info-light);
  color: var(--info);
  border-color: rgba(37, 99, 235, 0.3);
}
.issue-status-resolved {
  background: var(--primary-bg);
  color: var(--primary-dark);
  border-color: var(--primary-light);
}

.badge {
  border: 1px solid transparent;
  border-radius: 4px;
  padding: 2px 8px;
  font-size: 0.72rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
</style>
