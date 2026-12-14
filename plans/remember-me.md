# Remember Me ("Stay logged in")

Status: COMPLETE

Port MyCultivar's "Stay logged in" login option to MyHerder. Approved 2026-12-14.

Reference implementation (read-only): `c:\projects\mycultivar`

- `server/routes/auth/session.ts` — `issueFullToken(userPayload, loginType, rememberMe)`
- `server/routes/auth/session.ts` — Joi `remember_me`, refresh preserves `decoded.remember_me`
- `client/src/views/LoginView.vue` — `.remember-row` checkbox + CSS (lines ~133-139, ~420-440)
- `client/src/stores/auth.ts` — `login()` / `loginPin()` `rememberMe` param

## Behaviour

- One checkbox on `LoginView` ("Stay logged in" / "Bly aangemeld"), shared by admin (password) and worker (PIN) tabs. **Default unticked.**
- Ticked → JWT expiry **90d**, payload carries `remember_me: true`.
- Unticked → unchanged: `jwtExpiryPassword` (24h) / `jwtExpiryPin` (7d).
- `/refresh` and `/switch-farm` preserve `remember_me` from the incoming token.
- Remember-me sessions get silently renewed on app open once the token is >24h old, so daily users never hit the 90-day wall.
- Revocation (`token_version`) and offline cached-JWT login keep working unchanged (offline uses token `exp`, so it naturally honours 90d).

## Out of scope

- Super-admin login — always goes through 2FA temp-token flow; 2FA endpoints (`confirm-2fa`, `verify-2fa` TOTP + recovery) stay fixed-expiry. `SuperAdminLoginView` gets no checkbox (matches MyCultivar).
- `POST /api/farms/:id/enter` — stays fixed 4h (support sessions).
- Server clamps `remember_me` to false for `super_admin` inside `issueFullToken` (also covers refresh/switch-farm and the SKIP_2FA dev path).
- Cookie-based auth migration (MyCultivar uses httpOnly cookies; MyHerder stays on Bearer + localStorage/IndexedDB).
- Changing non-remember refresh behaviour (still only refreshes <1h before expiry).

## Accepted risk

A lost phone that stays offline keeps a valid session for up to 90 days; `revoke-sessions` takes effect once it reconnects. Same as MyCultivar.

---

## Phase 1 — Remember-me login end to end (password + PIN)

### Server — `server/routes/auth/session.ts`

1. Add to both `loginSchema` and `pinLoginSchema`: `remember_me: Joi.boolean().optional()`.
   (Must be added — `validateBody` rejects unknown keys, otherwise new clients would get 400.)
2. Change helper:
   ```js
   const REMEMBER_ME_EXPIRY = '90d'
   function issueFullToken(userPayload, loginType, rememberMe = false) {
     // Super-admin sessions never get the extended lifetime (even if 2FA is skipped in dev)
     const remember = rememberMe && userPayload.role !== 'super_admin'
     const payload = { ...userPayload, login_type: loginType, remember_me: remember }
     const defaultExpiry = loginType === 'password' ? jwtExpiryPassword : jwtExpiryPin
     return jwt.sign(payload, jwtSecret, {
       expiresIn: remember ? REMEMBER_ME_EXPIRY : defaultExpiry,
     })
   }
   ```
   Put `REMEMBER_ME_EXPIRY` next to `TEMP_TOKEN_EXPIRY`.
3. `/login` → `issueFullToken(userPayload, 'password', !!remember_me)` (destructure `remember_me` from `value`). Super-admin 2FA branch untouched.
4. `/login-pin` → `issueFullToken(userPayload, 'pin', !!remember_me)`.
5. `/refresh` → `issueFullToken(userPayload, loginType, !!decoded.remember_me)`.
6. `/switch-farm/:farmId` → `issueFullToken(userPayload, loginType, !!req.user.remember_me)` (`req.user` is the full decoded JWT — see `server/middleware/auth`).
7. `confirm-2fa`, `verify-2fa` (both branches) — leave calls as-is (default `false`).
8. `server/routes/farms.ts` enter-farm — no change.

### Client

- `client/src/stores/auth.ts`
  - `login(username, password, farmCode?, rememberMe = false)` — `if (rememberMe) body.remember_me = true`.
  - `loginPin(username, pin, farmCode, rememberMe = false)` — same; only send the key when true.
- `client/src/views/LoginView.vue`
  - `const rememberMe = ref(false)`.
  - Checkbox below the active form (outside both `<form>`s so it is shared by both tabs), above `.lang-row`. Copy markup + CSS from MyCultivar `.remember-row` / `.remember-label` / `.remember-checkbox`, using MyHerder design tokens (`var(--primary)` accent-color, DM Sans). Checkbox must have a real `<label>` (accessible, ≥44px tap target).
  - Pass `rememberMe.value` as last arg in `handleAdminLogin` (~line 252) and `handlePinLogin` (~line 258).
- i18n: add `login.rememberMe` → en `"Stay logged in"`, af `"Bly aangemeld"` in `client/src/i18n/en.json` and `af.json` (`"login"` block, line ~9).

