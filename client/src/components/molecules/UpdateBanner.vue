<template>
  <!-- Live region stays mounted so screen readers announce the banner appearing -->
  <div role="status" aria-live="polite">
    <div v-if="needRefresh" class="app-banner banner-update">
      <template v-if="onFormScreen">{{ t('sync.updateAfterForm') }}</template>
      <template v-else>
        {{ t('sync.updateAvailable') }}
        <button type="button" class="update-btn" @click="applyUpdate">
          {{ t('sync.updateBtn') }}
        </button>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { useAppUpdate } from '../../composables/useAppUpdate'
import { useOfflineReadyMessage } from '../../composables/useOfflineReady'

const { t } = useI18n()
const { needRefresh, onFormScreen, applyUpdate } = useAppUpdate()
useOfflineReadyMessage(needRefresh)
</script>

<style scoped>
.banner-update {
  z-index: 200;
  background: var(--primary);
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
}

.update-btn {
  padding: 2px 14px;
  border-radius: var(--radius-full);
  border: 1.5px solid rgba(255, 255, 255, 0.7);
  background: transparent;
  color: #fff;
  font-size: 0.8125rem;
  font-weight: 600;
  cursor: pointer;
  transition: background 0.15s;
}

.update-btn:hover {
  background: rgba(255, 255, 255, 0.15);
}

.update-btn:focus-visible {
  outline: 2px solid #fff;
  outline-offset: 2px;
}
</style>
