import { createHash } from 'crypto'
const jwt = require('jsonwebtoken')
const { jwtSecret } = require('../../config/env')
const { ADMIN_ID, WORKER_ID, DEFAULT_FARM_ID } = require('./setup')

// Generate a Bearer token for the admin user (matches ADMIN_ID seeded by seedUsers)
function adminToken() {
  const payload = {
    id: ADMIN_ID,
    farm_id: DEFAULT_FARM_ID,
    username: 'test_admin',
    full_name: 'Test Admin',
    role: 'admin',
    permissions: [],
    language: 'en',
    token_version: 0,
  }
  return `Bearer ${jwt.sign(payload, jwtSecret, { expiresIn: '1h' })}`
}

// Generate a Bearer token for the worker user (matches WORKER_ID seeded by seedUsers)
function workerToken() {
  const payload = {
    id: WORKER_ID,
    farm_id: DEFAULT_FARM_ID,
    username: 'test_worker',
    full_name: 'Test Worker',
    role: 'worker',
    permissions: [
      'can_manage_animals',
      'can_manage_medications',
      'can_record_milk',
      'can_log_issues',
      'can_log_treatments',
      'can_log_breeding',
      'can_view_analytics',
    ],
    language: 'en',
    token_version: 0,
  }
  return `Bearer ${jwt.sign(payload, jwtSecret, { expiresIn: '1h' })}`
}

const SUPER_ADMIN_ID = 'cccccccc-cccc-4ccc-cccc-cccccccccccc'

// Generate a Bearer token for a super-admin user (no farm context)
function superAdminToken() {
  const payload = {
    id: SUPER_ADMIN_ID,
    farm_id: null,
    username: 'super_admin',
    full_name: 'Super Admin',
    role: 'super_admin',
    permissions: [],
    language: 'en',
    token_version: 0,
  }
  return `Bearer ${jwt.sign(payload, jwtSecret, { expiresIn: '1h' })}`
}

/**
 * The user id of the test worker that has exactly these permissions. The server
 * reads permissions from the user row on every request (Phase 27), so each
 * permission set gets its own worker row; use this id to make that worker the owner.
 */
function workerIdFor(permissions: string[] = []): string {
  const hex = createHash('sha256')
    .update([...permissions].sort().join(','))
    .digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

// Bearer token for a worker with specific permissions only (its row is created on first use)
async function workerTokenWith(permissions: string[] = []): Promise<string> {
  const db = require('../../config/database')
  const id = workerIdFor(permissions)
  const username = `test_worker_${id.slice(0, 8)}`
  await db('users')
    .insert({
      id,
      farm_id: DEFAULT_FARM_ID,
      username,
      full_name: 'Test Worker',
      role: 'worker',
      permissions: JSON.stringify(permissions),
      language: 'en',
      is_active: true,
      failed_attempts: 0,
    })
    .onConflict('id')
    .ignore()
  const payload = {
    id,
    farm_id: DEFAULT_FARM_ID,
    username,
    full_name: 'Test Worker',
    role: 'worker',
    permissions,
    language: 'en',
    token_version: 0,
  }
  return `Bearer ${jwt.sign(payload, jwtSecret, { expiresIn: '1h' })}`
}

module.exports = {
  adminToken,
  workerToken,
  workerTokenWith,
  workerIdFor,
  superAdminToken,
  SUPER_ADMIN_ID,
}
