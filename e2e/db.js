// MariaDB of the test stack, read (and seeded) straight from the host.
const path = require('path')
const mysql = require(path.join(__dirname, '..', 'node_modules', 'mysql2', 'promise'))

async function connect(port) {
  const conn = await mysql.createConnection({
    host: '127.0.0.1',
    port,
    user: 'root',
    password: 'e2e',
    database: 'mh_e2e',
    charset: 'utf8mb4',
    dateStrings: ['DATE'],
  })
  return {
    rows: async (sql, params) => (await conn.query(sql, params))[0],
    close: () => conn.end(),
  }
}

async function waitForDb(port, tries = 90) {
  for (let i = 0; i < tries; i++) {
    try {
      const db = await connect(port)
      await db.rows('select 1')
      return db
    } catch {
      await new Promise((r) => setTimeout(r, 1000))
    }
  }
  throw new Error('Timed out waiting for MariaDB')
}

module.exports = { waitForDb }
