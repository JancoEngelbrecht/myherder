# Phase 36: The sync panel says what keeps a device from working without signal

> Master plan: [PLAN.md](../PLAN.md) → Phase 36. 36.1 built on branch `phase-36-1-offline-panel` (from main f0018805) in worktree `../myherder.worktrees/phase-37` (it has its own node_modules); the old branch `phase-36-www-offline-ready` only held these plan commits, now on main.

> **Waits, then builds from main (order agreed with the user, 2026-12-30).** 1) Phase 35 is deployed. 2) The "Tool not ready" session's fix for Kirslee's device (retry saving the app every 30 s while it's open, precache fewer files) is merged to main and deployed. 3) Only then build 36.1, starting from main as it stands: `git fetch && git rebase --onto origin/main 3e01f446 phase-36-www-offline-ready` (this branch holds only plan commits on top of `3e01f446`). **Don't** base it on `phase-35-app-versions`. 36.1 and the fix both touch the offline-save code (`useAppUpdate.ts`, service worker), so they're built one after the other. Before building, re-read `useAppUpdate.ts` and wherever the fix's retry lives: the step 2 hooks go next to it.

## Why

On 2026-12-30 Kirslee's device showed "Werk sonder sein: Nog nie reg nie" with signal and a last sync of 07:45:53. A minute later, offline, Chrome showed its "no internet" page. He uses **www.myherder.co.za**, the address the farm works on. Chrome hides `www.` in the address bar, so his first screenshot was very likely www too: her own address wasn't ready.

What we found (read-only checks on prod, 2026-12-30):

- The service worker itself is healthy: `sw.js` loads, and all 163 precached files answer 200 with the right type (≈ 0.9 MB). So "not ready" on his device is a device-side state we can't see from the server.
- "Ready" (`useOfflineReady.ts`) = service worker `active` **and** the farm's first download finished (`farmIsOnDevice`, which reads `syncMeta.lastPullTimestamp`). The panel's "Last sync" is that same value (`syncManager.ts` sets `lastSyncTime` from it). So his farm data was on the device, and **the app was not saved** (service worker not active). The panel shows one line, "Not ready yet", so it can't tell us why.

## Goal

The sync panel says _which_ part is missing and, if saving the app failed, _why_ (app not saved / saving / save failed + reason / browser can't save it / farm not downloaded). It also shows the address and the app version. Kirslee's next screenshot then tells us the cause.

### Out of scope

- The www / no-www question: parked, see the end of this plan.
- No migration, no Dexie version change, no API change, no server change.
- The update banner (Phase 35 Slice 4 owns it).

## Agent protocol

1. **Claim:** set the slice's status on the board to `IN PROGRESS (<agent/session>, <date>)` and commit only that line.
2. Work only in the files the slice **Owns**. `git add` owned paths only (other sessions keep uncommitted work in the main checkout; work in this worktree).
3. Tick the steps as they are done. Run the slice's **Verify** commands, all green.
4. Commit with the slice's message, then set the board status to `DONE (<sha>)` and add a line to the Progress Log.
5. Review is a separate `/code-review` session, never a self-review.

**Never touch:** `client/src/db/indexedDB.ts`, `client/src/services/api.ts`, `client/src/services/syncManager.ts`, `client/public/sw-custom.js`, `client/vite.config.js`, `client/src/components/molecules/UpdateBanner.vue` (Phase 35); `plans/slow-first-download.md` (Phase 31).

## Progress board

| Slice | What                                                    | Depends on                                             | Can run alongside | Status                 |
| ----- | ------------------------------------------------------- | ------------------------------------------------------ | ----------------- | ---------------------- |
| 36.1  | Sync panel says what is missing, why, address + version | Phase 35 deployed + retry fix merged (build from main) | none              | BUILT (review pending) |

---

## Slice 36.1: The sync panel says what is missing

**Owns:** `client/src/composables/useOfflineReady.ts`, `client/src/composables/useAppUpdate.ts` (only the `onRegisterError` hook), `client/src/components/molecules/SyncPanel.vue`, `client/src/i18n/en.json` + `af.json` (keys `sync.offlineReady*`, `sync.offlinePart*`, `sync.address*`), `client/src/tests/useOfflineReady.test.ts` (exists: extend it), `client/src/tests/useAppUpdate.test.ts`, `client/src/tests/SyncPanel.test.ts`, `docs/reference/offline-sync.md` (the "ready" sentence, line ~22).

### What already exists (don't rebuild)

`useOfflineReadyMessage` (mounted once by UpdateBanner) already calls `checkOfflineReady()` when the app finishes saving (`serviceWorker.ready`), on `controllerchange`, after every sync (`lastSyncTime`), on each screen change and when the app comes back to the front. `offlineReady` is a shared module ref, so the open panel already updates live. New parts ride on the same checks.

### Steps

- [x] **1. Report the parts, not just a yes/no.** In `useOfflineReady.ts`, next to `offlineReady` (keep it: the toast and the `downloading` hint use it), add `offlineParts = ref<{ app: 'saved' | 'saving' | 'failed' | 'missing' | 'unsupported'; farm: boolean; reason: string | null }>`, filled by `checkOfflineReady()`, in this order:
  - `unsupported`: `navigator.serviceWorker` is undefined, **or** `getRegistration()` throws (blocked storage). Today a throw is swallowed and reads as "missing".
  - `saved`: `registration.active`. An update downloading or waiting next to it still counts as saved (Phase 35 Slice 4 downloads updates while the old app stays saved).
  - `saving`: `registration.installing` or `registration.waiting`, without `active`.
  - `failed`: no active worker, and step 2 recorded a failure (registration error, or the installing worker ended `redundant`). `reason` = the error's `name` (e.g. `SecurityError`, `TypeError`, `QuotaExceededError`) or `'install'` for a redundant worker.
  - `missing`: none of the above (no registration yet, or no worker).
  - `farm`: `farmIsOnDevice(farmId)`, unchanged.
  - `offlineReady = app === 'saved' && farm`, the same rule as today.
- [x] **2. Catch why saving failed.** Two signals, both written to a small shared ref in `useOfflineReady.ts` (`appSaveError = ref<string | null>(null)`, with a setter), and both followed by `checkOfflineReady()`:
  - `useAppUpdate.ts`: add `onRegisterError(error)` to the existing `useRegisterSW({...})` options (next to Slice 4's `onRegisteredSW`), which calls the setter with `error?.name || 'register'`.
  - `useOfflineReady.ts`: in `checkOfflineReady()`, when it sees `registration.installing` without `active`, add a single `statechange` listener to that worker. On `redundant`, set `'install'`; on `activated`, clear the error. Only one listener per worker (keep it in a `WeakSet`). It ends with the worker, so there's nothing to clean up.
  - A later successful `active` clears the error (step 1 order: `saved` wins).
  - **Allow for the retry fix's repeated `register()`.** When there's no active worker, the fix calls `navigator.serviceWorker.register()` again (on a device whose first save failed, the registration is gone, so `registration.update()` fails silently). So: each call can bring a new registration and a new installing worker, and each worker gets its own single listener (the `WeakSet` handles that). A failure from the retry's `register()` must reach the same setter as `onRegisterError`, using whatever hook the fix exposes; don't add a second retry. The newest outcome wins: a retry that installs clears the error, and a retry that fails replaces the reason. Between retries the part may go `failed` → `saving` → `saved`, which is expected.
- [x] **3. SyncPanel lines.** Ready → one green "Ready" (as now). Not ready → one line per missing part under the "Work without signal" label. With `failed`, the reason shows after the text in small grey type (`.mono`, e.g. "(SecurityError)"):

  | Part              | en                                                                                             | af                                                                                                                 |
  | ----------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
  | app `missing`     | The app isn't saved on this device yet. Keep it open with signal.                              | Die toep is nog nie op hierdie toestel gestoor nie. Hou dit oop met sein.                                          |
  | app `saving`      | Saving the app on this device…                                                                 | Stoor die toep op hierdie toestel…                                                                                 |
  | app `failed`      | Saving the app on this device failed. Reload the app with signal.                              | Die toep kon nie op hierdie toestel gestoor word nie. Laai die toep weer met sein.                                 |
  | app `unsupported` | This browser can't save the app. Open MyHerder in Chrome or Samsung Internet, in a normal tab. | Hierdie blaaier kan nie die toep stoor nie. Maak MyHerder in Chrome of Samsung Internet oop, in 'n gewone oortjie. |
  | farm `false`      | The farm's data hasn't finished downloading. Keep the app open with signal.                    | Die plaas se data is nog nie klaar afgelaai nie. Hou die toep oop met sein.                                        |

  Remove `sync.offlineReadyNo` from both files (only SyncPanel and its tests use it). The `downloading` hint may switch from `!offlineReady` to `!offlineParts.farm`; behaviour must stay the same.

- [x] **4. Address and version rows.** Two info rows at the bottom of the info block:
  - "Address" / "Adres": `location.host`, so a screenshot shows which address is in use (Chrome hides `www.`; see Parked).
  - "App version" / reuse `profile.appVersion` (Phase 35) with `__APP_VERSION__`. Don't add a new version key.
- [x] **5. Tests.**
  - `useOfflineReady.test.ts` (extend; it already fakes `registration` and `controllerchange`): each `app` state × farm yes/no → `offlineParts` + `offlineReady`. `getRegistration` throwing → `unsupported`. Installing worker → `redundant` → `failed` with reason `install`; → `activated` → `saved`, error cleared. Only one listener per worker after several checks. Waiting update next to `active` → `saved`. Repeated register: first fails (reason set) → retry installs → `saved`, error cleared; first fails → retry fails with another error → `failed` with the newer reason.
  - `useAppUpdate.test.ts`: `onRegisterError` sets the reason (mock `useRegisterSW` already exists there).
  - `SyncPanel.test.ts`: rewrite the two tests that expect `sync.offlineReadyNo` (around lines 294 and 319). Each part shows its line (`data-test` `offline-part-app` / `offline-part-farm`), the failed reason shows, both lines when both are missing, a single "Ready" when ready, the address and version rows.
- [x] **6. Docs.** `offline-sync.md` line ~22: name the app states (incl. `failed` + reason and `unsupported` on a throw), the address and version rows, and that `onRegisterError` / `redundant` feed the reason.

### Verify

```bash
cd client && npx vitest run src/tests/useOfflineReady.test.ts src/tests/useAppUpdate.test.ts src/tests/SyncPanel.test.ts && npm run test:run
npm --prefix client run typecheck && npm run lint && npm run format:check && npm run knip
```

Manual, on a build (`npm run build`, then `npx vite preview` in `client/`), Chrome DevTools → Application → Service workers:

- Unregister, then open the sync panel → "The app isn't saved on this device yet".
- Reload with the panel open → "Saving the app…", then "Ready" without closing the panel.
- Network "Offline" during the first install (fresh profile) → "Saving … failed" with a reason.
- Address row shows `localhost:4173`, version row shows the build's version.

**Commit:** `feat(sync): sync panel says what keeps the device from working without signal`

**Ship:** after or with Phase 35 (no migration of its own). Rebuild `client/dist`, ask before pushing (milking times). Afterwards, ask Kirslee for a new screenshot of the sync panel, taken with signal.

---

## Parked: www vs myherder.co.za (not planned; revisit only if it causes trouble)

Facts from 2026-12-30, kept so nobody has to find them again:

- Both `https://www.myherder.co.za/` and `https://myherder.co.za/` serve the app (no redirect either way). A browser treats them as **two separate apps**: its own service worker, IndexedDB (farm data **and sync queue**), login, alert subscription and home-screen icon each.
- December access logs: 27 distinct IPs with www referers, 38 without (IPs, not devices; mobile IPs change). The farm works on **www**. The deploy workflow and its health check use the address without www.
- It only hurts when **one device uses both**: work saved on one address stays in that address's storage. Until it's decided, always share **www.myherder.co.za** (links, QR codes, WhatsApp, home-screen icons).

If it's ever picked up, the lessons:

- **A plain server redirect is unsafe.** It strands unsent work in the old address's queue. It can't reach devices whose service worker serves pages from cache. And a redirected `/sw.js` is rejected by the browser, so those devices could never update.
- **Safe way: the app moves itself.** On the old address, move (`location.replace`) only when online, not syncing, not on a `meta.form` screen, and every `myherder_db*` database on the device has an empty `syncQueue` (failed and other workers' entries included). Open them without a version; if `indexedDB.databases()` is missing, don't move. Unsubscribe the old address's push subscription first (otherwise alerts arrive twice). The farmer logs in once more and re-adds the home-screen icon; tokens never go in a URL.
- Only after the logs show the old address is unused: a server redirect for page navigations only, never `/api/*`, `/sw.js` or `/sw-custom.js`.

## Progress log

- 2026-12-30: plan written after Kirslee's screenshots. Cut to 36.1 the same day: he always uses www, so two addresses aren't the cause; the www move is parked (user decision).
- 2026-12-30: audited, PASS WITH CHANGES; fixes written in (test file exists, no duplicate re-check listeners, save-failure reason via `onRegisterError` + `redundant`, throw = unsupported, browser wording, old-key tests named, manual DevTools check). Phase 35 Slice 4 also edits `useAppUpdate.ts`, so 36.1 waits for Phase 35 and starts from its branch (user decision); adds a version row (`__APP_VERSION__`).
- 2026-12-30: order changed (user, via the coordinating session): Phase 35 deploys, then the "Tool not ready" retry fix lands on main, then 36.1 is built from main (not the Phase 35 branch). Step 2 now allows for the fix's repeated `register()`.
- 2026-12-30: prod access-log evidence (precache fetches = no-referrer /assets requests): Kirslee's phone (Android, 165.165.146.130) started the app save at 05:43 UTC, stopped after 78 files, started over at 05:49 and stopped at ~120. His PC (102.66.151.20) stopped at ~90 files at 09:08 while syncing until 09:51. Every request got 200/304, so the break is client-side or in transit and is never retried. December: 35 partial saves vs 23 complete. So 36.1's `failed` state and reason are exactly what's needed. Sent to the "Tool not ready" session (retry fix).
- 2027-01-02: 36.1 built from main f0018805. Changes from the plan: the retry fix already added `onRegisterError` and `onAppSaveError(listener)` to `useAppUpdate.ts` (with tests), so `useAppUpdate.ts` and its test are unchanged; `useOfflineReady.ts` subscribes to `onAppSaveError` at module level. Afrikaans says "app", not "toep" (the app's af texts were changed to "app"). The version is one small grey line (`profile.appVersion`) under the Address row, not a label/value row. The `downloading` hint is unchanged (still `!offlineReady`). **Outside the owned files (needed):** `e2e/slice264.js` read the old "Not ready yet" text: it now checks which part is missing (fresh = only the farm data, app last = only the app, slow = the farm data), and "app last" gained the Kirslee case: the app file fails every try (install gives up after its 3 tries) until the panel says "failed … (install)", then the file gets through and `keepSavingApp`'s retry saves the app: message once, panel "Ready"; `e2e/browser.js` collector gained `allowFailed` (requests a scenario makes fail on purpose). Checked: client 139 files / 2114 tests, typecheck, lint (the one old sync.ts warning), knip; format:check only the 8 old plan files main has too. Two deliberate breaks in `useOfflineReady.ts` (no one-listener guard; saved not clearing the failure) each fail a test. Prod-stack `--slice 26.4` 53/53 on the built app; screenshot `screens/s361/panel-save-failed.png` shows the orange failed line, "(install)", Address and App version. Next: /code-review in a separate session, then ship (ask first: milking).
- 2027-01-02: /code-review (3 important, all fixed): (1) an install that starts and breaks off between checks was never watched (quiet device, panel closed: "not saved yet" without a reason, the Kirslee case): `useAppUpdate.ts` gains `onAppSaveStarted(listener)`, called with the registration from `onRegisteredSW` and after each `keepSavingApp` `register()`; `useOfflineReady` watches its installing/waiting worker (and `updatefound`) from then on, and a worker already `redundant` when handed over counts as failed; (2) an installed (waiting) worker with none active is watched too; (3) reading `navigator.serviceWorker` itself may throw (blocked storage): guarded in `checkOfflineReady` (reads `unsupported`, never rejects) and in the message composable's setup. Found while testing the fix: one throwing save-start listener stopped the others and counted as a failed save in the retry; each listener now runs in its own try/catch. Tests: 5 new in useOfflineReady (incl. a hand-over with no check before the install ends; breaking the hand-over fails 2), 1 in useAppUpdate. e2e app last now opens the panel only once the browser dropped the failed save (asks the browser only): 54/54. Client 2120/2120 (one earlier full run had a MilkHistoryView timing flake; 3/3 alone and the rerun green).
