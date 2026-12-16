<template>
  <section class="mute-card card">
    <h3 class="section-label">{{ t('breeding.alertMutes.title') }}</h3>
    <p class="mute-desc">{{ t('breeding.alertMutes.desc') }}</p>
    <div v-for="type in types" :key="type" class="mute-row">
      <span class="mute-name">{{ t(`breeding.alertMutes.${type}`) }}</span>
      <label class="toggle-switch">
        <input
          type="checkbox"
          :checked="!alertsStore.isMuted(animalId, type)"
          :disabled="busy === type"
          :aria-label="t(`breeding.alertMutes.${type}`)"
          @change="toggle(type)"
        />
        <span class="toggle-slider" />
      </label>
    </div>
  </section>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useBreedingAlertsStore } from '../../stores/breedingAlerts'
import { useToast } from '../../composables/useToast'
import { extractApiError, resolveError } from '../../utils/apiError'

const props = defineProps<{
  animalId: string
  /** Alert types to offer, in order */
  types: readonly string[]
}>()

const { t } = useI18n()
const alertsStore = useBreedingAlertsStore()
const toast = useToast()
const busy = ref<string | null>(null)

// A failed read of the cached mutes just shows every switch on; never an unhandled error
onMounted(() => {
  alertsStore.load().catch((e) => console.warn('[alerts] could not load mutes', e))
})

// Switch on = alerts on. Switching off mutes; switching on again unmutes.
async function toggle(type: string) {
  busy.value = type
  try {
    if (alertsStore.isMuted(props.animalId, type)) await alertsStore.unmute(props.animalId, type)
    else await alertsStore.mute(props.animalId, type)
  } catch (err) {
    toast.show(resolveError(extractApiError(err), t), 'error')
  } finally {
    busy.value = null
  }
}
</script>

<style scoped>
.mute-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 16px;
}

.mute-desc {
  font-size: 0.8125rem;
  color: var(--text-secondary);
  margin: 0 0 4px;
}

.mute-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.mute-name {
  font-size: 0.9375rem;
  font-weight: 500;
}
</style>
