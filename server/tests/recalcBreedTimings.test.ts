// Phase 25 one-off: move open cycles' dates for a breed change saved before Phase 25
const { randomUUID } = require('crypto')
const db = require('../config/database')
const { seedUsers, DEFAULT_FARM_ID } = require('./helpers/setup')
const { calcDates } = require('../helpers/breedingCalc')
const { runRecalc, digestOf } = require('../scripts/recalcBreedTimings')

beforeAll(async () => {
  await db.migrate.latest()
  await seedUsers(db)
})

afterAll(() => db.destroy())

const DAY = 86400_000
const at = (n: number) => new Date(Date.now() + n * DAY).toISOString()

let farmCode: string
let breedId: string
let aiId: string
let handId: string
let eventDate: string

beforeAll(async () => {
  farmCode = (await db('farms').where({ id: DEFAULT_FARM_ID }).first()).code
  breedId = randomUUID()
  // The breed as it is now: preg check 60, dry-off 45 (saved before Phase 25)
  await db('breed_types').insert({
    id: breedId,
    farm_id: DEFAULT_FARM_ID,
    code: 'oneoff_ayr',
    name: 'One-off Ayrshire',
    heat_cycle_days: 21,
    gestation_days: 279,
    preg_check_days: 60,
    voluntary_waiting_days: 45,
    dry_off_days: 45,
    calf_max_months: 6,
    heifer_min_months: 15,
    young_bull_min_months: 15,
    is_active: true,
    sort_order: 0,
  })
  // Two cows served while the breed still had 35 / 60: dates made with those
  const old = { heat_cycle_days: 21, gestation_days: 279, preg_check_days: 35, dry_off_days: 60 }
  eventDate = at(-10)
  const ids = []
  for (const tag of ['OO-1', 'OO-2']) {
    const animalId = randomUUID()
    await db('animals').insert({
      id: animalId,
      farm_id: DEFAULT_FARM_ID,
      tag_number: tag,
      sex: 'female',
      status: 'active',
      breed_type_id: breedId,
    })
    const id = randomUUID()
    await db('breeding_events').insert({
      id,
      farm_id: DEFAULT_FARM_ID,
      animal_id: animalId,
      event_type: 'ai_insemination',
      event_date: eventDate,
      ...calcDates('ai_insemination', eventDate, old),
      created_at: eventDate,
      updated_at: eventDate,
    })
    ids.push(id)
  }
  ;[aiId, handId] = ids
  // OO-2's preg check was typed by hand
  await db('breeding_events').where({ id: handId }).update({ expected_preg_check: '2030-02-02' })
})

const opts = () => ({
  farmCode,
  breedCode: 'oneoff_ayr',
  old: { preg_check_days: 35, dry_off_days: 60 },
})

describe('recalcBreedTimings one-off', () => {
  it('dry run lists the changes and the kept dates, writes nothing', async () => {
    const before = await db('breeding_events').where({ id: aiId }).first()
    const plan = await runRecalc(db, opts(), true)
    expect(plan.changed).toBe(2)
    const mine = plan.events.find((e) => e.id === aiId)
    expect(Object.keys(mine.changes).sort()).toEqual(['expected_dry_off', 'expected_preg_check'])
    expect(plan.kept.expected_preg_check).toBe(1)
    expect(digestOf(plan.events)).toMatch(/^[0-9a-f]{12}$/)
    const after = await db('breeding_events').where({ id: aiId }).first()
    expect(after).toEqual(before)
  })

  it('apply moves the dates the old timings made, keeps the typed one', async () => {
    const done = await runRecalc(db, opts(), false)
    expect(done.changed).toBe(2)
    const now = calcDates('ai_insemination', eventDate, {
      heat_cycle_days: 21,
      gestation_days: 279,
      preg_check_days: 60,
      dry_off_days: 45,
    })
    const ai = await db('breeding_events').where({ id: aiId }).first()
    expect(ai.expected_preg_check).toBe(now.expected_preg_check)
    expect(ai.expected_dry_off).toBe(now.expected_dry_off)
    const hand = await db('breeding_events').where({ id: handId }).first()
    expect(hand.expected_preg_check).toBe('2030-02-02')
    expect(hand.expected_dry_off).toBe(now.expected_dry_off)
    const audit = await db('audit_log').where({ entity_id: aiId, action: 'update' }).first()
    expect(audit.user_id).toBeNull()
  })

  it('a second run changes nothing', async () => {
    const again = await runRecalc(db, opts(), false)
    expect(again.changed).toBe(0)
  })

  it('refuses an --old that is not a timing', async () => {
    await expect(runRecalc(db, { ...opts(), old: { name: 1 } }, true)).rejects.toThrow('--old')
  })
})
