// ── Issue types: the only write path (REST + sync) ───────────────
const Joi = require('joi')
const { codedReferenceService } = require('./codedReference')
import type { WriteContext } from './context'

export const schema = Joi.object({
  id: Joi.string().uuid(),
  name: Joi.string().max(100).required(),
  emoji: Joi.string().max(10).required(),
  requires_teat_selection: Joi.boolean().truthy(1).falsy(0).default(false),
  is_active: Joi.boolean().truthy(1).falsy(0).default(true),
  sort_order: Joi.number().integer().min(0).default(0),
})

module.exports = codedReferenceService({
  entityType: 'issueTypes',
  table: 'issue_type_definitions',
  auditType: 'issue_type',
  label: 'Issue type',
  schema,
  // Health issues reference types by code inside a JSON array column
  async inUseMessage(ctx: WriteContext, existing: Record<string, any>) {
    const escapedCode = existing.code.replace(/[_%]/g, '\\$&')
    const usage = await ctx
      .trx('health_issues')
      .where('farm_id', ctx.farmId)
      .whereRaw('issue_types LIKE ? ESCAPE ?', [`%"${escapedCode}"%`, '\\'])
      .count('* as count')
      .first()
    const count = Number(usage?.count ?? 0)
    return count > 0
      ? `Cannot delete: this type is used in ${count} health issue(s). Deactivate it instead.`
      : null
  },
})
