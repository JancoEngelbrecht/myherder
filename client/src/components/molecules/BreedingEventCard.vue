<template>
  <div
    class="breeding-event-card card"
    :class="[{ compact, clickable: showCow && !!event.animal_id }, `cat-${eventCategory}`]"
    @click="navigateToEvent"
  >
    <!-- Header row: avatar + title/subtitle + badge -->
    <div class="card-header">
      <div class="event-avatar" :class="`event-${eventCategory}`">
        <AppIcon :name="getEventType(event.event_type)?.icon ?? 'clipboard-list'" :size="18" />
      </div>

      <div class="header-text">
        <div v-if="showCow" class="event-title">
          <span class="tag mono">{{ event.tag_number }}</span>
          <span v-if="showName" class="cow-name-sub">{{ event.animal_name }}</span>
        </div>
        <div class="event-subtitle">
          <span class="event-date mono">{{ formatDate(event.event_date) }}</span>
          <template v-if="hasMetaText">
            <span class="subtitle-sep" aria-hidden="true">•</span>
            <span class="event-meta">{{ metaText }}</span>
          </template>
        </div>
      </div>

      <span class="badge" :class="`badge-event-${eventCategory}`">
        {{ t(`breeding.eventTypes.${event.event_type}`, event.event_type) }}
      </span>
    </div>

    <!-- Body: auto-dates + linked calves + notes -->
    <div v-if="hasAutoDates || hasCalves || event.notes" class="card-body">
      <dl v-if="hasAutoDates" class="auto-dates">
        <div v-if="event.expected_next_heat" class="date-row">
          <dt><AppIcon name="flame" :size="14" />{{ t('breeding.dates.nextHeat') }}</dt>
          <dd class="mono">{{ formatDate(event.expected_next_heat) }}</dd>
        </div>
        <div v-if="event.expected_preg_check" class="date-row">
          <dt><AppIcon name="stethoscope" :size="14" />{{ t('breeding.dates.pregCheck') }}</dt>
          <dd class="mono">{{ formatDate(event.expected_preg_check) }}</dd>
        </div>
        <div v-if="event.expected_calving" class="date-row">
          <dt><AppIcon name="baby" :size="14" />{{ t('breeding.dates.calving') }}</dt>
          <dd class="mono">{{ formatDate(event.expected_calving) }}</dd>
        </div>
      </dl>

      <!-- Calves registered from this birth event: tap a tag to open the calf -->
      <div v-if="hasCalves" class="linked-calves" @click.stop>
        <span class="linked-calves-label">
          <AppIcon name="baby" :size="14" />{{ calves.length > 1 ? youngPlural : youngSingular }}
        </span>
        <button
          v-for="calf in calves"
          :key="calf.id"
          type="button"
          class="chip calf-chip"
          :aria-label="`${youngSingular} ${calf.tag_number}`"
          @click="router.push(`/animals/${calf.id}`)"
        >
          <span class="mono">{{ calf.tag_number }}</span>
          <span v-if="sexMark(calf.sex)" class="calf-sex" :title="t(`sex.${calf.sex}`)">
            {{ sexMark(calf.sex) }}
          </span>
        </button>
      </div>

      <p v-if="event.notes" class="event-notes">{{ event.notes }}</p>
    </div>

    <!-- Footer: actions -->
    <div v-if="showDelete" class="card-footer" @click.stop>
      <button
        type="button"
        class="btn-icon btn-edit"
        :title="t('common.edit')"
        :aria-label="t('common.edit')"
        @click="$emit('edit', event.id)"
      >
        <AppIcon name="pencil" :size="16" />
      </button>
      <button
        type="button"
        class="btn-icon btn-delete"
        :title="t('common.delete')"
        :aria-label="t('common.delete')"
        @click="$emit('delete', event.id)"
      >
        <AppIcon name="trash" :size="16" />
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import AppIcon from '../atoms/AppIcon.vue'
import { getEventType } from '../../config/breedingEventTypes'
import { formatDate } from '../../utils/format'
import { useSpeciesTerms } from '../../composables/useSpeciesTerms'

const { t } = useI18n()
const router = useRouter()
const { youngSingular, youngPlural } = useSpeciesTerms()

