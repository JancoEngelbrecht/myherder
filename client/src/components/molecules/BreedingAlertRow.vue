<template>
  <div class="alert-row" :class="{ card: !plain }" @click="emit('open')">
    <div class="alert-info">
      <span class="alert-cow mono">{{ tag }}</span>
      <span v-if="name" class="alert-name">{{ name }}</span>
      <AppIcon
        v-if="muted"
        name="bell-off"
        :size="14"
        class="muted-icon"
        :title="t('breeding.muted')"
      />
      <span class="alert-badge" :class="badgeClass">{{ label }}</span>
    </div>
    <button
      v-if="dismissible"
      type="button"
      class="btn-secondary btn-sm-dismiss"
      :aria-label="t('breeding.dismiss')"
      @click.stop="emit('dismiss')"
    >
      <AppIcon name="x" :size="16" class="dismiss-icon" />
      <span class="dismiss-label">{{ t('breeding.dismiss') }}</span>
    </button>
  </div>
</template>

<script setup lang="ts">
// One row of the breeding alerts list: tag, name, muted bell, badge, and an
// optional Dismiss button (Phase 25: every alert with an event behind it).
// Tapping the row opens the cow; Dismiss does not.
import { useI18n } from 'vue-i18n'
import AppIcon from '../atoms/AppIcon.vue'

withDefaults(
  defineProps<{
    tag: string
    name?: string | null
    muted?: boolean
    label: string
    /** heat | calving | check | dryoff | heifer | overdue */
    badgeClass?: string
    dismissible?: boolean
    /** No card of its own (inside the dry-off card) */
    plain?: boolean
  }>(),
  { name: null, muted: false, badgeClass: '', dismissible: false, plain: false }
)

const emit = defineEmits<{ open: []; dismiss: [] }>()
const { t } = useI18n()
</script>

<style scoped>
/* Text on the left may wrap onto more lines; the Dismiss button stays fixed
   on the right, centred, whatever the badge length */
.alert-row {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  padding: 0.65rem 0.85rem;
  cursor: pointer;
  transition: box-shadow 0.15s;
}

.alert-info {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.4rem 0.6rem;
}

.alert-row:active {
  box-shadow: 0 0 0 2px var(--primary);
}

.alert-cow {
  font-weight: 700;
  font-size: 0.9rem;
  color: var(--primary);
}

.muted-icon {
  color: var(--text-secondary);
  flex-shrink: 0;
}

.alert-name {
  font-size: 0.85rem;
  color: var(--text-secondary);
}

/* Pushed to the right; a long label wraps inside the pill, never past it */
.alert-badge {
  margin-left: auto;
  max-width: 100%;
  font-size: 0.75rem;
  font-weight: 700;
  font-family: var(--font-mono);
  line-height: 1.3;
  padding: 0.2rem 0.6rem;
  border-radius: 12px;
  overflow-wrap: break-word;
}

.alert-badge.heat {
  background: color-mix(in srgb, var(--warning) 12%, transparent);
  color: var(--warning);
}

.alert-badge.calving {
  background: color-mix(in srgb, #7b5ea7 12%, transparent);
  color: #7b5ea7;
}

.alert-badge.check,
.alert-badge.heifer,
.alert-badge.dryoff {
  background: color-mix(in srgb, var(--primary) 12%, transparent);
  color: var(--primary);
}

.alert-badge.overdue {
  background: color-mix(in srgb, var(--danger) 12%, transparent);
  color: var(--danger);
}

/* Big enough to hit with a thumb (44px) */
.btn-sm-dismiss {
  font-size: 0.72rem;
  padding: 4px 12px;
  min-height: 44px;
  width: auto;
  flex-shrink: 0;
}

.dismiss-icon {
  display: none;
}

/* Phone: icon only, so every card keeps the same layout */
@media (max-width: 600px) {
  .btn-sm-dismiss {
    width: 44px;
    padding: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }

  .dismiss-label {
    display: none;
  }

  .dismiss-icon {
    display: block;
  }
}
</style>
