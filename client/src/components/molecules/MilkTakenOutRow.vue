<template>
  <li class="taken-out-row" data-taken-out-row>
    <div class="taken-out-main">
      <span class="taken-out-litres mono">{{ Number(row.litres) }} L</span>
      <span>{{ t(`milkTakenOut.reasons.${row.reason}`) }}</span>
      <span v-if="row.note" class="taken-out-note">· {{ row.note }}</span>
    </div>
    <div class="taken-out-meta">
      <span v-if="showWhen" class="taken-out-when" data-taken-out-when>
        {{ formatDate(row.recording_date) }} · {{ t(`milkHistory.${row.session}`) }}
      </span>
      <span v-if="row.recorded_by_name">
        {{ t('milkTakenOut.by', { name: row.recorded_by_name }) }}
      </span>
      <span v-if="canEdit || canDelete" class="taken-out-actions">
        <button
          v-if="canEdit"
          type="button"
          class="icon-btn"
          :aria-label="t('common.edit')"
          data-taken-out-edit
          @click="emit('edit', row)"
        >
          <AppIcon name="edit" :size="16" />
        </button>
        <button
          v-if="canDelete"
          type="button"
          class="icon-btn"
          :aria-label="t('common.delete')"
          data-taken-out-delete
          @click="emit('delete', row)"
        >
          <AppIcon name="trash" :size="16" />
        </button>
      </span>
    </div>
  </li>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import AppIcon from '../atoms/AppIcon.vue'
import { formatDate } from '../../utils/format'

/**
 * One milk taken out entry: litres, reason, note, who. Used on the milk screen (edit and
 * delete) and in Milk History (`showWhen`: date and session, delete only).
 */
defineProps({
  row: { type: Object, required: true },
  canEdit: { type: Boolean, default: false },
  canDelete: { type: Boolean, default: false },
  /** Show the entry's date and session (a list across several days). */
  showWhen: { type: Boolean, default: false },
})
const emit = defineEmits<{ edit: [row: any]; delete: [row: any] }>()
const { t } = useI18n()
</script>

<style scoped>
.taken-out-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  padding: 6px 0;
  border-bottom: 1px solid var(--border);
}

.taken-out-main {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: baseline;
}

.taken-out-litres {
  font-weight: 700;
}

.taken-out-note,
.taken-out-meta {
  color: var(--text-secondary);
  font-size: 0.85rem;
}

.taken-out-meta {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  align-items: center;
  gap: 4px 8px;
  flex-shrink: 0;
}

.taken-out-actions {
  display: flex;
}

.icon-btn {
  min-width: 44px;
  min-height: 44px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: none;
  border: none;
  color: var(--text-secondary);
  cursor: pointer;
}
</style>
