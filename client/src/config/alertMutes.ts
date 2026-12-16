import { v5 as uuidv5 } from 'uuid'

/**
 * Breeding alert types that can be muted per animal. Mirrors ALERT_TYPES in
 * server/services/breedingDueService.ts.
 */
export const ALERT_TYPES = [
  'heat',
  'preg_check',
  'dry_off',
  'calving',
  'overdue',
  'heifer_ready',
] as const
export type AlertType = (typeof ALERT_TYPES)[number]

/** Namespace of mute ids: same as MUTE_NS in server/helpers/constants.ts (server test checks). */
const MUTE_NS = '6f1d5a52-3c1e-4b7a-9d2f-8a4c0e7b1d93'

/**
 * Deterministic id of a mute: two phones muting the same animal + alert type
 * offline create the same row. Mirrors muteId in
 * server/services/writes/breedingAlertMutes.ts (MUTE_NS in server/helpers/constants.ts).
 */
export const muteId = (animalId: string, alertType: string): string =>
  uuidv5(`${animalId}:${alertType}`, MUTE_NS)
