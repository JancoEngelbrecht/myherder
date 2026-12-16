<template>
  <div class="page">
    <AppHeader :title="t('settings.alerts.title')" show-back back-to="/settings" />

    <div class="page-content">
      <BreedingAlertSettings />
    </div>
  </div>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import AppHeader from '../../components/organisms/AppHeader.vue'
import BreedingAlertSettings from '../../components/organisms/BreedingAlertSettings.vue'

const { t } = useI18n()
</script>
