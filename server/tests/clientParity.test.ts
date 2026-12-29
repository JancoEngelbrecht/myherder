// The client mirrors a few server rules (withdrawal dates, code slugs) for
// offline display. These tests keep the copies identical; the server remains
// the authority on save/sync.
const { calcWithdrawalDates: serverCalc } = require('../services/withdrawalService')
const { NON_MILKING_PHASES: serverPhases } = require('../helpers/lifePhase')
const {
  calcWithdrawalDates: clientCalc,
  NON_MILKING_PHASES: clientPhases,
} = require('../../client/src/utils/withdrawal')

const toIso = (d) => (d ? d.toISOString() : null)

describe('withdrawal rules: client copy matches server', () => {
  const cases = [
    [0, 0, 0, 0],
    [72, 0, 0, 7],
    [12, 2, 6, 1],
    [0, 3, 48, 0],
    [null, null, null, null],
  ]
  it.each(cases)('milk %ph + %pd, meat %ph + %pd', (mh, md, th, td) => {
    const date = '2026-12-01T08:30:00.000Z'
    const server = serverCalc(date, mh, md, th, td)
    const client = clientCalc(date, mh, md, th, td)
    expect(toIso(client.withdrawalEndMilk)).toBe(toIso(server.withdrawalEndMilk))
    expect(toIso(client.withdrawalEndMeat)).toBe(toIso(server.withdrawalEndMeat))
  })

  it('uses the same non-milking life phases', () => {
    expect([...clientPhases].sort()).toEqual([...serverPhases].sort())
  })
})

describe('milk sessions: client copy matches server', () => {
  it('same sessions, same order', () => {
    const { MILK_SESSIONS } = require('../helpers/milkSessions')
    const { DERIVED_SESSIONS } = require('../../client/src/utils/milkSession')
    expect([...DERIVED_SESSIONS]).toEqual(MILK_SESSIONS)
  })
})

describe('code slug: client copy matches server', () => {
  const { toCode: serverToCode } = require('../helpers/constants')
  const { toCode: clientToCode } = require('../../client/src/utils/code')

  it.each([
    'Pink Eye',
    '  Milk Fever!! ',
    'Bloat/Tympany (acute)',
    'Ñandú 2',
    'x'.repeat(80),
    '---',
  ])('%s', (name) => {
    expect(clientToCode(name)).toBe(serverToCode(name))
  })
})

