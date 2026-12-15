/**
 * Compute life phase from age + sex, with optional breed-specific thresholds.
 * Mirrors server/helpers/lifePhase.ts; server/tests/clientParity.test.ts keeps
 * the two identical. Re-exported from stores/animals.ts.
 *
 * For cattle returns: 'calf' | 'heifer' | 'cow' | 'young_bull' | 'bull'
 * For sheep returns:  'lamb' | 'ewe' | 'ram'
 *
 * Female cattle are a `calf` while young, then a `heifer` whatever their age:
 * a female only becomes a `cow` by calving (the server sets
 * life_phase_override = 'cow') or by being set to Cow by hand.
 *
 * @param animal - animal record with sex, dob, life_phase_override
 * @param breedType - breed type with calf_max_months, young_bull_min_months
 * @param speciesLifePhases - species.config.life_phases { female: [...], male: [...] }
 */
export function computeLifePhase(
  animal: any,
  breedType: any = null,
  speciesLifePhases: any = null
): string {
  if (animal.life_phase_override) return animal.life_phase_override
  const phase = agePhase(animal, breedType, speciesLifePhases)
  // Age alone never makes a cow: 'cow' only comes from the override
  return phase === 'cow' ? 'heifer' : phase
}

function agePhase(animal: any, breedType: any, speciesLifePhases: any): string {
  // Compute age once — used by both species-aware and legacy paths
  let ageMonths: number | null = null
  if (animal.dob) {
    const ageMs = Date.now() - new Date(animal.dob).getTime()
    ageMonths = ageMs / (1000 * 60 * 60 * 24 * 30.44)
  }

  // If species life phases provided, use species-aware logic
  if (speciesLifePhases) {
    const phases = animal.sex === 'male' ? speciesLifePhases.male : speciesLifePhases.female
    if (!phases?.length) return animal.sex === 'male' ? 'bull' : 'cow'
    if (ageMonths === null) return phases[phases.length - 1].code // no dob = adult

    // Override phase thresholds with breed-specific values when available.
    // young_bull_min_months is the age a male becomes a bull (as on the server).
    // heifer_min_months is the breeding age and no longer moves any phase.
    const resolvedPhases = phases.map((phase: any) => {
      const resolved = { ...phase }
      if (breedType) {
        if (phase.code === 'calf' || phase.code === 'lamb') {
          resolved.maxMonths = breedType.calf_max_months ?? phase.maxMonths
        }
        if (phase.code === 'bull') {
          resolved.minMonths = breedType.young_bull_min_months ?? phase.minMonths
        }
      }
      return resolved
    })

    // Walk through phases — return the first one whose age criteria match
    for (let i = 0; i < resolvedPhases.length; i++) {
      const phase = resolvedPhases[i]
      if (phase.maxMonths != null && ageMonths < phase.maxMonths) return phase.code
      if (phase.minMonths != null && phase.maxMonths == null) {
        const next = resolvedPhases[i + 1]
        if (!next) return phase.code // last phase
        if (next.minMonths != null && ageMonths < next.minMonths) return phase.code
      }
    }
    return resolvedPhases[resolvedPhases.length - 1].code
  }

  // Legacy cattle-only fallback (no species config)
  if (ageMonths === null) return animal.sex === 'male' ? 'bull' : 'cow'

  const calfMax = breedType?.calf_max_months ?? 6
  const youngBullMin = breedType?.young_bull_min_months ?? 15

  if (ageMonths < calfMax) return 'calf'
  if (animal.sex === 'male') return ageMonths < youngBullMin ? 'young_bull' : 'bull'
  return 'cow'
}
