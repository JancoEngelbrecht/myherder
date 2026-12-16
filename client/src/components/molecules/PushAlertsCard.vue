<template>
  <section v-if="visible" class="push-card card">
    <div class="push-head">
      <span class="push-icon"><AppIcon name="bell" :size="20" /></span>
      <div class="push-info">
        <h3 class="push-title">{{ t('profile.push.title') }}</h3>
        <p class="push-status">{{ statusText }}</p>
      </div>
    </div>

    <p v-if="hint" class="push-hint">{{ hint }}</p>

    <div v-if="support === 'ok'" class="push-actions">
      <button
        v-if="!subscribed"
        class="btn-primary"
        :disabled="loading || !isOnline"
        @click="onEnable"
      >
        {{ t('profile.push.enable') }}
      </button>
      <template v-else>
        <button class="btn-secondary" :disabled="loading || !isOnline" @click="onTest">
          {{ t('profile.push.test') }}
        </button>
        <button class="btn-secondary" :disabled="loading || !isOnline" @click="onDisable">
          {{ t('profile.push.disable') }}
        </button>
      </template>
      <p v-if="!isOnline" class="push-hint">{{ t('profile.push.needsConnection') }}</p>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import AppIcon from '../atoms/AppIcon.vue'
import { useAuthStore } from '../../stores/auth'
import { useFeatureFlagsStore } from '../../stores/featureFlags'
import { usePushNotifications } from '../../composables/usePushNotifications'
import { useToast } from '../../composables/useToast'
import { isOnline } from '../../services/syncManager'
import { extractApiError, resolveError } from '../../utils/apiError'

const { t } = useI18n()
const authStore = useAuthStore()
const flags = useFeatureFlagsStore()
const toast = useToast()
const { support, subscribed, loading, refresh, enable, disable, sendTest } = usePushNotifications()

// Only people who get breeding alerts, and only while the breeding feature is on
const visible = computed(
  () =>
    flags.flags.breeding && authStore.hasPermission('can_log_breeding') && !authStore.isSuperAdmin
)

const statusText = computed(() => {
  if (support.value === 'ok') {
    return subscribed.value ? t('profile.push.statusOn') : t('profile.push.statusOff')
  }
  return t('profile.push.statusUnavailable')
})

const hint = computed(() => {
  if (support.value === 'ios-needs-home-screen') return t('profile.push.hintIos')
  if (support.value === 'no-push-api') return t('profile.push.hintNoPush')
  if (support.value === 'blocked') return t('profile.push.hintBlocked')
  return ''
})

onMounted(refresh)

async function run(action: () => Promise<void>) {
  try {
    await action()
  } catch (err) {
    toast.show(resolveError(extractApiError(err), t), 'error')
  }
}

const onEnable = () =>
  run(async () => {
    if (await enable()) toast.show(t('profile.push.enabled'), 'success')
  })

const onDisable = () =>
  run(async () => {
    await disable()
    toast.show(t('profile.push.disabled'), 'success')
  })

const onTest = () =>
  run(async () => {
    const result = await sendTest()
    toast.show(
      result.sent > 0 ? t('profile.push.testSent') : t('profile.push.testFailed'),
      result.sent > 0 ? 'success' : 'error'
    )
  })
</script>

<style scoped>
.push-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  margin-bottom: 16px;
}

.push-head {
  display: flex;
  align-items: center;
  gap: 14px;
}

.push-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  border-radius: var(--radius);
  background: var(--surface-2);
  color: var(--primary);
  flex-shrink: 0;
}

.push-title {
  font-size: 0.9375rem;
  font-weight: 600;
  margin: 0;
}

.push-status,
.push-hint {
  font-size: 0.8125rem;
  color: var(--text-secondary);
  margin: 0;
}

.push-actions {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
</style>
