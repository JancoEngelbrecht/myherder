// ── Registry: sync entity type → write service ───────────────────
// One entry per synced entity. Sync push and pull both read from here, so a
// new entity only needs a service + a line in this map.

const animals = require('./animals')
const medications = require('./medications')
const treatments = require('./treatments')
const healthIssues = require('./healthIssues')
const milkRecords = require('./milkRecords')
const milkTakenOut = require('./milkTakenOut')
const breedingEvents = require('./breedingEvents')
const breedTypes = require('./breedTypes')
const issueTypes = require('./issueTypes')
const breedingAlertMutes = require('./breedingAlertMutes')

export interface EntityService {
  entityType: string
  table: string
  softDelete: boolean
  jsonColumns: readonly string[]
  /** Permission needed to pull this entity (null = reference data for everyone). */
  readPermission: string | null
  /** Every sync pull sends only rows with `column` in the last `days` days; the phone prunes older ones. */
  pullWindow?: { column: string; days: number }
  create: (ctx: any, input: Record<string, unknown>) => Promise<{ created: boolean; row: any }>
  update: (ctx: any, id: string, patch: Record<string, unknown>, options?: any) => Promise<any>
  remove: (ctx: any, id: string) => Promise<unknown>
}

/** Entities served by /api/sync/pull (and accepted by push). */
export const SYNC_ENTITIES: Record<string, EntityService> = {
  animals,
  medications,
  treatments,
  healthIssues,
  milkRecords,
  milkTakenOut,
  breedingEvents,
  breedTypes,
  issueTypes,
  breedingAlertMutes,
}

/** Push also accepts the legacy 'cows' alias from phones with old queued changes. */
export const PUSH_ENTITIES: Record<string, EntityService> = { ...SYNC_ENTITIES, cows: animals }

module.exports = { SYNC_ENTITIES, PUSH_ENTITIES }
