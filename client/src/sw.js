// The service worker (vite-plugin-pwa injectManifest: built to dist/sw.js).
// It does what the Workbox-generated worker did (precache + routes, cleanup of old
// caches, SKIP_WAITING for the Update banner, sw-custom.js for background sync),
// except the install step: saveAppFiles() keeps files saved by an attempt that broke
// off and downloads several at once (see src/sw/saveAppFiles.ts).
import { PrecacheController, PrecacheRoute, cleanupOutdatedCaches } from 'workbox-precaching'
import { NavigationRoute, registerRoute } from 'workbox-routing'
import { saveAppFiles } from './sw/saveAppFiles'

// Background sync, the activate claim and the old-build switch (public/sw-custom.js)
self.importScripts('sw-custom.js')

// The Update banner (registerType 'prompt') asks the waiting worker to take over
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting()
})

const precache = new PrecacheController()
precache.addToCacheList(self.__WB_MANIFEST)

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await self.caches.open(precache.strategy.cacheName)
      const files = [...precache.getURLsToCacheKeys()].map(([url, key]) => ({ url, key }))
      await saveAppFiles(files, cache, self.fetch.bind(self))
    })()
  )
})

// Drops files of older versions from the cache (Workbox's own activate step)
self.addEventListener('activate', (event) => precache.activate(event))
cleanupOutdatedCaches()

registerRoute(new PrecacheRoute(precache))
registerRoute(new NavigationRoute(precache.createHandlerBoundToURL('index.html')))
