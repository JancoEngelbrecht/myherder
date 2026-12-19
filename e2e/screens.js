// The screens of gate D/F: where they are and when "the screen shows the phone's data".
// Every `shown` looks for the seeded data itself (a count, a tag, a value), never just for
// a page that has loaded; a spinner or an empty state is not shown.
const { litresOf } = require('../scripts/weak-signal-check.cjs')

const count = (page, selector) => page.locator(selector).count()
const text = async (page, selector) =>
  (await page.locator(selector).first().innerText({ timeout: 100 })).trim()
const attr = (page, selector, name) =>
  page.locator(selector).first().getAttribute(name, { timeout: 100 })

/**
 * `limit`: ms the screen must show within, on every profile (null: measured and listed only).
 * Milk and herd are phone-first since 26.2, the others since 26.3.
 */
const SCREENS = [
  {
    name: 'Milk recording',
    url: () => '/milk',
    limit: 1000,
    how: 'every cow in milk is listed (cards = seeded count), the cow milked earlier today shows her litres, and the cows on withdrawal (seeded: one) show their warning',
    shown: async (page, seed) =>
      (await count(page, '.milk-entry-card')) === seed.inMilk &&
      (!seed.milkedTag || (await litresOf(page, seed.milkedTag)) === String(seed.milkedLitres)) &&
      (await count(page, '.withdrawal-banner')) === seed.withdrawalCount,
  },
  {
    name: 'Herd list',
    url: () => '/animals',
    limit: 1000,
    how: 'the first page of the herd is listed (20 animal cards)',
    shown: async (page) => (await count(page, '.animal-card')) === 20,
  },
  {
    name: 'Dashboard',
    url: () => '/',
    limit: 1000,
    how: 'herd total, open-issue count and withdrawal count all equal the seeded numbers',
    shown: async (page, seed) =>
      Number(await attr(page, '.herd-card', 'data-herd-total')) === seed.herdTotal &&
      Number(await attr(page, '[data-issue-count]', 'data-issue-count')) === seed.openIssues &&
      Number(await attr(page, '[data-withdrawal-count]', 'data-withdrawal-count')) ===
        seed.withdrawalCount,
  },
  {
    name: 'Health issues',
    url: () => '/health-issues',
    limit: 1000,
    how: 'the open issues are listed (issue rows = seeded open issues)',
    shown: async (page, seed) => (await count(page, '.issue-item')) === seed.openIssues,
  },
  {
    name: 'Withdrawal list',
    url: () => '/withdrawal',
    limit: 1000,
    how: 'the cow on withdrawal is listed with her tag',
    shown: async (page, seed) =>
      (await count(page, `.withdrawal-card:has(.tag-number:text-is("${seed.withdrawalTag}"))`)) >=
      1,
  },
  {
    name: 'Breeding hub',
    url: () => '/breed',
    limit: 1000,
    how: 'the pregnant counter is above 0 (it starts at 0 while loading)',
    shown: async (page) => Number(await text(page, '.stat-pregnant .stat-num')) > 0,
  },
  {
    name: 'Breeding notifications',
    url: () => '/breed/notifications',
    limit: 1000,
    how: 'at least one due-alert row is listed',
    shown: async (page) => (await count(page, '.alert-row, .attention-row')) >= 1,
  },
  {
    name: 'Animal detail',
    url: (seed) => `/animals/${seed.treatedId}`,
    limit: 1000,
    how: 'the animal card shows her tag',
    shown: async (page, seed) => (await text(page, '.animal-hero-tag')) === seed.treatedTag,
  },
  {
    name: 'Treatments of one cow',
    url: (seed) => `/animals/${seed.treatedId}/treatments`,
    limit: 1000,
    how: 'her 3 treatments are listed',
    shown: async (page) => (await count(page, '.treatment-item')) === 3,
  },
  {
    name: 'Milk history',
    url: () => '/milk/history',
    limit: 1000,
    how: 'the first page of milk records is listed (exactly 20 cards, online and offline)',
    shown: async (page) => (await count(page, '.milk-record-card')) === 20,
  },
]

module.exports = { SCREENS }
