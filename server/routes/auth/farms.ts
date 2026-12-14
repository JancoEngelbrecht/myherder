// @ts-nocheck
const express = require('express')
const db = require('../../config/database')
const authenticate = require('../../middleware/auth')
const { logAudit } = require('../../services/auditService')
const { enrichWithSpecies, buildUserResponse, issueFullToken } = require('./helpers')

const router = express.Router()

// ── GET /api/auth/my-farms — list farms the current user is assigned to ──

router.get('/my-farms', authenticate, async (req, res, next) => {
  try {
    const currentFarmId = req.user.farm_id

    // Super-admin without farm context cannot use the farm switcher
    if (!currentFarmId) return res.json([])

    // Determine which farm group the current farm belongs to
    const currentMembership = await db('farm_group_members').where('farm_id', currentFarmId).first()

    // If the current farm is not in any group, no switching is allowed
    if (!currentMembership) return res.json([])

    // Get all farm_ids in the same group
    const groupMembers = await db('farm_group_members').where(
      'farm_group_id',
      currentMembership.farm_group_id
    )
    const groupFarmIds = groupMembers.map((m) => m.farm_id)

    // Find active user accounts for this username on farms within the group
    const users = await db('users')
      .where('username', req.user.username)
      .where('is_active', true)
      .whereNull('deleted_at')
      .whereNot('role', 'super_admin')
      .whereIn('farm_id', groupFarmIds)
      .select('farm_id')

    if (users.length === 0) return res.json([])

    const farmIds = users.map((u) => u.farm_id).filter(Boolean)

    const farms = await db('farms')
      .whereIn('farms.id', farmIds)
      .where('farms.is_active', true)
      .leftJoin('farm_species as fs', 'farms.id', 'fs.farm_id')
      .leftJoin('species as sp', 'fs.species_id', 'sp.id')
      .select(
        'farms.id',
        'farms.name',
        'farms.code',
        'sp.id as species_id',
        'sp.code as species_code',
        'sp.name as species_name'
      )
      .orderBy('farms.name')

    res.json(
      farms.map((f) => ({
        id: f.id,
        name: f.name,
        code: f.code,
        species: f.species_id
          ? { id: f.species_id, code: f.species_code, name: f.species_name }
          : null,
      }))
    )
  } catch (err) {
    next(err)
  }
})

// ── POST /api/auth/switch-farm/:farmId — switch to another assigned farm ──

router.post('/switch-farm/:farmId', authenticate, async (req, res, next) => {
  try {
    const targetFarmId = req.params.farmId
    const sourceFarmId = req.user.farm_id

    // Verify both farms are in the same farm group (DB-authoritative, cannot be spoofed)
    const [sourceMembership, targetMembership] = await Promise.all([
      db('farm_group_members').where('farm_id', sourceFarmId).first(),
      db('farm_group_members').where('farm_id', targetFarmId).first(),
    ])

    if (
      !sourceMembership ||
      !targetMembership ||
      sourceMembership.farm_group_id !== targetMembership.farm_group_id
    ) {
      return res.status(403).json({ error: 'Farms are not in the same group' })
    }

    // Verify user has an account on the target farm (same username)
    const targetUser = await db('users')
      .where({ farm_id: targetFarmId, username: req.user.username, is_active: true })
      .whereNull('deleted_at')
      .first()

    if (!targetUser) {
      return res.status(403).json({ error: 'You are not assigned to this farm' })
    }

    const farm = await db('farms').where({ id: targetFarmId, is_active: true }).first()
    if (!farm) {
      return res.status(404).json({ error: 'Farm not found or inactive' })
    }

    await enrichWithSpecies(targetUser)
    const userPayload = buildUserResponse(targetUser)
    const loginType = req.user.login_type || 'password'
    const token = issueFullToken(userPayload, loginType, !!req.user.remember_me)

    // Audit log the farm switch (best-effort — won't block the response)
    await logAudit({
      farmId: targetFarmId,
      userId: req.user.id,
      action: 'switch_farm',
      entityType: 'farm',
      entityId: targetFarmId,
      oldValues: { from_farm_id: sourceFarmId },
      newValues: { to_farm_id: targetFarmId },
    })

    res.json({ token, user: userPayload, farm: { id: farm.id, name: farm.name, code: farm.code } })
  } catch (err) {
    next(err)
  }
})

module.exports = router
