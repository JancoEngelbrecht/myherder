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
