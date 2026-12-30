import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { VitePWA } from 'vite-plugin-pwa'
import { visualizer } from 'rollup-plugin-visualizer'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

// Phase 35: every build gets a version, sent with every API request (X-App-Version);
// dist/version.json tells the server which version is the newest.
// It must stay the same while the app's own files stay the same: it is part of the
// bundle, so a new value means a new app download and the update banner on every
// device. So no build time: the UTC date + short sha of the last commit that changed
// the app's sources (e.g. 2026-12-29.1442-0bd765df). Without full git history (a
// shallow clone makes its one commit look like it changed everything) it is a hash
// of those sources instead (src-1a2b3c4d).
const APP_SOURCES = ['src', 'public', 'index.html', 'vite.config.js', 'package-lock.json']
const NOT_APP = /(^|\/)(tests?|__tests__)\/|\.(test|spec)\.[jt]sx?$/

/**
 * Runs git without a shell (quoting differs between cmd.exe and sh). Without the GIT_*
 * variables a git hook sets (the pre-commit build): with GIT_DIR set, git takes this
 * folder for the repo root, so `src` would mean the root's src and the version
 * would come from the wrong commit.
 */
function git(...args) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))
  )
  return execFileSync('git', args, {
    cwd: import.meta.dirname,
    env,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
    .toString()
    .trim()
}

function commitVersion() {
  if (git('rev-parse', '--is-shallow-repository') !== 'false') return null
  const line = git('log', '-1', '--format=%ct-%h', '--', ...APP_SOURCES, ':(exclude)src/tests')
  const [seconds, sha] = line.split('-')
  if (!seconds || !sha) return null
  const iso = new Date(Number(seconds) * 1000).toISOString() // 2026-12-29T14:42:07.000Z
  return `${iso.slice(0, 10)}.${iso.slice(11, 13)}${iso.slice(14, 16)}-${sha}`
}

function filesUnder(path) {
  if (!statSync(path).isDirectory()) return [path]
  return readdirSync(path).flatMap((name) => filesUnder(join(path, name)))
}

function sourceHashVersion() {
  const root = import.meta.dirname
  const hash = createHash('sha256')
  const files = APP_SOURCES.flatMap((p) => filesUnder(join(root, p)))
    .map((f) => relative(root, f).split('\\').join('/'))
    .filter((f) => !NOT_APP.test(f))
    .sort()
  for (const f of files) {
    // Line endings differ between a Windows and a Linux checkout of the same commit
    hash
      .update(f)
      .update('\0')
      .update(readFileSync(join(root, f), 'utf8').replace(/\r\n/g, '\n'))
  }
  return `src-${hash.digest('hex').slice(0, 8)}`
}

function buildVersion() {
  try {
    const fromGit = commitVersion()
    if (fromGit) return fromGit
  } catch {
    /* no git: hash the sources */
  }
  return sourceHashVersion()
}

const APP_VERSION = buildVersion()

/** Writes dist/version.json once the bundle is written. */
function versionFile() {
  let outDir = 'dist'
  return {
    name: 'myherder-version-file',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir)
    },
    closeBundle() {
      writeFileSync(
        resolve(outDir, 'version.json'),
        `${JSON.stringify({ version: APP_VERSION })}\n`
      )
    },
  }
}

/**
 * Bundles for the lazy screens (src/router), by area. Shared code goes in two
 * bundles: `core` (what the app needs to start, reachable from main.ts without a
 * lazy import) and `shared` (used only by screens). Without them Rollup puts shared
 * code into whichever area bundle uses it, and the first screen would then load that
 * whole area too. Chart code goes with the analytics screens, its only user.
 */
