// The life phase rule has a SQL copy (lifePhaseSql) used for list filters and
// the milk list. This test runs it on real rows and compares every answer with
// computeLifePhase(), so the two copies cannot drift apart.
const { randomUUID } = require('crypto')
const db = require('../config/database')
const { seedUsers, DEFAULT_FARM_ID } = require('./helpers/setup')
const { lifePhaseSql } = require('../helpers/inMilk')
const { computeLifePhase } = require('../helpers/lifePhase')

const dob = (months) => new Date(Date.now() - months * 30.44 * 864e5).toISOString().slice(0, 10)

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
})

afterAll(() => db.destroy())

describe('life phase: SQL copy matches computeLifePhase()', () => {
  it('gives the same phase for every sex, age, breed and species', async () => {
    const now = new Date().toISOString()
    const prefix = `LPSQL-${randomUUID().slice(0, 6)}`
    const species = await db('species').whereIn('code', ['cattle', 'sheep']).select('id', 'code')
    const breedIds = []
    for (const sp of species) {
      const id = randomUUID()
      breedIds.push(id)
      await db('breed_types').insert({
        id,
        farm_id: DEFAULT_FARM_ID,
        code: `${prefix}_${sp.code}`.toLowerCase(),
        name: `${prefix} ${sp.code}`,
        species_id: sp.id,
        calf_max_months: 4,
        heifer_min_months: 14,
        young_bull_min_months: 12,
        is_active: true,
        sort_order: 0,
        created_at: now,
        updated_at: now,
      })
    }

    const rows = []
    for (const sp of species)
      for (const breedId of [null, breedIds[species.indexOf(sp)]])
        for (const sex of ['female', 'male'])
          for (const months of [3, 5, 10, 13, 15, 16, 30, null])
            for (const status of ['active', 'pregnant'])
              rows.push({
                id: randomUUID(),
                farm_id: DEFAULT_FARM_ID,
                tag_number: `${prefix}-${rows.length}`,
                sex,
                status,
                dob: months == null ? null : dob(months),
                breed_type_id: breedId,
                species_id: sp.id,
                created_at: now,
                updated_at: now,
              })
    await db('animals').insert(rows)

    const result = await db('animals as c')
      .leftJoin('breed_types as bt', 'c.breed_type_id', 'bt.id')
      .leftJoin('species as sp', 'c.species_id', 'sp.id')
      .where('c.tag_number', 'like', `${prefix}-%`)
      .select(
        'c.sex',
        'c.status',
        'c.dob',
        'c.life_phase_override',
        'c.breed_type_id',
        'bt.calf_max_months',
        'bt.heifer_min_months',
        'bt.young_bull_min_months',
        'sp.code as species_code',
        db.raw(`(${lifePhaseSql()}) as phase`)
      )

    expect(result).toHaveLength(rows.length)
    const mismatches = result
      .map((r) => ({
        r,
        js: computeLifePhase(r, r.breed_type_id ? r : null, r.species_code),
      }))
      .filter(({ r, js }) => js !== r.phase)
      .map(
        ({ r, js }) =>
          `${r.species_code} ${r.sex} ${r.status} dob=${r.dob} breed=${!!r.breed_type_id}: js=${js} sql=${r.phase}`
      )
    expect(mismatches).toEqual([])
  })
})
