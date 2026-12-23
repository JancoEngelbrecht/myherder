// ── Health issues: the only write path (REST + sync) ─────────────
import { randomUUID } from 'crypto'
const Joi = require('joi')
const { DomainError, validate } = require('./context')
const { assertAllowed, assertOwnerOrAdmin } = require('./policy')
const {
  findAnimal,
  findInFarm,
  findExistingForCreate,
  assertNotStale,
  changedFields,
} = require('./lookups')
const { decodeJson, encodeJson } = require('./jsonColumns')
const { recordTombstone } = require('./tombstones')
const { audit } = require('./audit')
const treatmentWrites = require('./treatments')
import type { WriteContext } from './context'

export const entityType = 'healthIssues'
export const table = 'health_issues'
export const softDelete = false
export const jsonColumns = ['issue_types', 'affected_teats'] as const
export const readPermission = 'can_log_issues'

const PERMISSION = 'can_log_issues'
const AUDIT_TYPE = 'health_issue'
const TEAT_POSITIONS = ['front_left', 'front_right', 'rear_left', 'rear_right']
const STATUSES = ['open', 'treating', 'resolved']

export const createSchema = Joi.object({
  id: Joi.string().uuid(),
  animal_id: Joi.string().uuid().required(),
  issue_types: Joi.array().items(Joi.string().min(1).max(50)).min(1).required(),
  severity: Joi.string().valid('low', 'medium', 'high').default('medium'),
  affected_teats: Joi.array()
    .items(Joi.string().valid(...TEAT_POSITIONS))
    .allow(null),
  description: Joi.string().max(2000).allow('', null),
  observed_at: Joi.string().isoDate().required(),
  // An issue created and resolved while offline arrives as one create
  status: Joi.string()
    .valid(...STATUSES)
    .default('open'),
})

export const statusSchema = Joi.object({
  status: Joi.string()
    .valid(...STATUSES)
    .required(),
})

/** Fields an edit may change (Phase 28). The animal stays locked; status has its own rule. */
export const editSchema = Joi.object({
  issue_types: Joi.array().items(Joi.string().min(1).max(50)).min(1),
  severity: Joi.string().valid('low', 'medium', 'high'),
  affected_teats: Joi.array()
    .items(Joi.string().valid(...TEAT_POSITIONS))
    .allow(null),
  description: Joi.string().max(2000).allow('', null),
  observed_at: Joi.string().isoDate(),
  status: Joi.string().valid(...STATUSES),
})

/** Same codec as pull/REST responses: JSON text → arrays. */
export function parseRow<T>(row: T): T {
  return decodeJson(row, jsonColumns, { issue_types: [], affected_teats: [] })
}

export async function create(ctx: WriteContext, input: Record<string, unknown>) {
  assertAllowed(ctx, { permission: PERMISSION })
  const value = validate(createSchema, decodeJson({ ...input }, jsonColumns))

  const existing = await findExistingForCreate(ctx, table, value.id, 'reported_by')
  if (existing) return { created: false, row: parseRow(existing) }

  await findAnimal(ctx, value.animal_id)

  const now = new Date().toISOString()
  const row = {
    id: value.id || randomUUID(),
    farm_id: ctx.farmId,
    animal_id: value.animal_id,
    reported_by: ctx.user.id,
    issue_types: encodeJson(value.issue_types),
    severity: value.severity,
    affected_teats: value.affected_teats?.length ? encodeJson(value.affected_teats) : null,
    description: value.description || null,
    observed_at: value.observed_at,
    status: value.status,
    resolved_at: value.status === 'resolved' ? now : null,
    created_at: now,
    updated_at: now,
  }
  await ctx.trx(table).insert(row)
  await audit(ctx, 'create', AUDIT_TYPE, row.id, { newValues: row })
  return { created: true, row: parseRow({ ...row }) }
}

/**
 * Status change (anyone with the permission) and, from Phase 28, an edit of the
 * issue's fields (admin or whoever reported it). The animal can't be changed.
 */