const props = defineProps({
  event: { type: Object, required: true },
  /** Calves registered from this event ({ id, tag_number, sex }), see useCalvesByEvent */
  calves: {
    type: Array as () => { id: string; tag_number: string; sex: string | null }[],
    default: () => [],
  },
  showCow: { type: Boolean, default: true },
  showDelete: { type: Boolean, default: false },
  compact: { type: Boolean, default: false },
})

defineEmits(['delete', 'edit'])

const eventCategory = computed(() => {
  const type = props.event.event_type
  if (type === 'heat_observed') return 'heat'
  if (type === 'ai_insemination' || type === 'bull_service') return 'insem'
  if (type === 'preg_check_positive') return 'preg-pos'
  if (type === 'preg_check_negative') return 'preg-neg'
  if (type === 'calving') return 'calving'
  if (type === 'dry_off') return 'dry-off'
  if (type === 'abortion') return 'abort'
  return 'default'
})

const hasInsemDetails = computed(
  () =>
    ['ai_insemination', 'bull_service'].includes(props.event.event_type) &&
    (props.event.sire_name || props.event.semen_id || props.event.inseminator)
)

const calvingDetails = computed(() => {
  if (props.event.event_type !== 'calving') return null
  const d = props.event.calving_details
  if (!d) return null
  if (typeof d !== 'string') return d
  try {
    return JSON.parse(d)
  } catch {
    return null
  }
})

const metaText = computed(() => {
  if (hasInsemDetails.value) {
    if (props.event.sire_name) return props.event.sire_name
    if (props.event.inseminator) return props.event.inseminator
  }
  if (props.event.preg_check_method) {
    return t(`breeding.pregCheckMethod.${props.event.preg_check_method}`)
  }
  if (calvingDetails.value) {
    const parts = []
    if (calvingDetails.value.calf_sex) {
      parts.push(t(`sex.${calvingDetails.value.calf_sex}`))
    }
    if (calvingDetails.value.calf_tag_number) parts.push(calvingDetails.value.calf_tag_number)
    if (parts.length) return parts.join(' · ')
  }
  return ''
})

const hasMetaText = computed(() => metaText.value.length > 0)

// Many animals carry their tag as name too ("1005 · 1005"): show the name only when it adds something
const showName = computed(() => {
  const name = String(props.event.animal_name ?? '').trim()
  return name !== '' && name.toLowerCase() !== String(props.event.tag_number ?? '').toLowerCase()
})

const hasAutoDates = computed(
  () =>
    props.event.expected_next_heat ||
    props.event.expected_preg_check ||
    props.event.expected_calving
)

const hasCalves = computed(() => props.calves.length > 0)

function sexMark(sex: string | null) {
  if (sex === 'male') return '♂'
  if (sex === 'female') return '♀'
  return ''
}

function navigateToEvent() {
  if (props.showCow && props.event.animal_id) {
    router.push(`/animals/${props.event.animal_id}`)
  }
}
</script>

<style scoped>
/* Per-category palette: --cat = accent, --cat-bg = soft tint, --cat-fg = text on tint */
.breeding-event-card {
  --cat: var(--text-muted);
  --cat-bg: var(--bg);
  --cat-fg: var(--text-secondary);

  position: relative;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 16px 14px 18px;
  height: 100%;
  overflow: hidden;
  transition:
    transform 0.12s,
    box-shadow 0.15s,
    border-color 0.15s;
}

/* Thin accent stripe on the left edge, colour per event type */
.breeding-event-card::before {
  content: '';
  position: absolute;
  inset: 0 auto 0 0;
  width: 4px;
  background: var(--cat);
}

.cat-heat,
.cat-abort,
.cat-preg-neg {
  --cat: #dc2626;
  --cat-bg: #fef2f2;
  --cat-fg: #991b1b;
}
.cat-insem {
  --cat: #4f46e5;
  --cat-bg: #eef2ff;
  --cat-fg: #3730a3;
}
.cat-preg-pos {
  --cat: #059669;
  --cat-bg: #ecfdf5;
  --cat-fg: #065f46;
}
.cat-dry-off {
  --cat: #0d9488;
  --cat-bg: #f0fdfa;
  --cat-fg: #115e59;
}
.cat-calving {
  --cat: #d97706;
  --cat-bg: #fffbeb;
  --cat-fg: #92400e;
}

