// ── One-off: import the old DevisaMelk herd export into one farm ───
// Reads the CSV export of the old system plus the hand-reviewed cow sheet and loads
// animals, breeding events, health issues and (2025+) treatments THROUGH THE WRITE
// SERVICES — so every row passes the same validation as the app. Rows the app would
// not accept, or that are plainly wrong (dates before birth, duplicates, impossible
// calving gaps, unknown diagnoses …) are skipped and listed, never forced in.
//
//   Dry run (default; does the real writes inside one transaction, then rolls back):
//     TZ=UTC NODE_ENV=production node dist/scripts/importDevisaMelk.js \
//       --farm ANGORA --data /path/to/export --review /path/to/Angora_cow_review.csv
//   Apply (only the exact plan the dry run printed):
//     … --apply --expect <digest printed by the dry run>
// Optional: --user <username> (admin that owns the rows; default first active admin),
//           --report <file.json> (full list of skipped rows).
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { randomUUID } = crypto

const SOURCE_NOTE = 'Imported from the old DevisaMelk system'
const TODAY = new Date()
const TODAY_ISO = TODAY.toISOString().slice(0, 10)
const MIN_YEAR = 1980
const KEEP_ALERT_DAYS = 330 // events newer than this on a live animal stay live (calving alerts reach ~313 days)
const MIN_CALVING_AGE_MONTHS = 12
const MIN_INSEM_AGE_MONTHS = 8
const MIN_CALVING_GAP_DAYS = 200
const MIN_INSEM_GAP_DAYS = 3
const TREATMENTS_FROM = '2025-01-01'

// ── CSV ──────────────────────────────────────────────────────────
type Row = Record<string, string>

function parseCsv(text: string): Row[] {
  const src = text.replace(/^\uFEFF/, '')
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  for (let i = 0; i < src.length; i++) {
    const c = src[i]
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') {
        field += '"'
        i++
      } else if (c === '"') quoted = false
      else field += c
    } else if (c === '"') quoted = true
    else if (c === ',') {
      row.push(field)
      field = ''
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++
      row.push(field)
      field = ''
      if (row.some((v) => v !== '')) rows.push(row)
      row = []
    } else field += c
  }
  if (field !== '' || row.length) {
    row.push(field)
    if (row.some((v) => v !== '')) rows.push(row)
  }
  const header = rows.shift() || []
  return rows.map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? '').trim()])))
}

function loadCsv(dir: string, name: string): Row[] {
  const file = fs
    .readdirSync(dir)
    .find((f: string) => f === `${name}.csv` || f.endsWith(`-${name}.csv`))
  if (!file) throw new Error(`Missing ${name}.csv in ${dir}`)
  return parseCsv(fs.readFileSync(path.join(dir, file), 'utf8'))
}

