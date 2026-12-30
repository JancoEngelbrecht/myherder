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

export default defineConfig(({ mode }) => ({
  define: {
    __APP_VERSION__: JSON.stringify(APP_VERSION),
  },
  plugins: [
    vue(),
    versionFile(),
    VitePWA({
      // 'prompt': a new version waits until the farmer taps Update or leaves a
      // form screen (see src/composables/useAppUpdate.ts) — never mid-form
      registerType: 'prompt',
      manifest: false, // we use our own public/manifest.json
      workbox: {
        // woff2: the app's own fonts, so the screen draws offline / on weak signal
        globPatterns: ['**/*.{js,css,html,ico,png,svg,woff2}'],
        // Import custom SW code for Background Sync
        importScripts: ['sw-custom.js'],
        // No runtime caching of /api: offline data lives in IndexedDB (Dexie),
        // farm-scoped. A URL-keyed SW cache would mix farms/logins and serve
        // stale answers as fresh.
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