### Tests

`server/tests/auth.test.ts` (decode with `jwt.decode`; assert `exp - iat`):

- `/login` with `remember_me: true` → `exp - iat === 90*86400`, payload `remember_me === true`.
- `/login` without it → `exp - iat === 24*3600`, `remember_me === false`.
- `/login-pin` with `remember_me: true` → 90d; without → 7d.
- `/login` with `remember_me: 'yes'` → 400.
- `/refresh` with a remember token → new token 90d + `remember_me: true`.
- `/refresh` with a legacy token (no `remember_me` field) → default expiry.
- `/refresh` with remember token but bumped `token_version` → 401 `Token revoked` (revocation still beats 90d).
- `/switch-farm` with remember token → new token 90d (use existing farm-group fixtures in the switch-farm describe block).

`client/src/tests/LoginView.test.ts`:

- Checkbox renders, unticked by default.
- Ticked + admin submit → `authStore.login` called with `rememberMe === true`.
- Ticked + PIN submit → `authStore.loginPin` called with `true`.
- **Update existing** `toHaveBeenCalledWith` assertions that now receive a 4th arg (`false`).

`client/src/tests/auth.store.test.ts`:

- `login(..., true)` posts body with `remember_me: true`; `login(...)` omits the key.
- Same for `loginPin`.

### Verify

`npm test -- --testPathPattern=auth`, `cd client && npx vitest run src/tests/LoginView.test.ts src/tests/auth.store.test.ts`, `npm run lint`, `npm --prefix client run typecheck`.

---

## Phase 2 — Silent daily renewal for remember-me sessions

Problem: `hydrate()` only calls `refreshToken()` when <1h until expiry. A 90d token used daily would still expire on day 90.

### Client — `client/src/stores/auth.ts`, `hydrate()` (~line 110-116)

Replace the refresh condition with:

(illustrative — actual code uses constants REMEMBER_RENEWAL_AGE_MS / NEAR_EXPIRY_MS in client/src/stores/auth.ts)

```ts
const DAY_MS = 24 * 60 * 60 * 1000 // module-level constant
...
if (restoredPayload.exp) {
  const msUntilExpiry = restoredPayload.exp * 1000 - Date.now()
  const tokenAgeMs = restoredPayload.iat ? Date.now() - restoredPayload.iat * 1000 : 0
  const nearExpiry = msUntilExpiry < 60 * 60 * 1000
  const staleRemember = restoredPayload.remember_me === true && tokenAgeMs > DAY_MS
  if (nearExpiry || staleRemember) refreshToken().catch(() => {})
}
```

- Throttle is natural: a refreshed token has fresh `iat`, so max one refresh/day/device.
- `refreshToken()` already swallows offline failures and keeps the current token — no change.
- No server change (refresh already preserves `remember_me` from Phase 1).

### Tests — `client/src/tests/auth.store.test.ts`

- Hydrate with remember token, `iat` 2 days ago, `exp` 88 days ahead → `api.post('/auth/refresh')` called.
- Hydrate with remember token, `iat` 1 hour ago → refresh NOT called.
- Hydrate with non-remember token, `iat` 2 days ago, `exp` 5 days ahead → refresh NOT called.
- Refresh rejects (offline) → token/user unchanged, still authenticated.

Build test tokens as unsigned `header.payload.sig` strings with base64 JSON payload (`decodeToken` only `atob`s the middle part).

### Verify

`cd client && npx vitest run src/tests/auth.store.test.ts`, typecheck, lint.

---

## Phase 3 — Docs + build

- `CLAUDE.md` Auth section: mention optional `remember_me` on `/login` + `/login-pin` (90d JWT, preserved by refresh + switch-farm, silent daily renewal on app open; super-admin/2FA and enter-farm excluded).
- `MEMORY.md` (`C:\Users\JancoEngelbrecht\.claude\projects\c--projects-myherder\memory\MEMORY.md`): add `remember_me` to the JWT payload conventions note (token-issuing endpoints that must preserve it: login, login-pin, refresh, switch-farm).
- `PLAN.md`: mark sub-plan link `(COMPLETE)`.
- Full suites: `npm test`, `cd client && npm run test:run`, `npm run lint`, `npm run format:check`, `npm run knip`, `npm --prefix client run typecheck`.
- `npm run build` — rebuild `client/dist` before push.

## Failure modes covered

| Codepath       | Failure                                               | Covered by                             |
| -------------- | ----------------------------------------------------- | -------------------------------------- |
| `/refresh`     | drops `remember_me` → session silently shrinks to 24h | Phase 1 refresh test                   |
| `/switch-farm` | drops `remember_me`                                   | Phase 1 switch-farm test               |
| Joi schema     | field not whitelisted → all new-client logins 400     | Phase 1 login tests                    |
| Revocation     | 90d token outlives "revoke sessions"                  | Phase 1 token_version test             |
| `hydrate()`    | refresh storm on every open                           | Phase 2 "iat 1h ago → no refresh" test |
| `hydrate()`    | offline refresh logs user out                         | Phase 2 offline test                   |
