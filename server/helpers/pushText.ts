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

function pushLanguage(language: unknown): Lang {
  return language === 'af' ? 'af' : 'en'
}

module.exports = { pushLanguage, TEST_PUSH }