// ── Life phase (Phase 20B): one case table for both mirrors ─────────────
describe('life phase: client copy matches server', () => {
  const { computeLifePhase: serverPhase } = require('../helpers/lifePhase')
  const { computeLifePhase: clientPhase } = require('../../client/src/utils/lifePhase')

  // species.config.life_phases as seeded by migration 035
  const CATTLE = {
    female: [
      { code: 'calf', maxMonths: 6 },
      { code: 'heifer', minMonths: 6 },
      { code: 'cow', minMonths: 15 },
    ],
    male: [
      { code: 'calf', maxMonths: 6 },
      { code: 'young_bull', minMonths: 6 },
      { code: 'bull', minMonths: 15 },
    ],
  }
  const SHEEP = {
    female: [
      { code: 'lamb', maxMonths: 6 },
      { code: 'ewe', minMonths: 6 },
    ],
    male: [
      { code: 'lamb', maxMonths: 6 },
      { code: 'ram', minMonths: 6 },
    ],
  }
  const dob = (months) =>
    new Date(Date.now() - months * 30.44 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  const JERSEY = { calf_max_months: 4, heifer_min_months: 14, young_bull_min_months: 12 }

  // [label, animal, breedType, species, expected]
  const cases = [
    ['3-month female calf', { sex: 'female', dob: dob(3) }, null, 'cattle', 'calf'],
    [
      '10-month female, below breeding age',
      { sex: 'female', dob: dob(10) },
      null,
      'cattle',
      'calf',
    ],
    [
      '16-month female, past breeding age',
      { sex: 'female', dob: dob(16) },
      null,
      'cattle',
      'heifer',
    ],
    [
      '13-month pregnant female',
      { sex: 'female', dob: dob(13), status: 'pregnant' },
      null,
      'cattle',
      'heifer',
    ],
    [
      '3-month pregnant ewe lamb',
      { sex: 'female', dob: dob(3), status: 'pregnant' },
      null,
      'sheep',
      'lamb',
    ],
    ['30-month female, never calved', { sex: 'female', dob: dob(30) }, null, 'cattle', 'heifer'],
    ['8-year female, never calved', { sex: 'female', dob: dob(96) }, null, 'cattle', 'heifer'],
    ['female without dob', { sex: 'female', dob: null }, null, 'cattle', 'heifer'],
    [
      '14-month female that calved',
      { sex: 'female', dob: dob(14), life_phase_override: 'cow' },
      null,
      'cattle',
      'cow',
    ],
    [
      'manual heifer override on an old female',
      { sex: 'female', dob: dob(60), life_phase_override: 'heifer' },
      null,
      'cattle',
      'heifer',
    ],
    [
      '10-month female, breed calf max 4 does not apply',
      { sex: 'female', dob: dob(10) },
      JERSEY,
      'cattle',
      'calf',
    ],
    [
      '15-month female, breed breeding age 14',
      { sex: 'female', dob: dob(15) },
      JERSEY,
      'cattle',
      'heifer',
    ],
    ['3-month male', { sex: 'male', dob: dob(3) }, null, 'cattle', 'calf'],
    [
      '5-month male, breed calf max 4',
      { sex: 'male', dob: dob(5) },
      JERSEY,
      'cattle',
      'young_bull',
    ],
    ['10-month male', { sex: 'male', dob: dob(10) }, null, 'cattle', 'young_bull'],
    ['13-month male, breed bull at 12', { sex: 'male', dob: dob(13) }, JERSEY, 'cattle', 'bull'],
    ['30-month male', { sex: 'male', dob: dob(30) }, null, 'cattle', 'bull'],
    ['male without dob', { sex: 'male', dob: null }, null, 'cattle', 'bull'],
    ['3-month ewe lamb', { sex: 'female', dob: dob(3) }, null, 'sheep', 'lamb'],
    ['10-month ewe', { sex: 'female', dob: dob(10) }, null, 'sheep', 'ewe'],
    ['30-month ewe', { sex: 'female', dob: dob(30) }, null, 'sheep', 'ewe'],
    ['ewe without dob', { sex: 'female', dob: null }, null, 'sheep', 'ewe'],
    ['10-month ram', { sex: 'male', dob: dob(10) }, null, 'sheep', 'ram'],
  ]

  it.each(cases)('%s', (_label, animal, breedType, species, expected) => {
    const speciesCode = species === 'sheep' ? 'sheep' : null
    expect(serverPhase(animal, breedType, speciesCode)).toBe(expected)
    if (species === 'sheep') {
      expect(clientPhase(animal, breedType, SHEEP)).toBe(expected)
    } else {
      // Both client paths: species config walk and the legacy cattle fallback
      expect(clientPhase(animal, breedType, CATTLE)).toBe(expected)
      expect(clientPhase(animal, breedType, null)).toBe(expected)
    }
  })
})

describe('in milk: client copy matches server', () => {
  const { isInMilk: serverInMilk, MILKING_PHASES, IN_MILK_STATUSES } = require('../helpers/inMilk')
  const {
    isInMilk: clientInMilk,
    MILKING_PHASES: clientPhases,
    IN_MILK_STATUSES: clientStatuses,
  } = require('../../client/src/utils/inMilk')

  it('uses the same phases and statuses', () => {
    expect([...clientPhases].sort()).toEqual([...MILKING_PHASES].sort())
    expect([...clientStatuses].sort()).toEqual([...IN_MILK_STATUSES].sort())
  })

  const statuses = ['active', 'pregnant', 'sick', 'dry', 'sold', 'dead']
  const animals = [
    { sex: 'female', life_phase_override: 'cow' },
    { sex: 'female', dob: '2020-01-01' }, // uncalved heifer
    { sex: 'female', life_phase_override: 'calf' },
    { sex: 'male', dob: '2020-01-01' },
  ]
  const cases = statuses.flatMap((status) => animals.map((a) => ({ ...a, status })))

  it.each(cases)('%o', (animal) => {
    expect(clientInMilk(animal)).toBe(serverInMilk(animal))
  })

  it('sheep: an adult ewe is in milk on both sides', () => {
    const ewe = { sex: 'female', dob: '2024-01-01', status: 'active' }
    const SHEEP = {
      female: [
        { code: 'lamb', maxMonths: 6 },
        { code: 'ewe', minMonths: 6 },
      ],
    }
    expect(serverInMilk(ewe, null, 'sheep')).toBe(true)
    expect(clientInMilk(ewe, null, SHEEP)).toBe(true)
  })
})

describe('breeding status transitions: client copy matches server', () => {
  it('maps every event type to the same status', () => {
    const { STATUS_TRANSITIONS: server } = require('../helpers/breedingSchemas')
    const { STATUS_TRANSITIONS: client } = require('../../client/src/config/breedingEventTypes')
    expect(client).toEqual(server)
  })

  it('clears each alert with the same later events', () => {
    const { ALERT_CLEARED_BY: server } = require('../helpers/breedingSchemas')
    const { ALERT_CLEARED_BY: client } = require('../../client/src/config/breedingEventTypes')
    expect(Object.keys(client).sort()).toEqual(Object.keys(server).sort())
    for (const key of Object.keys(server)) {
      expect([...client[key]].sort()).toEqual([...server[key]].sort())
    }
  })

  it('dismisses the same alert types and keeps a heat for the same days (phase 25)', () => {
    const server = require('../helpers/breedingSchemas')
    const client = require('../../client/src/config/breedingEventTypes')
    expect([...client.DISMISSABLE_ALERTS].sort()).toEqual([...server.DISMISSABLE_ALERTS].sort())
    expect(client.HEAT_WINDOW_DAYS).toBe(server.HEAT_WINDOW_DAYS)
  })

  it('ends a pregnancy with the same events', () => {
    const { PREGNANCY_END_EVENTS: server } = require('../helpers/breedingSchemas')
    const { PREGNANCY_END_EVENTS: client } = require('../../client/src/config/breedingEventTypes')
    expect([...client].sort()).toEqual([...server].sort())
  })

  it('uses the same events that make a calf a heifer', () => {
    const { HEIFER_EVENTS: server } = require('../helpers/breedingSchemas')
    const { HEIFER_EVENTS: client } = require('../../client/src/config/breedingEventTypes')
    expect([...client].sort()).toEqual([...server].sort())
  })
})

describe('treatment batch cost split: client copy matches server', () => {
  const { splitCost: serverSplit } = require('../services/writes/treatments')
  const { splitCost: clientSplit } = require('../../client/src/utils/splitCost')
  it.each([
    [100, 3],
    [0.1, 3],
    [90, 3],
    [1000, 500],
    [0.01, 7],
    [null, 4],
    [250.55, 6],
  ])('R%p over %p animals', (total, n) => {
    expect(clientSplit(total, n)).toEqual(serverSplit(total, n))
  })
})

// ── Farm-local date (Phase 20D): the offline alert lists use the same "today" ──
describe('farm date: client copy matches server', () => {
  const { farmClock, addDays: serverAddDays } = require('../helpers/farmTime')
  const { farmDate, addDays: clientAddDays } = require('../../client/src/utils/farmTime')

  it.each([
    '2026-12-15T21:59:59Z', // 23:59:59 SAST, still the 15th
    '2026-12-15T22:00:00Z', // 00:00 SAST, the 16th
    '2026-12-15T22:30:00Z',
    '2026-12-16T04:00:00Z',
    '2026-12-31T22:00:00Z', // new year in SAST
    '2028-02-28T22:00:00Z', // leap day
  ])('%s', (iso) => {
    const at = new Date(iso)
    expect(farmDate(at)).toBe(farmClock(at).date)
    expect(farmDate(at.getTime())).toBe(farmClock(at).date)
  })

  it.each([
    ['2026-12-31', 1],
    ['2026-03-01', -1],
    ['2028-02-28', 2],
    ['2026-12-16', 30],
  ])('addDays %s %i', (date, n) => {
    expect(clientAddDays(date, n)).toBe(serverAddDays(date, n))
  })
})

describe('animal numbering patterns: client copy matches server', () => {
  const server = require('../helpers/animalNumbering')
  const client = require('../../client/src/utils/animalNumbering')

  it('uses the same setting keys', () => {
    expect([...client.PATTERN_KEYS]).toEqual([...server.PATTERN_KEYS])
  })

  const patterns = [
    '',
    '{YY}{SEQ:2}',
    'BUL-{YY}{SEQ:3}',
    '{YYYY}/{SEQ:1}',
    'ANG{SEQ:6}',
    'Calf {YY}',
    '{XX}{SEQ:2}',
    '{SEQ:0}',
    '{SEQ:7}',
    '{SEQ:2}{SEQ:2}',
    '{YY}{SEQ:2',
    'A}{SEQ:2}',
    'x'.repeat(51),
    'x'.repeat(43) + '{SEQ:2}',
  ]
  it.each(patterns)('%s', (p) => {
    for (const kind of ['tag', 'name']) {
      expect(client.validatePattern(p, kind)).toBe(server.validatePattern(p, kind))
    }
  })
})

describe('late heifers: client copy matches server (phase 34)', () => {
  const server = require('../services/breedingDueService')
  const client = require('../../client/src/utils/breedingUpcoming')

  it('same age', () => {
    expect(client.LATE_HEIFER_MONTHS).toBe(server.LATE_HEIFER_MONTHS)
  })

  it.each([
    ['2025-01-15', '2026-07-15'],
    ['2025-01-15', '2026-07-14'],
    ['2024-08-31', '2026-02-27'],
    ['2024-06-30', '2026-12-29'],
    ['2023-02-28', '2026-12-29'],
  ])('dob %s on %s', (dob, today) => {
    expect(client.lateHeiferDates(dob, today)).toEqual(server.lateHeiferDates(dob, today))
  })
})
