// The cron script itself: a missing VAPID setup must be a visible failure.
const { spawnSync } = require('child_process')
const path = require('path')

const ROOT = path.join(__dirname, '..', '..')

function runCron(args: string[], env: Record<string, string>) {
  return spawnSync(
    process.execPath,
    [
      path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
      'server/cron/breedingAlerts.ts',
      ...args,
    ],
    { cwd: ROOT, encoding: 'utf8', env: { ...process.env, NODE_ENV: 'development', ...env } }
  )
}

describe('breeding alerts cron script', () => {
  it('exits non-zero and says why when the VAPID keys are missing', () => {
    const res = runCron([], { VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '', VAPID_SUBJECT: '' })
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('VAPID_PUBLIC_KEY')
  })
})
