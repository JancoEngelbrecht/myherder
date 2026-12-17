// ── One-off: make imported animals follow the farm's numbering ─────
// The farm's ear-tag number is the SHORT form (1627); the old system's 5-digit
// number (16027) becomes the animal's NAME. Imported animals arrived with the
// long number as the tag, and 70 of them already existed (typed in by hand) under
// the short tag. This script, in one transaction:
//   1. for each hand-typed animal whose tag equals an imported animal's short tag:
//      moves its breeding events across (skipping ones the import already has),
//      then removes the hand-typed copy (soft delete, frees the tag);
//   2. sets every imported YY0NN animal to tag YYNN, name = the old YY0NN number.
// Goes through the write services. Dry run by default (real writes, rolled back):
//   TZ=UTC NODE_ENV=production node dist/scripts/fixImportedTags.js --farm ANGORA
//   … --apply --expect <digest printed by the dry run>
const crypto = require('crypto')
const IMPORT_MARK = 'Imported from the old DevisaMelk'
const LONG_TAG = /^(\d{2})0(\d{2})(-\d)?$/

class Rollback extends Error {}

async function main() {
  const argv = process.argv.slice(2)
  const arg = (n: string) => {
    const i = argv.indexOf(`--${n}`)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const apply = argv.includes('--apply')
  const farmCode = arg('farm')
  if (!farmCode) {
    console.error('Usage: --farm CODE [--user NAME] [--apply --expect <digest>]')
    process.exit(1)
  }
  process.env.TZ = 'UTC'
  const db = require('../config/database')
  try {
    const farm = await db('farms').where({ code: farmCode }).first()
    if (!farm) throw new Error(`Farm ${farmCode} not found`)
    const userQ = db('users').where({ farm_id: farm.id, role: 'admin', is_active: 1 })
    if (arg('user')) userQ.where({ username: arg('user') })
    const user = await userQ.orderBy('created_at').first()
    if (!user) throw new Error('No active admin user for that farm')
    const wuser = {
      id: user.id,
      role: 'admin',
      farm_id: farm.id,
      permissions: [],
      full_name: user.full_name,
    }

    const all = await db('animals').where({ farm_id: farm.id }).whereNull('deleted_at')
    const isImported = (a: any) => String(a.notes || '').includes(IMPORT_MARK)
    const imported = all.filter(isImported)
    const hand = all.filter((a: any) => !isImported(a))

    // plan: new tag + name for every imported long-number animal
    interface Plan {
      animal: any
      newTag: string
      newName: string
    }
    const plan: Plan[] = []
    for (const a of imported) {
      const m = LONG_TAG.exec(a.tag_number)
      if (m) plan.push({ animal: a, newTag: `${m[1]}${m[2]}${m[3] || ''}`, newName: a.tag_number })
    }
    const skipped: string[] = []
    const byNewTag = new Map<string, Plan[]>()
    for (const p of plan) byNewTag.set(p.newTag, [...(byNewTag.get(p.newTag) || []), p])
    const handByTag = new Map<string, any>(hand.map((a: any) => [a.tag_number, a]))
    const otherTags = new Set(all.map((a: any) => a.tag_number))
    const finalPlan: Plan[] = []
    for (const p of plan) {
      if ((byNewTag.get(p.newTag) || []).length > 1) {
        skipped.push(
          `${p.animal.tag_number}: another imported animal would get the same tag ${p.newTag}`
        )
        continue
      }
      if (otherTags.has(p.newTag) && !handByTag.has(p.newTag)) {
        skipped.push(`${p.animal.tag_number}: tag ${p.newTag} is already used by another animal`)
        continue
      }
      finalPlan.push(p)
    }
    const pairs = finalPlan.filter((p) => handByTag.has(p.newTag))
    const digest = crypto
      .createHash('sha1')
      .update(
        JSON.stringify([
          finalPlan.map((p) => `${p.animal.tag_number}>${p.newTag}`).sort(),
          pairs.map((p) => p.newTag).sort(),
        ])
      )
      .digest('hex')
      .slice(0, 12)
    if (apply && arg('expect') !== digest) {
      console.error(`Refused: --expect must be this plan's digest (${digest}).`)
      process.exitCode = 1
      return
    }

    const animalSvc = require('../services/writes/animals')
    const breedingSvc = require('../services/writes/breedingEvents')
    const counts: Record<string, number> = {}
    const bump = (k: string) => (counts[k] = (counts[k] || 0) + 1)
    const dayMs = 86400000
    const toMs = (v: any) =>
      v instanceof Date
        ? v.getTime()
        : Date.parse(String(v).includes('T') ? String(v) : `${String(v).replace(' ', 'T')}Z`)

    try {
      await db.transaction(async (trx: any) => {
        const ctx = { user: wuser, farmId: farm.id, trx, source: 'rest' as const }
        for (const p of pairs) {
          const dup = handByTag.get(p.newTag)
          const theirs = await trx('breeding_events').where({ farm_id: farm.id, animal_id: dup.id })
          const ours = await trx('breeding_events').where({
            farm_id: farm.id,
            animal_id: p.animal.id,
          })
          for (const e of theirs) {
            const same = ours.some(
              (o: any) =>
                o.event_type === e.event_type &&
                Math.abs(toMs(o.event_date) - toMs(e.event_date)) <= dayMs
            )
            if (!same) {
              const input: Record<string, unknown> = {
                id: crypto.randomUUID(),
                animal_id: p.animal.id,
                event_type: e.event_type,
                event_date: new Date(toMs(e.event_date)).toISOString(),
                sire_id: e.sire_id || null,
                semen_id: e.semen_id || null,
                inseminator: e.inseminator || null,
                offspring_count: e.offspring_count ?? 1,
                notes: e.notes || null,
              }
              if (e.dismissed_at) {
                input.dismissed_at = new Date(toMs(e.dismissed_at)).toISOString()
                input.dismiss_reason = e.dismiss_reason || null
              }
              await breedingSvc.create(ctx, input)
              bump('breeding events moved to the imported cow')
            } else bump('breeding events already on the imported cow (hand-typed copy dropped)')
            await breedingSvc.remove(ctx, e.id)
          }
          await animalSvc.remove(ctx, dup.id)
          bump('hand-typed duplicate animals removed')
        }
        for (const p of finalPlan) {
          await animalSvc.update(ctx, p.animal.id, { tag_number: p.newTag, name: p.newName })
          bump('animals renamed (tag = short number, name = old long number)')
        }
        if (!apply) throw new Rollback()
      })
    } catch (err) {
      if (!(err instanceof Rollback)) throw err
    }

    console.log(`\nPlan digest: ${digest}   (${apply ? 'APPLIED' : 'dry run, nothing saved'})`)
    for (const [k, v] of Object.entries(counts)) console.log(`  ${String(v).padStart(5)}  ${k}`)
    console.log(
      `\nHand-typed animals left alone (no imported match): ${hand
        .filter((a: any) => !pairs.some((p) => p.newTag === a.tag_number))
        .map((a: any) => a.tag_number)
        .join(', ')}`
    )
    if (skipped.length) {
      console.log('\nNot renamed:')
      skipped.forEach((s) => console.log(`  ${s}`))
    }
  } finally {
    await db.destroy()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