// ── Helpers ──────────────────────────────────────────────────────
/** 'YYYYMMDD' → 'YYYY-MM-DD' when it is a real date in range; else null. */
function d8(value: string | undefined): string | null {
  if (!value || !/^\d{8}$/.test(value) || value === '00000000') return null
  const iso = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`
  const ms = Date.parse(`${iso}T00:00:00Z`)
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== iso) return null
  if (Number(value.slice(0, 4)) < MIN_YEAR) return null
  return iso
}
const noonUtc = (iso: string) => `${iso}T12:00:00.000Z`
const daysBetween = (a: string, b: string) =>
  Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000)
const monthsBetween = (a: string, b: string) => daysBetween(a, b) / 30.44
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim()
const titleCase = (s: string) => norm(s).replace(/^./, (c) => c.toUpperCase())
const stripZeros = (s: string) => s.replace(/^0+/, '')

// Old disease code → [farm issue-type name, emoji or null when it already exists]
const ISSUE_MAP: Record<string, string> = {
  1: 'Mastitis',
  11: 'Mastitis',
  17: 'Mastitis',
  4: 'Eye',
  34: 'Eye',
  5: 'Tick-borne disease',
  12: 'Tick-borne disease',
  23: 'Tick-borne disease',
  6: 'Lameness',
  27: 'Lameness',
  31: 'Lameness',
  35: 'Lameness',
  44: 'Lameness',
  7: 'Calving',
  19: 'Calving',
  20: 'Calving',
  40: 'Calving',
  41: 'Calving',
  8: 'Milk fever',
  9: 'Wound',
  10: 'Abortion',
  30: 'Abortion',
  13: 'Ketosis',
  18: 'Digestive',
  22: 'Digestive',
  53: 'Digestive',
  21: 'Reproductive',
  29: 'Reproductive',
  36: 'Reproductive',
  38: 'Reproductive',
  46: 'Reproductive',
  50: 'Reproductive',
  33: 'Lumpy skin',
  39: 'Poisoning',
  52: 'Poisoning',
  37: 'Poisoning',
  45: 'Bad Milk',
  15: 'Other',
  16: 'Other',
  24: 'Other',
  25: 'Other',
  26: 'Other',
  28: 'Other',
  32: 'Other',
  42: 'Other',
  43: 'Other',
  47: 'Other',
  48: 'Other',
  49: 'Other',
  51: 'Other',
} as any
const NEW_ISSUE_EMOJI: Record<string, string> = {
  'Tick-borne disease': '🪲',
  'Milk fever': '🐮',
  Wound: '🩹',
  Abortion: '⚠️',
  Ketosis: '⚖️',
  Reproductive: '🧬',
  'Lumpy skin': '🔴',
  Poisoning: '☠️',
}

interface Skip {
  kind: string
  ref: string
  reason: string
}

interface PlanAnimal {
  oldId: string
  uuid: string
  tag: string
  name: string | null
  dob: string | null
  sex: 'female' | 'male'
  breedId: string | null
  target: 'active' | 'dry' | 'dead'
  phase: string | null
  notes: string[]
  sireKey: string
  damKey: string
  group: string
  rank: number
}

async function main() {
  const args: Record<string, string | boolean> = {}
  const argv = process.argv.slice(2)
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue
    const key = argv[i].slice(2)
    const next = argv[i + 1]
    if (next && !next.startsWith('--')) {
      args[key] = next
      i++
    } else args[key] = true
  }
  if (!args.farm || !args.data || !args.review) {
    console.error(
      'Usage: --farm CODE --data <dir> --review <csv> [--user NAME] [--report file.json]'
    )
    console.error('       [--apply --expect <digest>]   (dry run by default)')
    process.exit(1)
  }
  process.env.TZ = 'UTC'
  const db = require('../config/database')
  const apply = args.apply === true
  const skips: Skip[] = []
  const skip = (kind: string, ref: string, reason: string) => skips.push({ kind, ref, reason })
  const counts: Record<string, number> = {}
  const bump = (k: string, n = 1) => (counts[k] = (counts[k] || 0) + n)

  try {
    const dir = String(args.data)
    const master = loadCsv(dir, 'KoeistoetData')
    const review = parseCsv(fs.readFileSync(String(args.review), 'utf8'))
    const insems = loadCsv(dir, 'Inseminasies')
    const lacts = loadCsv(dir, 'Laktasies')
    const current = loadCsv(dir, 'HuidigeLaktasie')
    const health = loadCsv(dir, 'Gesondheid')
    const meds = loadCsv(dir, 'Medisyne')
    const medKey = loadCsv(dir, 'MedisyneSleutel')
    const sickKey = loadCsv(dir, 'SiektesSleutel')
    const inseminators = loadCsv(dir, 'InsemineerderSleutel')
    const bulls = loadCsv(dir, 'BulStoetData')
    const dryReasons = loadCsv(dir, 'OpDroogRedeSleutel')

    const farm = await db('farms')
      .where({ code: String(args.farm) })
      .first()
    if (!farm) throw new Error(`Farm ${args.farm} not found`)
    const userQ = db('users').where({ farm_id: farm.id, role: 'admin', is_active: 1 })
    if (typeof args.user === 'string') userQ.where({ username: args.user })
    const user = await userQ.orderBy('created_at').first()
    if (!user) throw new Error('No active admin user found for that farm')
    const wuser = {
      id: user.id,
      role: 'admin',
      farm_id: farm.id,
      permissions: [],
      full_name: user.full_name,
    }

    const breedTypes = await db('breed_types').where({ farm_id: farm.id })
    const ayrshire = breedTypes.find((b: any) => b.code === 'ayrshire')
    const existingTags = new Set(
      (
        await db('animals').where({ farm_id: farm.id }).whereNull('deleted_at').pluck('tag_number')
      ).map((t: string) => t.toLowerCase())
    )

    // ── Plan: which animals, with which tag and final status ─────────
    const masterById = new Map(master.map((m) => [m.ID, m]))
    const farmBulls = new Set<string>()
    for (const b of bulls) if (b.Plaasbul && b.Plaasbul !== '0') farmBulls.add(norm(b.Kode))

    const planned: PlanAnimal[] = []
    const dobOf = (m: Row) => d8(m.GebDatum)
    const rankOf = (st: string) =>
      st === 'm' || st === 'd' ? 3 : st === 'vers' ? 2 : st === 'active' ? 2 : 1
    for (const r of review) {
      const dbName = r.OldHerdDB
      if (!['MELKERY', 'HISTORIES', 'BULLE'].includes(dbName)) continue
      const st = norm(r.CONFIRMED_STATUS)
      const m = r.RowID ? masterById.get(r.RowID) : null
      const isBull = dbName === 'BULLE'
      if (!m && !(isBull && !r.RowID)) {
        skip('animal', r.CowNo, 'row not found in the export')
        continue
      }
      let target: PlanAnimal['target']
      let phase: string | null = null
      if (dbName === 'HISTORIES') target = 'dead'
      else if (st === 'rip') target = 'dead'
      else if (st === 'd') target = 'dry'
      else if (['m', 'vers', 'active'].includes(st)) target = 'active'
      else if (st === 'young bull') [target, phase] = ['active', 'young_bull']
      else if (st === 'kalf') [target, phase] = ['active', 'calf']
      else {
        skip('animal', r.CowNo, `no usable status "${r.CONFIRMED_STATUS}"`)
        continue
      }
      if (dbName === 'MELKERY' && (st === 'm' || st === 'd')) phase = 'cow'
      const dob = m ? dobOf(m) : d8(r.Born.replace(/\//g, ''))
      if (m && m.GebDatum && m.GebDatum !== '0' && !dob) bump('dob ignored (invalid date)')
      const tag = (m ? m.KoeiKode : isBull ? r.Tag : r.CowNo).trim()
      const notes: string[] = []
      let breedId: string | null = null
      const ras = m ? m.RasKode : ''
      if ((ras === 'AYR' || ras === 'MCM') && ayrshire) breedId = ayrshire.id
      else if (ras) notes.push(`Old breed code ${ras}`)
      planned.push({
        oldId: r.RowID || `new-${r.CowNo}`,
        uuid: randomUUID(),
        tag: isBull ? r.Tag || tag : tag,
        name: isBull ? r.CowNo : null,
        dob,
        sex: isBull ? 'male' : 'female',
        breedId,
        target,
        phase,
        notes,
        sireKey: m ? m.Vader : '',
        damKey: m ? m.Moeder : '',
        group: st,
        rank: rankOf(st),
      })
    }
    // the new bull calf the farm asked for
    const dam23009 = planned.find((p) => p.tag === '23009')
    planned.push({
      oldId: 'new-calf',
      uuid: randomUUID(),
      tag: 'BUL-0010',
      name: null,
      dob: '2026-12-16',
      sex: 'male',
      breedId: ayrshire ? ayrshire.id : null,
      target: 'active',
      phase: 'calf',
      notes: ['To be sold'],
      sireKey: '',
      damKey: dam23009 ? '23009' : '',
      group: 'new',
      rank: 2,
    })

    // Duplicate cow numbers: same birth date = one cow (merge); different = suffix
    const merged = new Map<string, string>() // dropped oldId → kept oldId
    const byTag = new Map<string, PlanAnimal[]>()
    for (const p of planned)
      byTag.set(p.tag.toLowerCase(), [...(byTag.get(p.tag.toLowerCase()) || []), p])
    const finalList: PlanAnimal[] = []
    for (const group of byTag.values()) {
      if (group.length === 1) {
        finalList.push(group[0])
        continue
      }
      group.sort((a, b) => (a.dob || '').localeCompare(b.dob || ''))
      const kept: PlanAnimal[] = []
      for (const p of group) {
        const twin = kept.find((k) => k.dob === p.dob || !k.dob || !p.dob)
        if (twin) {
          const keep = p.rank > twin.rank ? p : twin
          const drop = keep === p ? twin : p
          if (keep === p) kept[kept.indexOf(twin)] = p
          merged.set(drop.oldId, keep.oldId)
          skip('animal', drop.tag, `duplicate of the same cow (merged into row ${keep.oldId})`)
        } else kept.push(p)
      }
      kept.forEach((k, i) => {
        if (i > 0) {
          skip('animal', k.tag, `different cow with the same number; tagged ${k.tag}-${i + 1}`)
          k.tag = `${k.tag}-${i + 1}`
        }
        finalList.push(k)
      })
    }
    const animals: PlanAnimal[] = []
    for (const p of finalList) {
      if (existingTags.has(p.tag.toLowerCase())) {
        skip('animal', p.tag, 'tag already exists in the farm; left untouched')
        continue
      }
      animals.push(p)
    }
    const byOld = new Map<string, PlanAnimal>(animals.map((a) => [a.oldId, a]))
    for (const [drop, keep] of merged) {
      const k = byOld.get(keep)
      if (k) byOld.set(drop, k)
    }
    const animalOf = (masterId: string) => byOld.get(masterId)

    // parent lookup: cow number, old tag, name, registration number
    const parentIndex = new Map<string, PlanAnimal>()
    for (const a of animals) {
      parentIndex.set(norm(a.tag), a)
      if (a.name) parentIndex.set(norm(a.name), a)
      const m = masterById.get(a.oldId)
      if (m) {
        if (m.KoeiKode) parentIndex.set(stripZeros(norm(m.KoeiKode)), a)
        if (m.RegNr) parentIndex.set(stripZeros(norm(m.RegNr)), a)
      }
    }
    const findParent = (key: string) =>
      key ? parentIndex.get(norm(key)) || parentIndex.get(stripZeros(norm(key))) : undefined

    // ── Events ───────────────────────────────────────────────────────
    interface Ev {
      animal: PlanAnimal
      type: 'ai_insemination' | 'bull_service' | 'calving' | 'dry_off'
      date: string
      bull?: string
      inseminator?: string
      offspring?: number
      note?: string
    }
    const inseminatorName = new Map(inseminators.map((i) => [i.ID, i.Insemer]))
    const dryReason = new Map(dryReasons.map((d) => [d.ID, d.OpdroogRede.replace(/^\d+\s*/, '')]))
    const events: Ev[] = []
    const checkDate = (a: PlanAnimal, date: string | null, what: string, ref: string) => {
      if (!date) return (skip(what, ref, 'missing or invalid date'), false)
      if (date > TODAY_ISO) return (skip(what, ref, `date ${date} is in the future`), false)
      if (a.dob && date < a.dob)
        return (skip(what, ref, `date ${date} is before birth ${a.dob}`), false)
      return true
    }
    for (const r of insems) {
      const a = animalOf(r.KoeiKode)
      if (!a || a.sex !== 'female') continue
      const date = d8(r.Datum)
      const ref = `${a.tag} ${r.Datum}`
      if (!checkDate(a, date, 'insemination', ref)) continue
      if (a.dob && monthsBetween(a.dob, date!) < MIN_INSEM_AGE_MONTHS) {
        skip('insemination', ref, 'animal under 8 months old')
        continue
      }
      const bull = r.Bul.trim()
      events.push({
        animal: a,
        type: bull && farmBulls.has(norm(bull)) ? 'bull_service' : 'ai_insemination',
        date: date!,
        bull,
        inseminator: r.Persoon && r.Persoon !== '-1' ? inseminatorName.get(r.Persoon) : undefined,
      })
    }
    const seenCalving = new Set<string>()
    const addCalving = (a: PlanAnimal, date: string | null, calves: number, ref: string) => {
      if (!checkDate(a, date, 'calving', ref)) return
      if (a.dob && monthsBetween(a.dob, date!) < MIN_CALVING_AGE_MONTHS) {
        skip('calving', ref, 'animal under 12 months old at calving')
        return
      }
      const key = `${a.uuid}|${date}`
      if (seenCalving.has(key)) return
      seenCalving.add(key)
      events.push({
        animal: a,
        type: 'calving',
        date: date!,
        offspring: Math.min(Math.max(calves, 1), 3),
      })
    }
    for (const r of lacts) {
      const a = animalOf(r.KoeiKode)
      if (!a || a.sex !== 'female') continue
      const calving = d8(r.KalfDat)
      if (r.KalfDat && r.KalfDat !== '0') {
        addCalving(a, calving, r.Kalf2Kode ? 2 : 1, `${a.tag} ${r.KalfDat}`)
      }
      const dry = d8(r.DatDroog)
      if (r.DatDroog && r.DatDroog !== '0') {
        const ref = `${a.tag} ${r.DatDroog}`
        if (!checkDate(a, dry, 'dry-off', ref)) continue
        if (!calving || daysBetween(calving, dry!) < 0 || daysBetween(calving, dry!) > 700) {
          skip('dry-off', ref, 'not within 24 months after the lactation’s calving date')
          continue
        }
        const reason = r.RedeDroog && r.RedeDroog !== '0' ? dryReason.get(r.RedeDroog) : ''
        events.push({ animal: a, type: 'dry_off', date: dry!, note: reason || undefined })
      }
    }
    for (const r of current) {
      const a = animalOf(r.KoeiKode)
      if (!a || a.sex !== 'female' || !r.LaasteKalfDatum || r.LaasteKalfDatum === '0') continue
      addCalving(a, d8(r.LaasteKalfDatum), r.K2Kode ? 2 : 1, `${a.tag} ${r.LaasteKalfDatum}`)
    }

    // Per animal, oldest first; drop impossible repeats
    const order: Record<string, number> = {
      ai_insemination: 1,
      bull_service: 1,
      calving: 2,
      dry_off: 3,
    }
    const byAnimal = new Map<string, Ev[]>()
    for (const e of events) byAnimal.set(e.animal.uuid, [...(byAnimal.get(e.animal.uuid) || []), e])
    const cleanEvents: Ev[] = []
    for (const list of byAnimal.values()) {
      list.sort((x, y) => x.date.localeCompare(y.date) || order[x.type] - order[y.type])
      const lastOf: Record<string, string> = {}
      const seen = new Set<string>()
      for (const e of list) {
        const ref = `${e.animal.tag} ${e.date}`
        const key = `${e.type}|${e.date}`
        if (seen.has(key)) {
          skip(e.type, ref, 'duplicate record')
          continue
        }
        seen.add(key)
        const family = e.type === 'bull_service' ? 'ai_insemination' : e.type
        const last = lastOf[family]
        if (
          family === 'ai_insemination' &&
          last &&
          daysBetween(last, e.date) <= MIN_INSEM_GAP_DAYS
        ) {
          skip(e.type, ref, `within ${MIN_INSEM_GAP_DAYS} days of the previous insemination`)
          continue
        }
        if (family === 'calving' && last && daysBetween(last, e.date) < MIN_CALVING_GAP_DAYS) {
          skip(e.type, ref, `less than ${MIN_CALVING_GAP_DAYS} days after the previous calving`)
          continue
        }
        lastOf[family] = e.date
        cleanEvents.push(e)
      }
    }

    // ── Health issues ────────────────────────────────────────────────
    const sickName = new Map(sickKey.map((s) => [s.ID, s.SIEKTE]))
    interface Hi {
      animal: PlanAnimal
      date: string
      typeName: string
      description: string
    }
    const healthRows: Hi[] = []
    const seenHealth = new Set<string>()
    for (const r of health) {
      const a = animalOf(r.KoeiKode)
      if (!a) continue
      const date = d8(r.Datum)
      const ref = `${a.tag} ${r.Datum}`
      if (!checkDate(a, date, 'health issue', ref)) continue
      const typeName = (ISSUE_MAP as any)[r.GesondKode]
      const original = sickName.get(r.GesondKode)
      if (!typeName || !original) {
        skip('health issue', ref, 'no diagnosis recorded in the old system')
        continue
      }
      const key = `${a.uuid}|${date}|${typeName}`
      if (seenHealth.has(key)) {
        skip('health issue', ref, `duplicate ${typeName} record on the same day`)
        continue
      }
      seenHealth.add(key)
      const parts = [`Old diagnosis: ${original}`]
      if (r.Optrede) parts.push(`Treatment: ${r.Optrede}`)
      if (r.Opmerking) parts.push(`Note: ${r.Opmerking}`)
      healthRows.push({
        animal: a,
        date: date!,
        typeName,
        description: parts.join('. ').slice(0, 2000),
      })
    }

    // ── Treatments (structured medicines, 2025 onwards) ──────────────
    const medName = new Map(medKey.map((m) => [m.ID, m.Medisyne]))
    interface Tr {
      animal: PlanAnimal
      date: string
      meds: string[]
      note: string
    }
    const treatRows: Tr[] = []
    for (const r of meds) {
      const a = animalOf(r.KoeiKode)
      const date = d8(r.Datum)
      if (!a || !date || date < TREATMENTS_FROM) continue
      const ref = `${a.tag} ${r.Datum}`
      if (!checkDate(a, date, 'treatment', ref)) continue
      const names = [r.MedKode1, r.MedKode2, r.MedKode3]
        .filter((c) => c && c !== '-1')
        .map((c) => medName.get(c))
        .filter(Boolean) as string[]
      if (!names.length) {
        skip('treatment', ref, 'no medicine recorded')
        continue
      }
      treatRows.push({ animal: a, date, meds: names, note: r.Opmerking })
    }
    for (const r of meds) {
      const date = d8(r.Datum)
      if (date && date < TREATMENTS_FROM)
        bump('treatments before 2025 not imported (history only as health text)')
    }

    // ── Plan summary + digest ─────────────────────────────────────────
    const planSummary = {
      farm: farm.code,
      animals: animals.map((a) => `${a.tag}:${a.target}:${a.phase || ''}`).sort(),
      events: cleanEvents.length,
      health: healthRows.length,
      treatments: treatRows.length,
    }
    const digest = crypto
      .createHash('sha1')
      .update(JSON.stringify(planSummary))
      .digest('hex')
      .slice(0, 12)

    if (apply && args.expect !== digest) {
      console.error(
        `\nRefused: --expect must be this plan's digest (${digest}). The data or plan changed since the dry run.`
      )
      process.exitCode = 1
      return
    }

    // ── Execute (real writes; rolled back unless --apply) ─────────────
    const animalSvc = require('../services/writes/animals')
    const breedingSvc = require('../services/writes/breedingEvents')
    const healthSvc = require('../services/writes/healthIssues')
    const treatmentSvc = require('../services/writes/treatments')
    const issueSvc = require('../services/writes/issueTypes')
    const medSvc = require('../services/writes/medications')
    class Rollback extends Error {}
    const nowIso = new Date().toISOString()

    try {
      await db.transaction(async (trx: any) => {
        const ctx = { user: wuser, farmId: farm.id, trx, source: 'rest' as const }
        const attempt = async (
          kind: string,
          ref: string,
          fn: () => Promise<unknown>,
          verb = 'created'
        ) => {
          try {
            await fn()
            bump(`${kind} ${verb}`)
          } catch (err: any) {
            if (err && err.name === 'DomainError')
              skip(kind, ref, `app rejected it: ${err.message}`)
            else throw err
          }
        }

        // animals first (no parents yet)
        for (const a of animals) {
          await attempt('animal', a.tag, () =>
            animalSvc.create(ctx, {
              id: a.uuid,
              tag_number: a.tag,
              name: a.name || null,
              dob: a.dob,
              breed_type_id: a.breedId,
              sex: a.sex,
              status: 'active',
              life_phase_override: a.phase,
              notes: [...a.notes, SOURCE_NOTE].join('; ').slice(0, 2000),
            })
          )
        }
        const made = new Set<string>(
          await trx('animals')
            .where('farm_id', farm.id)
            .whereIn(
              'id',
              animals.map((a) => a.uuid)
            )
            .pluck('id')
        )
        // parents (only when the parent is on the farm, the right sex and older)
        for (const a of animals) {
          if (!made.has(a.uuid)) continue
          const patch: Record<string, string> = {}
          const sire = findParent(a.sireKey)
          const dam = findParent(a.damKey)
          const older = (p: PlanAnimal) => !a.dob || !p.dob || p.dob < a.dob
          if (sire && sire !== a && sire.sex === 'male' && made.has(sire.uuid) && older(sire))
            patch.sire_id = sire.uuid
          else if (a.sireKey) a.notes.push(`Sire ${a.sireKey}`)
          if (dam && dam !== a && dam.sex === 'female' && made.has(dam.uuid) && older(dam))
            patch.dam_id = dam.uuid
          else if (a.damKey) a.notes.push(`Dam ${a.damKey}`)
          const unresolved = a.notes.filter((n) => /^(Sire|Dam) /.test(n))
          if (unresolved.length) {
            patch.notes = [
              ...a.notes.filter((n) => !/^(Sire|Dam) /.test(n)),
              `Parents in old system: ${unresolved.join(', ')}`,
              SOURCE_NOTE,
            ]
              .join('; ')
              .slice(0, 2000)
          }
          if (Object.keys(patch).length) {
            await attempt(
              'animal parents/notes',
              a.tag,
              () => animalSvc.update(ctx, a.uuid, patch),
              'updated'
            )
          }
        }

        // breeding events
        const instType = (b: string) => (b ? findParent(b) : undefined)
        for (const e of cleanEvents) {
          if (!made.has(e.animal.uuid)) continue
          const input: Record<string, unknown> = {
            id: randomUUID(),
            animal_id: e.animal.uuid,
            event_type: e.type,
            event_date: noonUtc(e.date),
            notes: null,
          }
          if (e.type === 'ai_insemination' || e.type === 'bull_service') {
            const sire = instType(e.bull || '')
            if (sire && sire.sex === 'male' && made.has(sire.uuid)) input.sire_id = sire.uuid
            else if (e.bull) input.notes = `Bull: ${e.bull}`
            if (e.inseminator) input.inseminator = e.inseminator
          }
          if (e.type === 'calving') input.offspring_count = e.offspring
          if (e.type === 'dry_off' && e.note) input.notes = e.note
          const stale =
            e.animal.target === 'dead' || daysBetween(e.date, TODAY_ISO) > KEEP_ALERT_DAYS
          if (stale) {
            input.dismissed_at = nowIso
            input.dismiss_reason = 'Imported history'
          }
          await attempt(`breeding ${e.type}`, `${e.animal.tag} ${e.date}`, () =>
            breedingSvc.create(ctx, input)
          )
        }

        // issue types
        const haveIssue = await trx('issue_type_definitions').where({ farm_id: farm.id })
        const issueByName = new Map<string, any>(haveIssue.map((i: any) => [norm(i.name), i]))
        const issueCode = async (name: string): Promise<string> => {
          const found = issueByName.get(norm(name))
          if (found) return found.code
          const emoji = NEW_ISSUE_EMOJI[name]
          if (!emoji)
            throw new Error(`No issue type "${name}" on the farm and no emoji to create it`)
          const { row } = await issueSvc.create(ctx, { name, emoji })
          issueByName.set(norm(name), row)
          bump('issue types created')
          return row.code
        }
        for (const h of healthRows) {
          if (!made.has(h.animal.uuid)) continue
          const code = await issueCode(h.typeName)
          await attempt('health issue', `${h.animal.tag} ${h.date}`, () =>
            healthSvc.create(ctx, {
              id: randomUUID(),
              animal_id: h.animal.uuid,
              issue_types: [code],
              severity: 'medium',
              description: h.description,
              observed_at: noonUtc(h.date),
              status: 'resolved',
            })
          )
        }

        // treatments
        const haveMeds = await trx('medications').where({ farm_id: farm.id })
        const medByName = new Map<string, any>(haveMeds.map((m: any) => [norm(m.name), m]))
        for (const t of treatRows) {
          if (!made.has(t.animal.uuid)) continue
          const ids: string[] = []
          for (const n of t.meds) {
            let m = medByName.get(norm(n))
            if (!m) {
              const { row } = await medSvc.create(ctx, {
                name: titleCase(n),
                withdrawal_milk_hours: 0,
                withdrawal_milk_days: 0,
                withdrawal_meat_hours: 0,
                withdrawal_meat_days: 0,
                notes: `${SOURCE_NOTE}; withdrawal not set, please check`,
              })
              m = row
              medByName.set(norm(n), m)
              bump('medications created')
            }
            ids.push(m.id)
          }
          await attempt('treatment', `${t.animal.tag} ${t.date}`, () =>
            treatmentSvc.create(ctx, {
              id: randomUUID(),
              animal_id: t.animal.uuid,
              medications: ids.map((id) => ({ medication_id: id })),
              treatment_date: noonUtc(t.date),
              notes: t.note || null,
            })
          )
        }

        // final status (events may have moved it)
        const now = await trx('animals')
          .where('farm_id', farm.id)
          .whereIn('id', [...made])
          .select('id', 'status')
        const statusOf = new Map<string, string>(now.map((r: any) => [r.id, r.status]))
        for (const a of animals) {
          if (!made.has(a.uuid) || statusOf.get(a.uuid) === a.target) continue
          await attempt(
            'animal final status',
            a.tag,
            () => animalSvc.update(ctx, a.uuid, { status: a.target }),
            'set'
          )
        }

        if (!apply) throw new Rollback()
      })
    } catch (err) {
      if (!(err instanceof Rollback)) throw err
    }

    // ── Report ────────────────────────────────────────────────────────
    console.log(`\nPlan digest: ${digest}   (${apply ? 'APPLIED' : 'dry run, nothing saved'})`)
    console.log('\nCreated / counted:')
    for (const [k, v] of Object.entries(counts).sort())
      console.log(`  ${String(v).padStart(6)}  ${k}`)
    const bySkip: Record<string, number> = {}
    for (const s of skips)
      bySkip[`${s.kind}: ${s.reason.replace(/\d{4}-\d{2}-\d{2}|\d+ days|row \d+|-\d$/g, '#')}`] =
        (bySkip[
          `${s.kind}: ${s.reason.replace(/\d{4}-\d{2}-\d{2}|\d+ days|row \d+|-\d$/g, '#')}`
        ] || 0) + 1
    console.log('\nSkipped (not imported):')
    for (const [k, v] of Object.entries(bySkip).sort((a, b) => b[1] - a[1]))
      console.log(`  ${String(v).padStart(6)}  ${k}`)
    if (typeof args.report === 'string') {
      fs.writeFileSync(
        args.report,
        JSON.stringify({ digest, counts, plan: planSummary, skips }, null, 2)
      )
      console.log(`\nFull list of skipped rows: ${args.report}`)
    }
  } finally {
    await db.destroy()
  }
}

if (require.main === module) {
  const argv = process.argv.slice(2)
  const apply = argv.includes('--apply')
  const expectIdx = argv.indexOf('--expect')
  if (apply && expectIdx === -1) {
    console.error('Refused: --apply needs --expect <digest from the approved dry run>.')
    process.exit(1)
  }
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}

module.exports = { parseCsv, d8 }