export async function update(
  ctx: WriteContext,
  id: string,
  patch: Record<string, unknown>,
  options: { baseUpdatedAt?: string | null } = {}
) {
  assertAllowed(ctx, { permission: PERMISSION })
  const existing = await findInFarm(ctx, table, id, 'Health issue not found')
  assertNotStale(existing, options.baseUpdatedAt)
  const current = parseRow({ ...existing })

  const incoming = decodeJson({ ...patch }, jsonColumns)
  if (incoming.animal_id !== undefined && incoming.animal_id !== existing.animal_id) {
    throw new DomainError(400, 'The animal of a health issue cannot be changed', {
      code: 'ANIMAL_LOCKED',
      body: { code: 'ANIMAL_LOCKED' },
    })
  }
  delete incoming.animal_id
  delete incoming.id
  // Unchanged fields of a cached full record are ignored, never re-validated
  const value = validate(editSchema, changedFields(current, incoming), { partial: true })
  const changes = changedFields(current, value)
  if (!Object.keys(changes).length) return current

  const { status, ...fields } = changes
  if (Object.keys(fields).length) assertOwnerOrAdmin(ctx, existing, 'reported_by')

  const now = new Date().toISOString()
  const updates: Record<string, unknown> = { ...fields, updated_at: now }
  for (const col of jsonColumns) {
    if (col in updates) updates[col] = encodeJson(updates[col])
  }
  if (status) {
    updates.status = status
    if (status === 'resolved' && !existing.resolved_at) updates.resolved_at = now
  }

  await ctx.trx(table).where({ id }).where('farm_id', ctx.farmId).update(updates)
  if (status) {
    await audit(ctx, 'status_change', AUDIT_TYPE, id, {
      oldValues: { status: existing.status },
      newValues: { status },
    })
  }
  if (Object.keys(fields).length) {
    const before = Object.fromEntries(Object.keys(fields).map((k) => [k, current[k]]))
    await audit(ctx, 'update', AUDIT_TYPE, id, { oldValues: before, newValues: fields })
  }
  return parseRow({ ...existing, ...updates })
}

export async function remove(ctx: WriteContext, id: string) {
  assertAllowed(ctx, { adminOnly: true })
  const existing = await findInFarm(ctx, table, id, 'Health issue not found')

  // Phase 28: the issue's treatments go with it (each with its own tombstone + audit)
  const linked = await ctx
    .trx('treatments')
    .where('farm_id', ctx.farmId)
    .where('health_issue_id', id)
    .orderBy('id')
    .pluck('id')
  for (const treatmentId of linked) await treatmentWrites.remove(ctx, treatmentId)

  await ctx.trx('health_issue_comments').where({ health_issue_id: id }).delete()
  await ctx.trx(table).where({ id }).where('farm_id', ctx.farmId).delete()
  await recordTombstone(ctx, entityType, id)
  await audit(ctx, 'delete', AUDIT_TYPE, id, {
    oldValues: linked.length ? { ...existing, _deleted_treatments: linked } : existing,
  })
}

// ── Comments (online only — not part of the sync model) ──

export const commentSchema = Joi.object({
  comment: Joi.string().min(1).max(2000).required(),
})

export async function addComment(ctx: WriteContext, issueId: string, input: unknown) {
  assertAllowed(ctx, { permission: PERMISSION })
  const value = validate(commentSchema, input)
  await findInFarm(ctx, table, issueId, 'Health issue not found')
  const now = new Date().toISOString()
  const row = {
    id: randomUUID(),
    farm_id: ctx.farmId,
    health_issue_id: issueId,
    user_id: ctx.user.id,
    comment: value.comment,
    created_at: now,
    updated_at: now,
  }
  await ctx.trx('health_issue_comments').insert(row)
  return row
}

export async function removeComment(ctx: WriteContext, issueId: string, commentId: string) {
  assertAllowed(ctx, { adminOnly: true })
  const existing = await ctx
    .trx('health_issue_comments')
    .where({ id: commentId, health_issue_id: issueId })
    .where('farm_id', ctx.farmId)
    .first()
  if (!existing) throw new DomainError(404, 'Comment not found')
  await ctx
    .trx('health_issue_comments')
    .where({ id: commentId })
    .where('farm_id', ctx.farmId)
    .delete()
}

module.exports = {
  entityType,
  table,
  softDelete,
  jsonColumns,
  readPermission,
  createSchema,
  statusSchema,
  editSchema,
  parseRow,
  create,
  update,
  remove,
  commentSchema,
  addComment,
  removeComment,
}
