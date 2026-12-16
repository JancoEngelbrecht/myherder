// ── Push alert wording (server side) ─────────────────────────────
// A push is built on the server in the recipient's language: the phone shows it
// without opening the app. Only en and af exist; anything else gets English.

type Lang = 'en' | 'af'

const TEST_PUSH = {
  en: { title: 'MyHerder alerts', body: 'Test alert: this phone will get breeding alerts.' },
  af: {
    title: 'MyHerder-waarskuwings',
    body: 'Toetswaarskuwing: hierdie foon sal teelwaarskuwings kry.',
  },
}

// Title per alert type: [one, many]
const ALERT_TITLES = {
  en: {
    heat: ['{n} heat due', '{n} heats due'],
    preg_check: ['{n} preg check due', '{n} preg checks due'],
    dry_off: ['{n} dry-off due', '{n} dry-offs due'],
    calving: ['{n} calving due', '{n} calvings due'],
    overdue: ['{n} overdue breeding item', '{n} overdue breeding items'],
    heifer_ready: ['{n} heifer ready to breed', '{n} heifers ready to breed'],
  },
  af: {
    heat: ['{n} bronstigheid verskuldig', '{n} bronstighede verskuldig'],
    preg_check: ['{n} dragtigheidstoets verskuldig', '{n} dragtigheidstoetse verskuldig'],
    dry_off: ['{n} droogmaak verskuldig', '{n} droogmaaks verskuldig'],
    calving: ['{n} kalwing verskuldig', '{n} kalwings verskuldig'],
    overdue: ['{n} agterstallige teelitem', '{n} agterstallige teelitems'],
    heifer_ready: ['{n} verse gereed vir teling', '{n} verse gereed vir teling'],
  },
}

const MORE = { en: '+{n} more', af: '+{n} meer' }
const MAX_TAGS_SHOWN = 3

function pushLanguage(language: unknown): Lang {
  return language === 'af' ? 'af' : 'en'
}

/** Title and body of one alert: up to three tags, then "+N more". */
function alertText(language: unknown, type: string, tags: string[]) {
  const lang = pushLanguage(language)
  const [one, many] = ALERT_TITLES[lang][type]
  const shown = tags.slice(0, MAX_TAGS_SHOWN).join(', ')
  const extra = tags.length - MAX_TAGS_SHOWN
  return {
    title: (tags.length === 1 ? one : many).replace('{n}', String(tags.length)),
    body: extra > 0 ? `${shown} ${MORE[lang].replace('{n}', String(extra))}` : shown,
  }
}

module.exports = { pushLanguage, alertText, TEST_PUSH }