const SCREEN_AREAS = [
  ['super', /\/src\/views\/(super\/|SuperAdminLoginView)/],
  ['admin', /\/src\/views\/admin\//],
  [
    'analytics',
    /\/src\/views\/(analytics\/|AnalyticsView)|\/src\/utils\/chartSetup|\/node_modules\/(chart\.js|chartjs-plugin-[^/]+|vue-chartjs|@kurkle)\//,
  ],
  ['help', /\/src\/views\/(help\/|Help)/],
  ['breeding', /\/src\/views\/(Breeding|LogBreeding|AnimalReproView)/],
  [
    'health',
    /\/src\/views\/(Issue|LogIssue|LogTreatment|OpenIssues|Treatment|AnimalIssue|AnimalTreatment|Withdrawal)/,
  ],
  ['milk', /\/src\/views\/Milk/],
  ['animals', /\/src\/views\/Animal/],
  ['account', /\/src\/views\/(Login|TwoFactor|Profile|Dashboard)/],
]

function screenBundle(id, { getModuleInfo }) {
  const path = id.split('\\').join('/')
  const area = SCREEN_AREAS.find(([, pattern]) => pattern.test(path))
  if (area) return area[0]
  return startsTheApp(id, getModuleInfo) ? 'core' : 'shared'
}

/**
 * Statically imported (a chain of plain imports) from the entry, main.ts. Walks the
 * importers until it meets the entry. Only complete answers are remembered: a "no"
 * after the whole walk, a "yes" whenever one is found (a "no" decided halfway through
 * an import cycle would be wrong).
 */
const startupCache = new Map()
function startsTheApp(id, getModuleInfo) {
  if (startupCache.has(id)) return startupCache.get(id)
  const seen = new Set([id])
  const todo = [id]
  let found = false
  while (todo.length && !found) {
    const current = todo.pop()
    const known = startupCache.get(current)
    if (known === false) continue // its importers were all walked already
    const info = getModuleInfo(current)
    if (known === true || info?.isEntry) found = true
    else
      for (const importer of info?.importers ?? []) {
        if (!seen.has(importer)) {
          seen.add(importer)
          todo.push(importer)
        }
      }
  }
  startupCache.set(id, found)
  return found
}

/** Fails the build if the start-up code imports the screens-only bundle (it would load at start). */
function checkBundles() {
  return {
    name: 'myherder-check-bundles',
    apply: 'build',
    generateBundle(_options, bundle) {
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== 'chunk' || !chunk.isEntry) continue
        const shared = chunk.imports.filter((f) => /(^|\/)shared-[^/]*\.js$/.test(f))
        if (shared.length) {
          this.error(`${chunk.fileName} imports ${shared.join(', ')} at start (see screenBundle)`)
        }
      }
    },
  }
}

export default defineConfig(({ mode }) => ({
  define: {
    __APP_VERSION__: JSON.stringify(APP_VERSION),
  },
  plugins: [
    vue(),
    versionFile(),
    checkBundles(),
    VitePWA({
      // 'prompt': a new version waits until the farmer taps Update or leaves a
      // form screen (see src/composables/useAppUpdate.ts) — never mid-form
      registerType: 'prompt',
      manifest: false, // we use our own public/manifest.json
      // Our own worker (src/sw.js) instead of a generated one: its install step keeps
      // the files an interrupted attempt already saved (src/sw/saveAppFiles.ts).
      // It imports public/sw-custom.js for background sync.
      // No runtime caching of /api: offline data lives in IndexedDB (Dexie),
      // farm-scoped. A URL-keyed SW cache would mix farms/logins and serve
      // stale answers as fresh.
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.js',
      injectManifest: {
        // woff2: the app's own fonts, so the screen draws offline / on weak signal
        globPatterns: ['**/*.{js,css,html,ico,png,svg,woff2}'],
        // Only shown when installing the app (manifest.json), never needed offline
        globIgnores: ['screenshots/**', 'icons/icon-512.png'],
        // One plain script: sw-custom.js is loaded with importScripts()
        rollupFormat: 'iife',
      },
    }),
    mode === 'analyze' &&
      visualizer({
        filename: 'dist/stats.html',
        open: true,
        gzipSize: true,
        brotliSize: true,
      }),
  ].filter(Boolean),

  // Fewer, bigger files (Kirslee 2026-12-30): the service worker saves the app one
  // file per round trip, so on weak signal the number of files sets how long the app
  // must stay open before it works without signal. One stylesheet instead of one per
  // screen; screens bundled by area, shared code in one core bundle.
  build: {
    cssCodeSplit: false,
    rollupOptions: {
      output: {
        manualChunks: screenBundle,
      },
    },
  },

  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
    },
  },

  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/tests/setup.ts'],
    include: ['src/**/*.{test,spec}.{js,ts,jsx,tsx}'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      include: ['src/**/*.{js,vue}'],
      exclude: ['src/tests/**', 'src/main.js'],
    },
  },
}))
