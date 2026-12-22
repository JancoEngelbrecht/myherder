// ── Shared write logic for admin-managed reference types with a code slug ──
// (breed types, issue types). `code` is generated from the name on create and
// is immutable afterwards; delete is blocked while records still use the type.
import { randomUUID } from 'crypto'
const { DomainError, validate } = require('./context')
const { assertAllowed } = require('./policy')
const { findInFarm, findExistingForCreate, assertNotStale, changedFields } = require('./lookups')
const { recordTombstone } = require('./tombstones')
const { audit } = require('./audit')
const { toCode } = require('../../helpers/constants')
import type { WriteContext } from './context'

interface CodedReferenceConfig {
  entityType: string
  table: string
  auditType: string
  /** Human label used in messages, e.g. 'Breed type'. */
  label: string
  schema: any
  /** Fill derived fields before insert (e.g. species_id). */
  prepareCreate?: (ctx: WriteContext, value: Record<string, any>) => Promise<void>
  /**
   * Runs in the update's transaction after the row changed (e.g. breed timings move
   * open cycles' dates). Its result is added to the REST answer only.
   */
  afterUpdate?: (
    ctx: WriteContext,
    before: Record<string, any>,
    after: Record<string, any>
  ) => Promise<Record<string, unknown> | void>
  /** Returns a 409 message when the type is still in use, else null. */
  inUseMessage: (ctx: WriteContext, existing: Record<string, any>) => Promise<string | null>
}

export function codedReferenceService(config: CodedReferenceConfig) {
  const { entityType, table, auditType, label, schema } = config
  const notFound = `${label} not found`

  async function create(ctx: WriteContext, input: Record<string, unknown>) {
    assertAllowed(ctx, { adminOnly: true })
    const value = validate(schema, input)
    const existing = await findExistingForCreate(ctx, table, value.id)
    if (existing) return { created: false, row: existing }

    const code = toCode(value.name)
    if (!code) throw new DomainError(400, 'Name produces an empty code')
    const clash = await ctx.trx(table).where({ code }).where('farm_id', ctx.farmId).first()
    if (clash) throw new DomainError(409, `${label} with code "${code}" already exists`)

    if (config.prepareCreate) await config.prepareCreate(ctx, value)
    const now = new Date().toISOString()
    const row = {
      ...value,
      id: value.id || randomUUID(),
      farm_id: ctx.farmId,
      code,
      created_at: now,
      updated_at: now,
    }
    await ctx.trx(table).insert(row)
    await audit(ctx, 'create', auditType, row.id, { newValues: row })
    return { created: true, row }
  }

  async function update(
    ctx: WriteContext,
    id: string,
    patch: Record<string, unknown>,
    options: { baseUpdatedAt?: string | null } = {}
  ) {
    assertAllowed(ctx, { adminOnly: true })
    const existing = await findInFarm(ctx, table, id, notFound)
    assertNotStale(existing, options.baseUpdatedAt)

    // `code` is not in the schema, so stripUnknown keeps it immutable
    // Validate only what changed — unchanged fields from a cached full record
    // (e.g. a MySQL date re-serialised as ISO) must not fail validation
    const value = validate(schema, changedFields(existing, patch), { partial: true })
    delete value.id
    const changes = changedFields(existing, value)
    if (!Object.keys(changes).length) return existing

    const updates = { ...changes, updated_at: new Date().toISOString() }
    await ctx.trx(table).where({ id }).where('farm_id', ctx.farmId).update(updates)
    const updated = await ctx.trx(table).where({ id }).where('farm_id', ctx.farmId).first()
    await audit(ctx, 'update', auditType, id, { oldValues: existing, newValues: updated })
    const extra = config.afterUpdate ? await config.afterUpdate(ctx, existing, updated) : undefined
    // The sync push stores the row on the device: only REST gets the extra fields
    return extra && ctx.source === 'rest' ? { ...updated, ...extra } : updated
  }

  async function remove(ctx: WriteContext, id: string) {
    assertAllowed(ctx, { adminOnly: true })
    const existing = await findInFarm(ctx, table, id, notFound)
    const inUse = await config.inUseMessage(ctx, existing)
    if (inUse) throw new DomainError(409, inUse)
    await ctx.trx(table).where({ id }).where('farm_id', ctx.farmId).delete()
    await recordTombstone(ctx, entityType, id)
    await audit(ctx, 'delete', auditType, id, { oldValues: existing })
  }

  return {
    entityType,
    table,
    softDelete: false,
    jsonColumns: [] as string[],
    readPermission: null as string | null,
    schema,
    create,
    update,
    remove,
  }
}

module.exports = { codedReferenceService }
