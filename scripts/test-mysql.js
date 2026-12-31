#!/usr/bin/env node
// Run backend test files against a real MariaDB/MySQL instead of in-memory SQLite.
// Each file gets a fresh, empty database (the tests assume a clean DB per file).
// Files run in parallel (TEST_CONCURRENCY, default 5), one database per worker.
//
//   TEST_DB_HOST=127.0.0.1 TEST_DB_PORT=33061 TEST_DB_PASSWORD=... \
//     node scripts/test-mysql.js [test-file-pattern ...]
//
// Local MariaDB matching production (11.4, non-strict sql_mode, UTC):
//   docker run -d --name mh-rehearsal -e MARIADB_ROOT_PASSWORD=rehearsal -p 33061:3306 \
//     mariadb:11.4 --sql-mode="NO_AUTO_CREATE_USER,NO_ENGINE_SUBSTITUTION"
// About 7x faster (data in RAM, no flush per commit; SQL behaviour unchanged), as CI runs it
// (.github/workflows/checks.yml): add `--tmpfs /var/lib/mysql:rw` before the image and
// `--innodb-flush-log-at-trx-commit=0 --innodb-doublewrite=0` after it.
// Includes the tests in subfolders (analytics/).
const { spawn } = require('child_process')
const fs = require('fs')
const path = require('path')
const mysql = require('mysql2/promise')

const DB_NAME = process.env.TEST_DB_NAME || 'mh_test'
const CONCURRENCY = Number(process.env.TEST_CONCURRENCY || 5)

async function recreateDatabase(name) {
  const conn = await mysql.createConnection({
    host: process.env.TEST_DB_HOST,
    port: Number(process.env.TEST_DB_PORT || 3306),
    user: process.env.TEST_DB_USER || 'root',
    password: process.env.TEST_DB_PASSWORD,
  })
  await conn.query(`DROP DATABASE IF EXISTS \`${name}\``)
  await conn.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4`)
  await conn.end()
}

function runJest(file, dbName) {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        require.resolve('jest/bin/jest'),
        '--runInBand',
        '--testTimeout=120000',
        path.join('server', 'tests', file),
      ],
      {
        env: { ...process.env, NODE_ENV: 'test', TEST_DB_NAME: dbName },
        cwd: path.join(__dirname, '..'),
      }
    )
    let output = ''
    child.stdout.on('data', (d) => (output += d))
    child.stderr.on('data', (d) => (output += d))
    child.on('close', (code) => resolve({ code, output }))
  })
}

async function main() {
  if (!process.env.TEST_DB_HOST) {
    console.error('Set TEST_DB_HOST (and TEST_DB_PORT / TEST_DB_PASSWORD) first.')
    process.exit(2)
  }
  const patterns = process.argv.slice(2)
  const testDir = path.join(__dirname, '..', 'server', 'tests')
  // Subfolders too (analytics/), as plain `npm test` runs them. Paths are relative to
  // server/tests with forward slashes; helpers/ only holds setup code, no tests.
  const files = fs
    .readdirSync(testDir, { recursive: true })
    .map((f) => String(f).split(path.sep).join('/'))
    .filter((f) => /\.test\.(ts|js)$/.test(f))
    .filter((f) => !patterns.length || patterns.some((p) => f.includes(p)))
    .sort()

  const failed = []
  const queue = [...files]
  async function worker(slot) {
    const dbName = `${DB_NAME}_${slot}`
    while (queue.length) {
      const file = queue.shift()
      await recreateDatabase(dbName)
      const { code, output } = await runJest(file, dbName)
      const summary = (output.match(/^Tests:.*$/m) || ['Tests: (no summary)'])[0]
      console.log(`${code === 0 ? 'PASS' : 'FAIL'}  ${file.padEnd(40)} ${summary}`)
      if (code !== 0) {
        failed.push(file)
        fs.writeFileSync(
          path.join(
            process.env.TEST_LOG_DIR || require('os').tmpdir(),
            `mysql-${file.replace(/\//g, '_')}.log`
          ),
          output
        )
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, files.length) }, (_, i) => worker(i))
  )
  console.log(`\n${files.length - failed.length}/${files.length} files passed on MySQL`)
  if (failed.length) {
    console.log(`Failed: ${failed.join(', ')}`)
    process.exitCode = 1
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
