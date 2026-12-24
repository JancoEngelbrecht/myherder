<template>
  <section class="taken-out-history" data-taken-out-history>
    <button
      type="button"
      class="taken-out-bar"
      :aria-expanded="open"
      data-taken-out-bar
      @click="open = !open"
    >
      <span data-taken-out-total>
        {{ t('milkTakenOut.bar', { litres: total, count: rows.length }) }}
      </span>
      <AppIcon :name="open ? 'chevron-up' : 'chevron-down'" :size="16" />
    </button>
    <ul v-if="open" class="taken-out-list">
      <MilkTakenOutRow
        v-for="row in rows"
        :key="row.id"
        :row="row"
        show-when
        :can-delete="canChangeTakenOut(row, auth.user, auth.isAdmin)"
        @delete="emit('delete', $event)"
      />
    </ul>
  </section>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import AppIcon from '../atoms/AppIcon.vue'
import MilkTakenOutRow from '../molecules/MilkTakenOutRow.vue'
import { useAuthStore } from '../../stores/auth'
import { canChangeTakenOut } from '../../utils/milkTakenOut'

/**
 * Milk History's "Milk taken out" card: the total of the chosen dates, and (opened) each
 * entry newest first. Delete only: edits stay on the milk screen.
 */
const props = defineProps({
  rows: { type: Array as () => any[], required: true },
})
const emit = defineEmits<{ delete: [row: any] }>()

const { t } = useI18n()
const auth = useAuthStore()
const open = ref(false)
const total = computed(
  () => Math.round(props.rows.reduce((sum, r) => sum + (Number(r.litres) || 0), 0) * 100) / 100
)
</script>

<style scoped>
.taken-out-history {
  margin: 0.75rem 1rem 0;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
}

.taken-out-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  width: 100%;
  min-height: 44px;
  padding: 10px 14px;
  background: none;
  border: none;
  color: var(--text);
  font-size: 0.95rem;
  font-weight: 600;
  text-align: left;
  cursor: pointer;
}

.taken-out-list {
  list-style: none;
  margin: 0;
  padding: 0 14px 8px;
}
</style>
