<template>
  <div class="page">
    <AppHeader :title="t('settings.numbering.title')" show-back back-to="/settings" />

    <div class="page-content">
      <AnimalNumberingSettings />
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import AppHeader from '../../components/organisms/AppHeader.vue'
import AnimalNumberingSettings from '../../components/organisms/AnimalNumberingSettings.vue'
import { useFarmSettingsStore } from '../../stores/farmSettings'

const { t } = useI18n()
const farmSettings = useFarmSettingsStore()

// The section fills its boxes from the store: show the kept copy, then the server's
onMounted(() => farmSettings.load())
</script>
