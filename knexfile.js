require('dotenv').config(process.env.NODE_ENV === 'test' ? { quiet: true } : undefined)

// `npm run test:mysql` runs the suite against a real MariaDB/MySQL (same engine
// and sql_mode as production) instead of in-memory SQLite. See scripts/test-mysql.sh.
const mysqlTest = process.env.TEST_DB_HOST && {
  client: 'mysql2',
  connection: {
    host: process.env.TEST_DB_HOST,
    port: Number(process.env.TEST_DB_PORT || 3306),
    user: process.env.TEST_DB_USER || 'root',
    password: process.env.TEST_DB_PASSWORD,
    database: process.env.TEST_DB_NAME,
    charset: 'utf8mb4',
    dateStrings: ['DATE'], // same as production
  },
  migrations: { directory: './server/migrations' },
}

module.exports = {
  test: mysqlTest || {
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    migrations: { directory: './server/migrations' },
    pool: {
      afterCreate: (conn, cb) => {
        conn.pragma('foreign_keys = ON')
        cb(null, conn)
      },
    },
  },

  development: {
    client: 'better-sqlite3',
    connection: {
      filename: process.env.DB_PATH || './dev.sqlite3',
    },
    useNullAsDefault: true,
    migrations: {
      directory: './server/migrations',
    },
    seeds: {
      directory: './server/seeds',
    },
    pool: {
      afterCreate: (conn, cb) => {
        conn.pragma('foreign_keys = ON')
        cb(null, conn)
      },
    },
  },

  production: {
    client: 'mysql2',
    connection: {
      host: process.env.DB_HOST,
      port: process.env.DB_PORT || 3306,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
      charset: 'utf8mb4',
      // DATE columns (recording_date, dob, …) come back as 'YYYY-MM-DD' strings,
      // as on SQLite — not JS Dates serialised to '…T00:00:00.000Z', which the
      // phone's offline lookups (e.g. milk by recording_date) never match.
      dateStrings: ['DATE'],
    },
    // Dashboard load fires 6 parallel analytics queries; with 10 concurrent users
    // across farms, max:5 causes queue-up. VitalHost MySQL allows >50 concurrent
    // connections, so 15 is a safe ceiling with comfortable headroom.
    pool: { min: 0, max: 15 },
    migrations: {
      directory: './server/migrations',
    },
    seeds: {
      directory: './server/seeds/production',
    },
  },
}
