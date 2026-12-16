// Guard rail for Phase 19.5 (unified write path): every insert/update/delete
// of a farm record goes through server/services/writes/*, so REST routes and
// /api/sync/push apply exactly the same rules. A route or service that writes
// one of these tables directly re-creates the second write path this phase
// removed — move the write into the entity's write service instead.
import fs from 'fs'
import path from 'path'

const SERVER_DIR = path.join(__dirname, '..')

const DOMAIN_TABLES = new Set([
  'animals',
  'milk_records',
  'treatments',
  'treatment_medications',
  'health_issues',
  'health_issue_comments',
  'breeding_events',
  'medications',
  'breed_types',
  'breeding_alert_mutes',
  'issue_type_definitions',
  'sync_tombstones',
])

// Whole-farm lifecycle code, not record writes:
//   farms.ts           hard delete removes every row of a farm in one transaction
//   farmSeedService.ts seeds default breed/issue types + medications for a farm
const ALLOWED = new Set(['routes/farms.ts', 'services/farmSeedService.ts'])

// db('table') … .insert( / .update( / .del( / .delete( within one query chain
const WRITE_PATTERN =
  /\b\w+\(\s*['"](\w+)['"]\s*\)((?:(?!\b(?:db|trx|qb|knex)\().){0,400}?)\.(insert|update|del|delete)\(/gs

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(full)
    return /\.(ts|js)$/.test(entry.name) ? [full] : []
  })
}

function directWrites(): string[] {
  const files = [
    ...sourceFiles(path.join(SERVER_DIR, 'routes')),
    ...sourceFiles(path.join(SERVER_DIR, 'services')).filter(
      (f) => !f.includes(`${path.sep}writes${path.sep}`)
    ),
  ]
  const found: string[] = []
  for (const file of files) {
    const rel = path.relative(SERVER_DIR, file).split(path.sep).join('/')
    if (ALLOWED.has(rel)) continue
    const source = fs.readFileSync(file, 'utf8')
    for (const match of source.matchAll(WRITE_PATTERN)) {
      if (!DOMAIN_TABLES.has(match[1])) continue
      const line = source.slice(0, match.index).split('\n').length
      found.push(`${rel}:${line} ${match[3]} on ${match[1]}`)
    }
  }
  return found
}

describe('architecture — single write path', () => {
  it('routes and services write farm records only through services/writes', () => {
    expect(directWrites()).toEqual([])
  })

  it('detects a direct write (pattern self-check)', () => {
    const sample = "await db('milk_records').where({ id }).update({ litres: 3 })"
    const match = [...sample.matchAll(WRITE_PATTERN)][0]
    expect(match?.[1]).toBe('milk_records')
    expect(match?.[3]).toBe('update')
  })
})