.breeding-event-card.clickable {
  cursor: pointer;
}

@media (hover: hover) {
  .breeding-event-card.clickable:hover {
    box-shadow: var(--shadow);
    border-color: var(--border-strong, var(--border));
  }
}

.breeding-event-card.clickable:active {
  transform: scale(0.995);
}

/* ── Header ─────────────────────────────────── */
.card-header {
  display: flex;
  align-items: flex-start;
  gap: 12px;
}

.event-avatar {
  width: 40px;
  height: 40px;
  border-radius: 10px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  background: var(--cat-bg);
  color: var(--cat);
}

.header-text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.event-title {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
  line-height: 1.25;
}

.tag {
  font-weight: 700;
  font-size: 1rem;
  color: var(--text-primary);
  letter-spacing: -0.01em;
}

.cow-name-sub {
  font-size: 0.875rem;
  font-weight: 500;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.event-subtitle {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 0.8125rem;
  color: var(--text-secondary);
  min-width: 0;
}

.event-date {
  font-weight: 500;
  color: var(--text-secondary);
  white-space: nowrap;
}

.subtitle-sep {
  color: var(--text-muted);
  font-size: 0.6rem;
}

.event-meta {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  text-transform: capitalize;
}

.badge {
  flex-shrink: 0;
  font-family: inherit;
  letter-spacing: 0;
  font-size: 0.75rem;
  font-weight: 600;
  padding: 4px 10px;
  border-radius: 999px;
  white-space: nowrap;
  background: var(--cat-bg);
  color: var(--cat-fg);
  border: 1px solid color-mix(in srgb, var(--cat) 22%, transparent);
}

/* ── Body ───────────────────────────────────── */
.card-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.auto-dates {
  margin: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg);
  border-radius: 10px;
  padding: 4px 12px;
}

.date-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 7px 0;
  font-size: 0.8125rem;
}

.date-row + .date-row {
  border-top: 1px solid var(--border);
}

.date-row dt {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: var(--text-secondary);
  min-width: 0;
}

.date-row dt :deep(svg) {
  color: var(--text-muted);
  flex-shrink: 0;
}

.date-row dd {
  margin: 0;
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
}

.linked-calves {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
  font-size: 0.8125rem;
}

.linked-calves-label {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: var(--text-secondary);
}

.linked-calves-label :deep(svg) {
  color: var(--text-muted);
}

/* Global .chip (style.css), tinted with the card's category colour */
.calf-chip {
  padding: 4px 10px;
  min-height: 32px;
  background: var(--cat-bg);
  color: var(--cat-fg);
  border-color: color-mix(in srgb, var(--cat) 30%, transparent);
}

.calf-chip:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 1px;
}

.calf-sex {
  font-weight: 700;
}

.event-notes {
  font-size: 0.8125rem;
  color: var(--text-secondary);
  margin: 0;
  line-height: 1.45;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

/* ── Footer ─────────────────────────────────── */
.card-footer {
  display: flex;
  justify-content: flex-end;
  gap: 4px;
  margin-top: auto; /* pin actions to the bottom so cards in a row line up */
  padding-top: 10px;
  border-top: 1px solid var(--border);
}

/* Global .btn-icon (style.css), sized down and muted for the card footer */
.card-footer .btn-icon {
  width: 36px;
  height: 36px;
  border-radius: 8px;
  color: var(--text-secondary);
}

.btn-edit:hover {
  color: var(--primary);
  background: color-mix(in srgb, var(--primary) 10%, transparent);
}

.btn-delete:hover {
  color: var(--danger);
  background: color-mix(in srgb, var(--danger) 10%, transparent);
}

.card-footer .btn-icon:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 1px;
}

/* ── Compact mode (per-cow lists) ───────────── */
.breeding-event-card.compact {
  padding: 12px 14px 12px 16px;
  gap: 10px;
}

.breeding-event-card.compact .event-avatar {
  width: 36px;
  height: 36px;
}

.breeding-event-card.compact .card-footer {
  padding-top: 6px;
}
</style>
