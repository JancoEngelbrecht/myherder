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

  it('failOnErrors sets a non-zero exit code only when a farm failed', () => {
    const { failOnErrors } = require('../cron/breedingAlerts')
    const before = process.exitCode
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    try {
      process.exitCode = undefined
      failOnErrors({ errors: 0 })
      expect(process.exitCode).toBeUndefined()
      failOnErrors({ errors: 2 })
      expect(process.exitCode).toBe(1)
    } finally {
      process.exitCode = before
      errorSpy.mockRestore()
    }
  })
})
