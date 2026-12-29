import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { VitePWA } from 'vite-plugin-pwa'
import { visualizer } from 'rollup-plugin-visualizer'
import { execSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

// Phase 35: every build gets a version, UTC build time + git short sha
// (e.g. 2026-12-29.1442-0bd765df). Sent with every API request (X-App-Version);
// dist/version.json tells the server which version is the newest.
function gitSha() {
  try {
    return execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim()
  } catch {
    return 'nogit'
  }
}

function buildVersion(now = new Date()) {
  const iso = now.toISOString() // 2026-12-29T14:42:07.123Z
  return `${iso.slice(0, 10)}.${iso.slice(11, 13)}${iso.slice(14, 16)}-${gitSha() || 'nogit'}`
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
