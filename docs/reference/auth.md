# Auth, roles and permissions

Moved out of `CLAUDE.md` (the rules most tasks need stay there). Keep this file current when the behaviour changes.

**Multi-Tenancy:** All tenant-scoped tables have `farm_id NOT NULL`. The `tenantScope` middleware (applied to all `/api/*` except auth/settings/announcements) extracts `farm_id` from JWT and sets `req.farmId`. Three roles: `super_admin` (cross-farm, no farm*id), `admin` (farm-scoped), `worker` (farm-scoped). Super-admin can "enter" a farm via `POST /api/farms/:id/enter` (4h scoped JWT). Frontend stores original token and restores on exit. IndexedDB is farm-scoped (`myherder_db*<farmId>`).

**Auth:** Two login modes — admin password (`POST /api/auth/login`, 24h JWT) and worker PIN (`POST /api/auth/login-pin`, 7d JWT, PIN is exactly 4 digits). Login accepts optional `farm_code`; PIN login requires it. Optional TOTP 2FA (setup-2fa, confirm-2fa, verify-2fa endpoints). `POST /api/auth/refresh` renews a valid JWT (auto-called on app open when <1h from expiry, or — for remember-me tokens — once the token is older than 24h). **Remember me:** optional `remember_me` boolean on `POST /api/auth/login` and `/login-pin` issues a 90d JWT carrying a `remember_me: true` claim (instead of 24h/7d); `/refresh` and `/switch-farm` preserve it. TOTP 2FA is super_admin-only, and those logins ignore `remember_me` (server clamps it to normal expiry); `confirm-2fa`/`verify-2fa` and `POST /api/farms/:id/enter` stay fixed-expiry. Offline login falls back to the cached JWT in IndexedDB if not expired; for remember-me tokens this honours the 90d `exp`, so a lost phone that stays offline keeps a valid session until it reconnects and `revoke-sessions` takes effect. JWT payload includes `{ id, username, full_name, role, permissions[], language, farm_id, remember_me? }`. Admin role bypasses permission checks; workers need specific permissions (e.g., `can_manage_animals`). Token versioning: auth middleware checks `token_version` per request to support session revocation. **Permissions follow the user row (Phase 27):** the auth middleware takes `role` and `permissions` from the `users` row it already reads, not from the token, so an admin's change applies on the worker's next request (REST and sync push). When they differ from the token the answer carries `X-Session-Refresh: 1`; the app (`services/api.ts` interceptor) then calls `refreshToken()` quietly, at most once a minute and never for the `/auth/refresh` answer itself, so menus follow without a new login. When the renewed login may read something new (`gainedRead()`: a permission added, or made admin) the next pull is a full one (`requestFullPull()`), because incremental pulls never bring older records. Super-admin tokens (also farm-entered ones) are left as they are. `revoke-sessions` stays the way to log someone out now. Test helpers: `workerTokenWith(perms)` is async and creates a worker row per permission set (`workerIdFor(perms)` gives its id). Token stored in both localStorage and IndexedDB.

**Permission Enforcement:** The `authorize(permission)` middleware in `server/middleware/authorize.js` gates write routes by permission. Admin role auto-bypasses. Route → permission mapping:
| Permission | Routes gated |
|---|---|
| `can_record_milk` | POST/PUT/DELETE `/api/milk-records` |
| `can_log_issues` | POST `/api/health-issues`, PATCH status, POST comments |
| `can_log_treatments` | POST/DELETE `/api/treatments` |
| `can_log_breeding` | POST `/api/breeding-events`, PATCH dismiss/dismiss-batch |
| `can_view_analytics` | All `/api/analytics/*` (router.use level) |

Frontend: `authStore.hasPermission(perm)` checks permission (admin always true). Routes use `meta.requiresPermission`. BottomNav and DashboardView hide items when worker lacks permission.

## Endpoints

- **Read-mirrors-write model:** GET routes require the same permission as their corresponding write routes. Workers only see data for features they have permission to use. Sync pull (`/api/sync/pull`) also filters entities by permission — unpermitted entity keys are omitted entirely. **Exception:** `GET /api/milk-records/withdrawals` and the pull's `milkWithdrawals` give every milker the cow and the date of a milk withdrawal, nothing else of the treatment.
- `POST /api/farms/:id/enter` — super-admin only; issues 4h farm-scoped JWT for cross-farm management
- `POST /api/farms/:id/revoke-all-sessions` — super-admin only; bumps `token_version` for all farm users
- `POST /api/users/:id/revoke-sessions` — admin only; bumps individual user's `token_version`
- `GET /api/auth/my-farms` — authenticated (farm-scoped JWT); returns farms the user can switch to, **filtered by farm group membership** — only returns farms in the same group as current farm. Returns `[{ id, name, code }]`
- `POST /api/auth/switch-farm/:farmId` — authenticated (farm-scoped JWT); issues new scoped JWT for target farm. **Verifies farm group membership** (target must be in same group as current farm) + creates audit log entry. Returns `{ token }`
