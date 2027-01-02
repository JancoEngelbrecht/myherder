# Dairy Farm Management App — Final Project Plan

---

## Summary of Decisions

| Decision     | Choice                                | Rationale                                               |
| ------------ | ------------------------------------- | ------------------------------------------------------- |
| Architecture | Progressive Web App (PWA)             | Works on PC + phone, offline-capable, one codebase      |
| Frontend     | Vue 3 (Composition API) + vue-i18n    | Reactive, lightweight, bilingual EN/AF support          |
| Backend      | Node.js + Express                     | Same language as frontend, cPanel compatible            |
| Database     | MySQL via Knex.js ORM                 | cPanel standard, ORM makes it migration-proof           |
| Auth         | Self-managed, bcrypt + JWT            | Appropriate for 4 private users, no external dependency |
| Offline      | Service Worker + IndexedDB (Dexie.js) | Truly critical — workers often have no signal           |
| Hosting      | Single cPanel Node.js app             | Serves both API and static Vue build                    |
| Language     | English + Afrikaans (user-selectable) | Workers choose their preferred language                 |

---

## Architecture Overview

```
┌─────────────────────────────────────────────────────────┐
│                    cPanel Server                         │
│  ┌───────────────────────────────────────────────────┐  │
│  │              Node.js + Express                     │  │
│  │                                                    │  │
│  │  GET /              → serves Vue PWA (static)      │  │
│  │  GET /api/cows      → REST API                     │  │
│  │  POST /api/sync     → offline sync endpoint        │  │
│  │  POST /api/auth     → login/token                  │  │
│  │                                                    │  │
│  │  ┌──────────┐                                      │  │
│  │  │  MySQL   │  ← Knex.js ORM (migration-proof)    │  │
│  │  └──────────┘                                      │  │
│  └───────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────┘

┌──────────────────────────┐   ┌──────────────────────────┐
│   PC (Milking Parlor)    │   │   Phone (Field Worker)   │
│                          │   │                          │
│  Vue 3 PWA               │   │  Vue 3 PWA               │
│  ├── Service Worker       │   │  ├── Service Worker       │
│  ├── IndexedDB (offline)  │   │  ├── IndexedDB (offline)  │
│  └── Sync queue           │   │  └── Sync queue           │
│                          │   │                          │
│  Installed via browser    │   │  Installed via browser    │
│  Looks like native app    │   │  Looks like native app    │
└──────────────────────────┘   └──────────────────────────┘
```

### How Offline Sync Works

```
1. Worker logs data (no signal)
   → Saved to IndexedDB with a UUID + timestamp
   → Added to "sync queue" in IndexedDB
   → Worker sees confirmation immediately

2. Device gets signal (WiFi at farmhouse, etc.)
   → Service Worker detects connectivity
   → Reads sync queue from IndexedDB
   → POST /api/sync with all queued changes
   → Server processes each change with conflict resolution
   → Server responds with any changes from other devices
   → IndexedDB updated, sync queue cleared

3. Conflict Resolution (last write wins with safeguards)
   → Each record has an updated_at timestamp
   → If server version is newer, server wins
   → If client version is newer, client wins
   → Deletions are soft-deletes (never lose data)
```

**Key principle:** Every write goes to IndexedDB FIRST, then syncs. The app never depends on the server being reachable.

---

## Database Schema

### Entity Relationship Diagram

```
users ──────────────────────────────────┐
  │                                     │
  │ (created_by / administered_by /     │
  │  recorded_by)                       │
  ▼                                     │
cows ◄──── health_issues ◄──── treatments
  │ ▲            │                  │
  │ │ sire_id    │                  ▼
  │ │ dam_id     │            medications (lookup)
  │ └───┘        │
  │              │
  ├── milk_records
  │   (litres per session, auto-save,
  │    flashes RED if on withdrawal)
  │
  ├── breeding_events
  │   (heat, AI, bull service, preg check,
  │    calving, auto-calculated dates)
  │
  ▼              ▼
sync_log         audit_log
```

### Table Definitions

#### `users`

```sql
CREATE TABLE users (
  id            VARCHAR(36) PRIMARY KEY,       -- UUID
  username      VARCHAR(50) NOT NULL UNIQUE,
  pin_hash      VARCHAR(255),                  -- bcrypt hash (workers)
  password_hash VARCHAR(255),                  -- bcrypt hash (admin)
  full_name     VARCHAR(100) NOT NULL,
  role          ENUM('admin', 'worker') NOT NULL DEFAULT 'worker',
  permissions   JSON,                          -- feature-level access control
  language      ENUM('en', 'af') DEFAULT 'en',
  is_active     BOOLEAN DEFAULT TRUE,
  created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at    DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
```

**Permission model (stored in JSON):**

```json
{
  "can_log_issues": true,
  "can_log_treatments": true,
  "can_log_breeding": true,
  "can_record_milk": true,
  "can_view_dashboard": false,
  "can_view_analytics": false,
  "can_view_reports": false,
  "can_manage_cows": false,
  "can_manage_medications": false,
  "can_manage_users": false
}
```

Default worker: log issues + treatments + breeding + milk. Admin: everything.

#### `cows`

```sql
CREATE TABLE cows (
  id            VARCHAR(36) PRIMARY KEY,       -- UUID
  tag_number    VARCHAR(20) NOT NULL UNIQUE,    -- ear tag
  name          VARCHAR(50),                    -- optional name
  date_of_birth DATE,
  breed         VARCHAR(50),
  sex           ENUM('cow', 'bull') DEFAULT 'cow',
  status        ENUM('active', 'dry', 'sold', 'deceased') DEFAULT 'active',
  sire_id       VARCHAR(36) NULL REFERENCES cows(id),   -- father (bull)
  dam_id        VARCHAR(36) NULL REFERENCES cows(id),    -- mother (cow)
  notes         TEXT,
  created_by    VARCHAR(36) REFERENCES users(id),
  created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at    DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at    DATETIME NULL                   -- soft delete
);
```

#### `medications`

```sql
CREATE TABLE medications (
  id                    VARCHAR(36) PRIMARY KEY,
  name                  VARCHAR(100) NOT NULL,
  active_ingredient     VARCHAR(100),
  withdrawal_milk_hours INT NOT NULL DEFAULT 0,
  withdrawal_meat_days  INT NOT NULL DEFAULT 0,
  default_dosage        VARCHAR(100),
  unit                  VARCHAR(20),
  notes                 TEXT,
  is_active             BOOLEAN DEFAULT TRUE,
  created_at            DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at            DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
```

#### `health_issues`

```sql
CREATE TABLE health_issues (
  id             VARCHAR(36) PRIMARY KEY,
  cow_id         VARCHAR(36) NOT NULL REFERENCES cows(id),
  reported_by    VARCHAR(36) NOT NULL REFERENCES users(id),
  issue_type     ENUM('lameness', 'mastitis', 'respiratory', 'digestive',
                      'fever', 'bad_milk', 'eye', 'calving', 'other') NOT NULL,
  severity       ENUM('low', 'medium', 'high') DEFAULT 'medium',
  affected_teats JSON,                           -- e.g., ["front_left", "rear_right"]
  description    TEXT,
  observed_at    DATETIME NOT NULL,
  status         ENUM('open', 'treating', 'resolved') DEFAULT 'open',
  resolved_at    DATETIME NULL,
  created_at     DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at     DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  synced_at      DATETIME NULL
);
```

#### `treatments`

```sql
CREATE TABLE treatments (
  id                    VARCHAR(36) PRIMARY KEY,
  health_issue_id       VARCHAR(36) REFERENCES health_issues(id),
  cow_id                VARCHAR(36) NOT NULL REFERENCES cows(id),
  medication_id         VARCHAR(36) NOT NULL REFERENCES medications(id),
  administered_by       VARCHAR(36) NOT NULL REFERENCES users(id),
  dosage                VARCHAR(50),
  cost                  DECIMAL(10,2),
  treatment_date        DATETIME NOT NULL,
  withdrawal_end_milk   DATETIME,               -- auto-calculated
  withdrawal_end_meat   DATETIME,               -- auto-calculated
  is_vet_visit          BOOLEAN DEFAULT FALSE,
  vet_name              VARCHAR(100),
  notes                 TEXT,
  created_at            DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at            DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  synced_at             DATETIME NULL
);
```

#### `milk_records`

```sql
CREATE TABLE milk_records (
  id              VARCHAR(36) PRIMARY KEY,
  cow_id          VARCHAR(36) NOT NULL REFERENCES cows(id),
  recorded_by     VARCHAR(36) NOT NULL REFERENCES users(id),
  session         ENUM('morning', 'afternoon', 'evening') NOT NULL,
  litres          DECIMAL(6,2) NOT NULL,
  recording_date  DATE NOT NULL,
  milk_discarded  BOOLEAN DEFAULT FALSE,
  discard_reason  VARCHAR(255),
  notes           TEXT,
  created_at      DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at      DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  synced_at       DATETIME NULL,
  UNIQUE KEY unique_cow_session_date (cow_id, session, recording_date)
);
```

#### `breeding_events`

```sql
CREATE TABLE breeding_events (
  id                    VARCHAR(36) PRIMARY KEY,
  cow_id                VARCHAR(36) NOT NULL REFERENCES cows(id),
  event_type            ENUM('heat_observed', 'ai_insemination', 'bull_service',
                             'preg_check_positive', 'preg_check_negative',
                             'calving', 'abortion') NOT NULL,
  event_date            DATETIME NOT NULL,
  sire_id               VARCHAR(36) NULL REFERENCES cows(id),
  semen_id              VARCHAR(100),
  inseminator           VARCHAR(100),
  heat_signs            JSON,
  preg_check_method     ENUM('manual', 'ultrasound', 'blood_test') NULL,
  calving_details       JSON,
  cost                  DECIMAL(10,2),
  expected_next_heat    DATE,                    -- auto: event_date + 21 days
  expected_preg_check   DATE,                    -- auto: event_date + 35 days
  expected_calving      DATE,                    -- auto: event_date + 283 days
  expected_dry_off      DATE,                    -- auto: expected_calving - 60 days
  notes                 TEXT,
  recorded_by           VARCHAR(36) REFERENCES users(id),
  created_at            DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at            DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  synced_at             DATETIME NULL
);
```

#### `sync_log`

```sql
CREATE TABLE sync_log (
  id            VARCHAR(36) PRIMARY KEY,
  user_id       VARCHAR(36) REFERENCES users(id),
  device_id     VARCHAR(100),
  action        ENUM('push', 'pull') NOT NULL,
  records_count INT,
  status        ENUM('success', 'partial', 'failed'),
  error_message TEXT,
  synced_at     DATETIME DEFAULT CURRENT_TIMESTAMP
);
```

#### `audit_log`

```sql
CREATE TABLE audit_log (
  id          VARCHAR(36) PRIMARY KEY,
  user_id     VARCHAR(36) REFERENCES users(id),
  action      VARCHAR(50) NOT NULL,
  entity_type VARCHAR(50),
  entity_id   VARCHAR(36),
  old_values  JSON,
  new_values  JSON,
  created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
);
```

### Why UUIDs Instead of Auto-Increment IDs

Multiple devices create records offline. Auto-increment IDs would collide. UUIDs are generated client-side and are globally unique — no coordination needed.

---

## Folder Structure

```
dairy-farm-app/
├── package.json
│
├── server/
│   ├── index.js                        # Express entry point
│   ├── config/
│   │   ├── database.js                 # Knex connection config
│   │   └── env.js                      # Environment variables
│   ├── middleware/
│   │   ├── auth.js                     # JWT verification
│   │   ├── authorize.js                # Permission checking
│   │   └── errorHandler.js             # Centralized error handling
│   ├── routes/
│   │   ├── auth.js                     # Login, token refresh
│   │   ├── cows.js                     # CRUD cows
│   │   ├── healthIssues.js             # CRUD health issues
│   │   ├── treatments.js               # CRUD treatments + withdrawal calc
│   │   ├── medications.js              # CRUD medications
│   │   ├── milkRecords.js              # CRUD milk records (auto-save)
│   │   ├── breedingEvents.js           # CRUD breeding events + auto-calc
│   │   ├── users.js                    # User management (admin)
│   │   ├── sync.js                     # Offline sync endpoint
│   │   ├── analytics.js                # Analytics aggregation endpoints
│   │   └── reports.js                  # PDF/Excel generation
│   ├── services/
│   │   ├── withdrawalService.js        # Withdrawal period calculation
│   │   ├── breedingService.js          # Reproductive date calculations
│   │   ├── analyticsService.js         # Stats aggregation
│   │   ├── syncService.js              # Sync conflict resolution
│   │   └── reportService.js            # PDF/Excel generation
│   └── migrations/
│       ├── 001_create_users.js
│       ├── 002_create_cows.js
│       ├── 003_create_medications.js
│       ├── 004_create_health_issues.js
│       ├── 005_create_treatments.js
│       ├── 006_create_milk_records.js
│       ├── 007_create_breeding_events.js
│       ├── 008_create_sync_log.js
│       └── 009_create_audit_log.js
│
├── client/
│   ├── index.html
│   ├── vite.config.js
│   ├── public/
│   │   ├── manifest.json               # PWA manifest
│   │   ├── sw.js                       # Service Worker
│   │   └── icons/                      # App icons (various sizes)
│   └── src/
│       ├── main.js
│       ├── App.vue
│       ├── router/
│       │   └── index.js
│       ├── stores/                     # Pinia stores
│       │   ├── auth.js
│       │   ├── cows.js
│       │   ├── healthIssues.js
│       │   ├── treatments.js
│       │   ├── milkRecords.js
│       │   ├── breedingEvents.js
│       │   ├── analytics.js
│       │   └── sync.js
│       ├── db/
│       │   └── indexedDB.js            # Dexie.js wrapper
│       ├── services/
│       │   ├── api.js                  # Axios instance + interceptors
│       │   └── syncManager.js          # Offline sync logic
│       ├── i18n/
│       │   ├── index.js
│       │   ├── en.json
│       │   └── af.json
│       ├── views/
│       │   ├── LoginView.vue
│       │   ├── DashboardView.vue
│       │   ├── CowListView.vue
│       │   ├── CowDetailView.vue       # Info, lineage, repro summary, treatments
│       │   ├── LogIssueView.vue         # Big buttons, teat selector, quick log
│       │   ├── LogTreatmentView.vue
│       │   ├── MilkRecordingView.vue    # Auto-save, search, withdrawal alerts
│       │   ├── BreedingHubView.vue      # Quick actions, stats, alerts, events
│       │   ├── LogBreedingView.vue      # Log heat/AI/bull/preg check
│       │   ├── CowReproView.vue         # Per-cow reproduction timeline
│       │   ├── WithdrawalListView.vue   # Cows on withdrawal with countdowns
│       │   ├── AnalyticsView.vue        # Charts, stats, predictions
│       │   ├── ReportsView.vue          # Report selection + export
│       │   └── admin/
│       │       ├── UserManagement.vue
│       │       └── MedicationManagement.vue
│       └── components/
│           ├── CowCard.vue
│           ├── CowSearchDropdown.vue    # Reusable searchable cow selector
│           ├── TeatSelector.vue         # 4-button udder diagram
│           ├── WithdrawalBanner.vue     # Red alert banner
│           ├── WithdrawalFlash.vue      # Full-screen red flash overlay
│           ├── MilkEntryCard.vue        # Auto-save milk input per cow
│           ├── BreedingEventCard.vue    # Breeding event display
│           ├── GestationProgressBar.vue # Visual pregnancy progress
│           ├── QuickActionButton.vue
│           ├── SyncIndicator.vue
│           └── LanguageToggle.vue
│
└── README.md
```

---

## Authentication & Authorization

### Login Flow

```
ADMIN (Father):
  username + password → POST /api/auth/login
  → bcrypt compare → JWT token (24h expiry)
  → stored in IndexedDB (not localStorage, for offline)

WORKER:
  username + PIN (4-6 digits) → POST /api/auth/login-pin
  → bcrypt compare → JWT token (7 day expiry)
  → stored in IndexedDB

OFFLINE LOGIN:
  → JWT + user profile cached in IndexedDB
  → If token still valid, user can work offline
  → If expired, must connect to refresh
```

### Security Measures

- All passwords/PINs hashed with bcrypt (cost factor 12)
- JWT tokens with expiration
- HTTPS enforced (cPanel free Let's Encrypt SSL)
- Rate limiting on login endpoints (prevent PIN brute-force)
- PIN lockout after 5 failed attempts
- Soft deletes everywhere (no data loss ever)
- Audit log tracks every change with who/when
- Input validation on ALL API endpoints (Joi)
- SQL injection prevented (Knex parameterized queries)
- XSS prevented (Vue auto-escapes by default)
- CORS configured (only allow your domain)
- Environment variables for secrets (never in code)

---

## Key Feature Specifications

### Withdrawal Period Logic (Critical Compliance)

```
When a treatment is logged:

1. Look up medication.withdrawal_milk_hours (e.g., 96 hours)
2. Look up medication.withdrawal_meat_days (e.g., 28 days)
3. Calculate:
   withdrawal_end_milk = treatment_date + withdrawal_milk_hours
   withdrawal_end_meat = treatment_date + withdrawal_meat_days

4. If cow has MULTIPLE active treatments:
   → Use the LATEST withdrawal_end date (most conservative)

5. On Withdrawal Alert screen and Milk Recording:
   → Query: treatments WHERE withdrawal_end_milk > NOW()
   → Display with BIG RED styling, impossible to miss

6. During Milk Recording:
   → If cow is on withdrawal, card flashes red with warning bar
   → Worker can still record litres but auto-marked as discarded
   → Discard reason auto-filled with medication and date
```

### Milk Recording — Auto-Save Behavior

```
1. Worker opens Milk Recording → selects session (morning/afternoon/evening)
2. Can search for specific cow by tag # or name
3. All active cows for the session are listed
4. Worker types litres into input field
5. After 1.5 seconds of no typing (debounce):
   → Record auto-saves to IndexedDB immediately
   → If online, syncs to server
   → Visual badge: "Saving..." → "✓ Saved" → "✓ Synced"
6. NO SAVE BUTTON — data is never lost even if worker walks away
7. Withdrawal cows: card flashes red, litres auto-marked as discarded
8. Dry cows: input disabled, greyed out
9. Summary at bottom: "X of Y recorded • Z discarded"
```

### Breeding & Reproduction Calculations

```
Key constants:
- Estrous cycle: ~21 days (range 17-24)
- Gestation: ~283 days (range 279-287)
- Postpartum interval: ~55 days (first-calver: ~65 days)
- Preg check timing: ~35 days after service
- Dry-off: ~60 days before expected calving
- Voluntary waiting period: ~50 days post-calving

When AI or Bull Service is logged:
  → expected_next_heat = event_date + 21 days
  → expected_preg_check = event_date + 35 days
  → expected_calving = event_date + 283 days
  → expected_dry_off = expected_calving - 60 days

When Heat Observed is logged:
  → expected_next_heat = event_date + 21 days (if not bred)

When Calving is logged:
  → Update cow status
  → Postpartum end: calving_date + 55 days (or 65 for first-calver)
  → Expected first heat: calving_date + 55 days
```

### Navigation & Breeding Event Flow

```
Entry points to log breeding events:
  1. Dashboard → "Breeding & Repro" quick action → Breeding Hub
  2. Breeding Hub → quick action buttons: "Log Heat", "Log AI", "Log Bull Service", "Log Preg Check"

From Cow Detail page:
  → Female cows show "Reproduction" summary section
  → Tappable → opens Cow Reproduction Timeline
  → That page has "Log Event for This Cow" (pre-fills cow, skips search)

Anyone can log any breeding event (no permission restrictions).

Bottom nav: Home | Cows | Log | Milk | Breed
```

---

## Analytics & Reports

### Analytics Page — Phased Build

**Phase 1 (MVP — included with initial build):**

- Total cows by status (active, dry, sold, deceased)
- Unhealthiest cows — most health issues / treatments in last 90 days (culling candidates)

**Phase 6 (full analytics):**

- Seasonal issue predictor — "Based on past data, expect more [issue type] in the next 2 months" (group health_issues by month and issue_type across all years, show top issues for upcoming 2 calendar months)
- Milk production — total litres per month, trend chart
- Top performing cows — ranked by average daily litres
- Milk wasted — litres discarded due to withdrawal per month + estimated cost
- Breeding overview — pregnant vs open cow count, expected calvings per month
- Treatment costs — total medication spend per month
- Cow health score — composite metric based on issues, treatments, recovery time

### Report Exports (Phase 6)

All reports filterable by date range, exportable as PDF and Excel:

| Report                  | Contents                                                                |
| ----------------------- | ----------------------------------------------------------------------- |
| Treatment History       | All treatments by cow, date, medication, dosage, cost, who administered |
| Withdrawal Compliance   | Proof all withdrawal periods were respected, any discarded milk logged  |
| Medication Usage        | Which medications used, quantities, total cost                          |
| Milk Production         | Daily/monthly litres per cow and total, averages, trends                |
| Breeding & Reproduction | AI events, pregnancy rates, calving dates, services per conception      |
| Herd Health Summary     | Issues by type and severity, resolution times, seasonal patterns        |

---

## Phased Build Plan

### Phases 1–5: COMPLETE

All core features are built and working:

- **Phase 1**: Backend foundation (Express, Knex, Auth, Cow CRUD, basic analytics)
- **Phase 2**: Vue 3 PWA frontend (cow registry, IndexedDB, i18n)
- **Phase 3**: Medications, treatments, withdrawal engine
- **Phase 4**: Health issue logging (quick log, teat selector, issue types)
- **Phase 4B**: Milk recording (auto-save, withdrawal alerts, discard tracking)
- **Phase 4C**: Breeding & reproduction (breeding hub, auto-dates, breed types, life phases, dry-off, post-calving flow)
- **Phase 5**: Offline sync engine (queue, push/pull, background sync, offline login)
- **Cross-cutting**: Feature flags, code quality tooling, breeding hub redesign

Completed sub-plans: [breeding-v2](plans/breeding-v2.md), [offline-sync](plans/offline-sync.md), [feature-flags](plans/feature-flags.md), [breeding-hub-redesign](plans/breeding-hub-redesign.md), [animal-tag-reuse](plans/animal-tag-reuse.md)

---

### Phase 7: Admin Settings + User Management — NOT STARTED (do first)

**Goal:** Admin can manage users, permissions, app settings, data export, and audit trail.

> Sub-plan: [plans/phase-7-admin.md](plans/phase-7-admin.md)

| Sub-phase | Scope                                                                   |
| --------- | ----------------------------------------------------------------------- |
| 7.1       | User CRUD API (GET/POST/PATCH/DELETE /api/users)                        |
| 7.2       | User Management UI (list, add/edit worker, PIN, permissions checkboxes) |
| 7.3       | App Settings (farm name, default language — migration + API + UI)       |
| 7.4       | Data Export (JSON dump download, admin-only)                            |
| 7.5       | Audit Log (migration + helper + API + admin viewer UI)                  |

Already complete from earlier phases: Medication management (Phase 3), Feature flags

**Deliverable:** Full admin control — manage workers, set permissions, configure farm, export data, audit trail.

---

### Phase 6A: Analytics Charts — NOT STARTED

**Goal:** Full analytics view with charts. Dashboard unchanged. Reports deferred to 6B.

> Sub-plan: [plans/phase-6a-analytics.md](plans/phase-6a-analytics.md)

| Sub-phase | Scope                                                                                                                                       |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| 6A.1      | Analytics API — 7 endpoints (unhealthiest, milk trends, top producers, wasted milk, breeding overview, treatment costs, seasonal predictor) |
| 6A.2      | Install chart.js + vue-chartjs                                                                                                              |
| 6A.3      | Enhanced AnalyticsView — chart sections for each metric, feature-flag gated                                                                 |

**Deliverable:** Rich analytics dashboard with charts, trends, and predictions.

---

### Phase 6C: Analytics Time Range Filter Chips — NOT STARTED

> Sub-plan: [plans/phase-6c-analytics-time-filter.md](plans/phase-6c-analytics-time-filter.md)

---

### Phase 6D: Herd Health Analytics Enhancement — COMPLETE

> Sub-plan: [plans/phase-6d-health-kpis.md](plans/phase-6d-health-kpis.md) (COMPLETE)

---

### Phase 6E: Herd Structure Analytics Enhancement — COMPLETE

> Sub-plan: [plans/phase-6e-structure-kpis.md](plans/phase-6e-structure-kpis.md) (COMPLETE)

---

### Phase 8: Milk Recording History & Refinement — NOT STARTED

> Sub-plan: [plans/phase-8-milk-history.md](plans/phase-8-milk-history.md)

**Goal:** Split milk feature into recording (fast entry) + history (audit trail). Fix time picker UX.

| Step | Task                                                             |
| ---- | ---------------------------------------------------------------- |
| 8.1  | Backend: paginated milk records API with date range/user filters |
| 8.2  | Frontend: Milk History view + MilkRecordCard molecule            |
| 8.3  | Recording page: always-show time picker, UX clarity              |
| 8.4  | Polish, dead code removal, docs, final test pass                 |

**Deliverable:** Two complementary milk pages — fast recording + filterable audit trail.

---

### Phase 11: Permission Enforcement & PIN Fix — IN PROGRESS

> Sub-plan: [plans/phase-11-permissions-pin-fix.md](plans/phase-11-permissions-pin-fix.md)

**Goal:** Fix PIN length mismatch (standardize to 4 digits) and enforce worker permissions across backend routes, frontend router, and navigation UI.

| Step | Task                                                                                  |
| ---- | ------------------------------------------------------------------------------------- |
| 11.1 | Standardize PIN to 4 digits (backend Joi, frontend form, i18n)                        |
| 11.2 | Backend permission enforcement (authorize middleware on write routes + analytics)     |
| 11.3 | Frontend router permission guard (requiresPermission meta + auth store hasPermission) |
| 11.4 | Frontend navigation filtering (BottomNav + DashboardView permission checks)           |
| 11.5 | Tests (backend permission tests, updated frontend tests)                              |
| 11.6 | i18n, CLAUDE.md, MEMORY.md cleanup                                                    |

**Deliverable:** Workers only see and can use features they have permission for; PINs consistently 4 digits.

---

### Phase 9A: Milk History Filters & Pagination — NOT STARTED

> Sub-plan: [plans/phase-9a-milk-history-filters.md](plans/phase-9a-milk-history-filters.md)

**Goal:** Enhance Milk History with proper pagination, cow search, and custom date range filters.

| Step | Task                                                           |
| ---- | -------------------------------------------------------------- |
| 9A.1 | Backend: add `total_litres` to paginated milk records response |
| 9A.2 | Frontend: replace "load more" with prev/next pagination        |
| 9A.3 | Frontend: cow search filter (CowSearchDropdown)                |
| 9A.4 | Frontend: custom date range + "All" time filter                |
| 9A.5 | Styling & UX polish                                            |
| 9A.6 | Update & expand client tests                                   |
| 9A.7 | Final review: refactor, dead code, efficiency audit            |

**Deliverable:** Milk History with accurate totals, page navigation, cow filter, and flexible date controls.

---

### Phase 6B: Report Exports — COMPLETE

> Sub-plan: [plans/phase-6b-reports.md](plans/phase-6b-reports.md) (COMPLETE)

**Goal:** Audit-ready PDF/Excel reports for all farm data.

| Step | Task                                                             |
| ---- | ---------------------------------------------------------------- |
| 6B.1 | Report generation API (pdfkit + exceljs)                         |
| 6B.2 | Withdrawal compliance report                                     |
| 6B.3 | Treatment history report                                         |
| 6B.4 | Discarded milk report                                            |
| 6B.5 | Medication usage, milk production, breeding, herd health reports |
| 6B.6 | Report UI (ReportsView.vue — select type, filters, download)     |
| 6B.7 | Polish, docs, memory updates                                     |

**Deliverable:** 7 downloadable PDF/Excel reports for compliance and record-keeping. 35 server tests, 11 client tests.

---

### Phase 12: Codebase Audit — Quality, Performance, Tests, Architecture

**Goal:** Deep audit-driven cleanup. Zero lint errors, zero dead code, fix N+1 queries, achieve 100% file-level test coverage, split oversized files.

#### Phase 12A: Quick Wins — NOT STARTED

> Sub-plan: [plans/phase-12a-quick-wins.md](plans/phase-12a-quick-wins.md)

| Step  | Task                                                        |
| ----- | ----------------------------------------------------------- |
| 12A.1 | Fix 7 ESLint errors → 0                                     |
| 12A.2 | Fix 2 knip dead exports                                     |
| 12A.3 | Fix 4 pre-existing test failures                            |
| 12A.4 | Remove dead code snippets (no-op `.then()`, dead fallbacks) |
| 12A.5 | Extract magic numbers to named constants                    |
| 12A.6 | Fix dual permission check in milkRecords DELETE             |

#### Phase 12B: Performance — NOT STARTED

> Sub-plan: [plans/phase-12b-performance.md](plans/phase-12b-performance.md)

| Step  | Task                                                                |
| ----- | ------------------------------------------------------------------- |
| 12B.1 | Fix N+1: milk-trends (12 queries → 1)                               |
| 12B.2 | Fix N+1: breeding-overview + conception-rate (batch services query) |
| 12B.3 | Fix memory aggregation: herd-summary (JS loops → SQL aggregates)    |
| 12B.4 | Add Joi query validation: cows.js GET                               |
| 12B.5 | Add Joi query validation: healthIssues.js GET                       |
| 12B.6 | Remove redundant re-fetches after INSERT                            |

#### Phase 12C: Test Coverage Tier 1 — NOT STARTED

> Sub-plan: [plans/phase-12c-test-coverage-tier1.md](plans/phase-12c-test-coverage-tier1.md)

| Step   | Task                                                |
| ------ | --------------------------------------------------- |
| 12C.1  | Backend: sync.js route + syncService.js (~15 tests) |
| 12C.2  | Backend: breedTypes.js route (~12 tests)            |
| 12C.3  | Backend: featureFlags.js route (~6 tests)           |
| 12C.4  | Frontend store: breedTypes.js (~10 tests)           |
| 12C.5  | Frontend store: medications.js (~8 tests)           |
| 12C.6  | Frontend store: treatments.js (~10 tests)           |
| 12C.7  | Frontend view: CowFormView.vue (~12 tests)          |
| 12C.8  | Frontend view: LogBreedingView.vue (~10 tests)      |
| 12C.9  | Frontend view: LogIssueView.vue (~8 tests)          |
| 12C.10 | Frontend view: LogTreatmentView.vue (~8 tests)      |

**Deliverable:** ~99 new tests covering sync engine, untested CRUD, all data-entry forms.

#### Phase 12D: Test Coverage Tier 2 — NOT STARTED

> Sub-plan: [plans/phase-12d-test-coverage-tier2.md](plans/phase-12d-test-coverage-tier2.md)

| Step  | Task                                                                                                                        |
| ----- | --------------------------------------------------------------------------------------------------------------------------- |
| 12D.1 | Views: Dashboard, Login, CowList (~22 tests)                                                                                |
| 12D.2 | Views: CowDetail, IssueDetail, TreatmentDetail, history views (~28 tests)                                                   |
| 12D.3 | Views: CowRepro, BreedingEvents (~8 tests)                                                                                  |
| 12D.4 | Views: Admin management (BreedType, IssueType, Medication, Settings) (~18 tests)                                            |
| 12D.5 | Components: ConfirmDialog, TeatSelector, BreedingEventCard, SyncPanel, SearchInput, PaginationBar, ToastMessage (~35 tests) |
| 12D.6 | Utilities: apiError, initials, useToast, useAnalytics (~21 tests)                                                           |

**Deliverable:** ~140 new tests. 100% file-level coverage (every source file has tests).

#### Phase 12E: Architecture — NOT STARTED

> Sub-plan: [plans/phase-12e-architecture.md](plans/phase-12e-architecture.md)

| Step  | Task                                                               |
| ----- | ------------------------------------------------------------------ |
| 12E.1 | Plan analytics.js split into 5 category files                      |
| 12E.2 | Create shared helpers.js                                           |
| 12E.3 | Create kpi.js, financial.js, fertility.js, health.js, structure.js |
| 12E.4 | Create analytics/index.js router mount                             |
| 12E.5 | Update app mount (verify no changes needed)                        |
| 12E.6 | Split analytics.test.js into 5 category test files                 |
| 12E.7 | Delete old monolithic files                                        |

**Deliverable:** analytics.js (1,522 lines) → 5 files under 500 lines each. Same 109 tests, reorganized.

---

### Phase 13: Security, Performance & Quality Hardening

Post-audit fixes organized by priority level.

#### Phase 13A: Critical Security Fixes — NOT STARTED

> Sub-plan: [plans/phase-13a-critical-security.md](plans/phase-13a-critical-security.md)

| Step  | Task                                                                        |
| ----- | --------------------------------------------------------------------------- |
| 13A.1 | Sync push permission bypass — add per-entity role checks + field allowlists |
| 13A.2 | Password login account lockout — port PIN lockout logic to password handler |
| 13A.3 | JWT secret hardening — require strong secret in all non-test environments   |
| 13A.4 | CORS default restriction — never allow wide-open CORS                       |

**Deliverable:** All critical security holes closed. Sync endpoint enforces permissions. Login lockout on both methods.

#### Phase 13B: High Priority Fixes — NOT STARTED

> Sub-plan: [plans/phase-13b-high-priority.md](plans/phase-13b-high-priority.md)

| Step  | Task                                                                                          |
| ----- | --------------------------------------------------------------------------------------------- |
| 13B.1 | Missing database indexes — recording_date, preg_check, dry_off, dismissed_at, audit/sync logs |
| 13B.2 | Unbounded seasonal prediction query — add 3-year lookback                                     |
| 13B.3 | Treatments N+1 medication lookup — batch-fetch validation                                     |
| 13B.4 | Treatments pagination — add page/limit support                                                |
| 13B.5 | SQLite Number() coercion — fix 4 analytics endpoints returning string counts                  |
| 13B.6 | Soft-deleted users accessible via ID — add whereNull guards                                   |

**Deliverable:** Performance bottlenecks resolved. All endpoints return correct types. Data access properly bounded.

#### Phase 13C: Medium Priority Cleanup — NOT STARTED

> Sub-plan: [plans/phase-13c-medium-cleanup.md](plans/phase-13c-medium-cleanup.md)

| Step   | Task                                                     |
| ------ | -------------------------------------------------------- |
| 13C.1  | Inline admin checks → requireAdmin middleware            |
| 13C.2  | Extract shared helpers (toCode, ISO_DATE_RE, pagination) |
| 13C.3  | logAudit() await consistency                             |
| 13C.4  | SettingsView timeout cleanup on unmount                  |
| 13C.5  | MilkRecordingView withdrawal map O(1) optimization       |
| 13C.6  | Double authorize import cleanup (5 files)                |
| 13C.7  | Sync error message sanitization                          |
| 13C.8  | dismiss-batch + heat_signs Joi validation                |
| 13C.9  | MilkRecords store debounce cleanup                       |
| 13C.10 | getIssueTypeDefMap() 60-second cache                     |

**Deliverable:** Consistent patterns, no dead code, proper cleanup, optimized hot paths.

---

### Phase 14: Multi-Tenancy — NOT STARTED

**Goal:** Transform MyHerder from single-tenant to multi-tenant SaaS. Single database with row-level isolation via `farm_id`. Single domain login with farm code. Super-admin role with TOTP 2FA for cross-farm management.

> Sub-plan: [plans/multi-tenancy.md](plans/multi-tenancy.md)

| Phase          | Scope                                                                                                                                         |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 14.1 (Phase 1) | Database foundation — `farms` table, `farm_id` columns, unique constraint updates, token versioning, 2FA columns, migration 027 with backfill |
| 14.2 (Phase 2) | Tenant middleware + scoped queries — `tenantScope.js`, `req.scoped()`, update all 26 routes + analytics + reports + services                  |
| 14.3 (Phase 3) | Auth changes — farm code login, super-admin 2FA flow (TOTP setup/verify), token_version in JWT, frontend login view + new 2FA views           |
| 14.4 (Phase 4) | Session management — token revocation endpoint, UserManagement revoke UI, super-admin session visibility                                      |
| 14.5 (Phase 5) | Frontend IndexedDB isolation — farm-scoped DB name, logout cleanup, login re-init, service worker updates                                     |
| 14.6 (Phase 6) | Super-admin panel — Farm CRUD API, farm seeding service, Enter Farm functionality, FarmListView/FarmDetailView/CreateFarmView                 |
| 14.7 (Phase 7) | Cross-tenant isolation tests — `tenantIsolation.test.js`, verify no data leakage across all CRUD + analytics endpoints                        |
| 14.8 (Phase 8) | Production migration path — zero-downtime strategy, rollback plan, post-deploy checklist                                                      |

**New dependencies:** `otpauth` (TOTP), `qrcode` (frontend QR rendering)

**Deliverable:** Multiple farms share one deployment. Each farm's data is fully isolated. Super-admin can manage all farms with 2FA-protected access. Stolen device sessions can be revoked instantly.

---

### Phase 16: Super-Admin Control Panel — NOT STARTED

**Goal:** Transform the super-admin dashboard into a proper control panel. Global defaults management (medications, issue types, breed types) with push-to-farms, cross-farm export, system stats, profile cleanup.

> Sub-plan: [plans/super-admin-panel.md](plans/super-admin-panel.md)

| Phase | Scope                                                                              |
| ----- | ---------------------------------------------------------------------------------- |
| 16.1  | Migration 033 + global defaults backend (CRUD + push-to-farms)                     |
| 16.2  | Global defaults frontend (3 management views + dashboard cards)                    |
| 16.3  | Cross-farm export endpoint + download button                                       |
| 16.4  | System stats dashboard (aggregate farm/user/cow counts)                            |
| 16.5  | Profile cleanup (hide settings link, super-admin badge)                            |
| 16.6  | System announcements (broadcast messages to all farm users as dismissible banners) |

**Deliverable:** Super-admin has a full control panel: manage global defaults that seed new farms and can be pushed to existing farms, export all farm data at once, see system-wide stats, broadcast announcements, clean profile experience.

---

### Phase 17: Frontend Audit Fixes — NOT STARTED

**Goal:** Fix issues found in the frontend code audit (safety, quality, efficiency, dead code). Scores: Safety 78, Quality 72, Efficiency 72, Dead Code 82 — target ~84 overall.

> Sub-plan: [plans/frontend-audit-fixes.md](plans/frontend-audit-fixes.md)

| Tier | Scope                                                                              |
| ---- | ---------------------------------------------------------------------------------- |
| 1A   | i18n bug fix (audit.entityTypes.medication) + orphaned key cleanup                 |
| 1B   | Dead store exports cleanup (featureFlags, auth, router)                            |
| 1C   | Accessibility attributes (aria-live, aria-modal, aria-pressed, aria-current)       |
| 1D   | Translate hardcoded English strings (AppHeader, SearchInput, Toast, ConfirmDialog) |
| 1E   | CSS consolidation (.btn-sm to global)                                              |
| 1F   | Missing toast feedback + error handling                                            |
| 2A   | issueTypesStore hasData guard                                                      |
| 2B   | Remove redundant fetchAll after cow edit                                           |
| 2C   | Dynamic import for driver.js                                                       |
| 2D   | ConfirmDialog keyboard support                                                     |

**Deliverable:** Frontend audit score improved from 76 to ~84. Zero regressions — all 645+ frontend and 575+ backend tests pass after each sub-phase.

---

### Phase 18: Farm Groups — Secure Farm Switching

**Goal:** Close security vulnerability where username collisions across unrelated farms allow unauthorized farm switching. Farm groups define explicit trust boundaries for the farm switcher.

> Sub-plan: [plans/farm-groups.md](plans/farm-groups.md)

| Phase | Scope                                                                                         |
| ----- | --------------------------------------------------------------------------------------------- |
| 18.1  | Migration 037 — `farm_groups` + `farm_group_members` tables, farm DELETE cascade cleanup      |
| 18.2  | Backend API — farm groups CRUD (6 endpoints, super-admin only)                                |
| 18.3  | Security hardening — filter my-farms by group, verify switch-farm group membership, audit log |
| 18.4  | Frontend — FarmGroupsView, route, DashboardView nav link, i18n                                |
| 18.5  | Testing — backend CRUD + auth security tests, frontend view tests                             |
| 18.6  | Documentation — CLAUDE.md API docs, MEMORY.md, rebuild client/dist                            |

**Deliverable:** Farm switching is only possible between farms explicitly linked by a super-admin-created farm group. Every farm switch is audit logged. Unauthorized cross-farm access is blocked at the API level.

---

### Phase 19: Remember Me ("Stay logged in") — COMPLETE

**Goal:** Optional "Stay logged in" checkbox on login (admin password + worker PIN) issuing a 90-day JWT, ported from MyCultivar.

> Sub-plan: [plans/remember-me.md](plans/remember-me.md) (COMPLETE)

| Phase | Scope                                                                                         |
| ----- | --------------------------------------------------------------------------------------------- |
| 19.1  | `remember_me` on login + login-pin, preserved by refresh + switch-farm; checkbox; i18n; tests |
| 19.2  | Silent daily renewal in `hydrate()` for remember-me sessions                                  |
| 19.3  | Docs (CLAUDE.md, MEMORY.md), full test suites, rebuild client/dist                            |

**Deliverable:** Farmers who tick "Stay logged in" stay logged in as long as they open the app at least once every 90 days; revocation still works.

---

### Phase 19.5: Unified Write Path (data integrity) — COMPLETE (2026-12-14; verified on MariaDB 11.4)

**Goal:** One write path for online REST and offline sync, so every captured value is saved with the same validation, side effects, permissions and audit, and every delete reaches every phone.

> Sub-plan: [plans/unified-write-path.md](plans/unified-write-path.md) (COMPLETE)

| Phase  | Scope                                                                                                                    |
| ------ | ------------------------------------------------------------------------------------------------------------------------ |
| 19.5.0 | Failing regression tests (offline treatment/issue/breeding saves, lost offline edit, withdrawal milk, permission parity) |
| 19.5.1 | Foundation: write context, `DomainError`, single policy, JSON codec, lookups, trx-aware audit                            |
| 19.5.2 | Entity services in `server/services/writes/`; routes moved onto them (online behaviour unchanged)                        |
| 19.5.3 | Sync push through the services; per-change savepoints; `baseUpdatedAt` clash detection                                   |
| 19.5.4 | Migration 041 `sync_tombstones`; pull returns REST-shaped rows                                                           |
| 19.5.5 | Client: idempotent creates, patch queue + compaction, visible conflicts, full-pull reconcile                             |
| 19.5.6 | Service worker delegates to the page                                                                                     |
| 19.5.7 | Architecture guard test, docs, Phase 20 plan updates                                                                     |

**Deliverable:** No offline capture is lost or half-saved; no offline edit disappears silently; deletes (including cows) reach all phones; each rule lives in one place.

---

### Phase 20: Farmer Feedback Round — NOT STARTED

**Goal:** Act on farm-team feedback (Dec 2026). Four sub-plans, built in order A → B → C → D.

| Sub-phase | Scope                                                                                                                                   | Migration | Size |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------- | --------- | ---- |
| 20A       | dd/mm/yyyy `DateInput` + add medication inline (the `milk_records.animal_id` index shipped with 19.5 as 042)                            | —         | S    |
| 20B       | Calving makes a cow (via `life_phase_override`), derived "Melk", KPI fixes (offline status transitions already fixed by 19.5)           | —         | M    |
| 20C       | Bulk treatment by group, cost split, batch undo, offline                                                                                | 043       | L    |
| 20D       | Breeding push alerts: admin settings, cron sender, per-cow mute (online + offline), new "heifer ready to breed" alert                   | 044       | XL   |
| 20E       | Breeding fixes for backfilled events: UTC dates, newest-event status, alerts clear, repro dates. **Build before 20D**                   | —         | M    |
| 20F       | Milk sample number (monster nommer) per cow per session, duplicate warning, separate "Milk Samples" lab report                          | 045       | M    |
| 20G       | Delete milk records (Milk History bin + ConfirmDialog); clearing the litres box removes the record instead of saving 0 L. **After 20F** | —         | S    |

> Sub-plan: [plans/farmer-quick-wins.md](plans/farmer-quick-wins.md) (COMPLETE)
> Sub-plan: [plans/melk-calving-phase.md](plans/melk-calving-phase.md) (COMPLETE)
> Sub-plan: [plans/bulk-treatment.md](plans/bulk-treatment.md) (COMPLETE)
> Sub-plan: [plans/breeding-push-alerts.md](plans/breeding-push-alerts.md) (COMPLETE)
> Sub-plan: [plans/breeding-backfill-fixes.md](plans/breeding-backfill-fixes.md) (COMPLETE)
> Sub-plan: [plans/milk-sample-number.md](plans/milk-sample-number.md) (COMPLETE)
> Sub-plan: [plans/milk-record-delete.md](plans/milk-record-delete.md) (COMPLETE)

#### Phase 20 status board

> Updated **only by the main/orchestrating session**, when it hands out or receives back a sub-plan. Sub-agents update their own sub-plan's Progress block instead, so two agents never edit the same file.

| Sub-plan              | Status          | Branch      | Agent / session | Last update |
| --------------------- | --------------- | ----------- | --------------- | ----------- |
| 20A Quick wins        | DONE (deployed) | `phase-20a` | —               | 2026-12-14  |
| 20B Melk              | DONE (deployed) | `phase-20b` | —               | 2026-12-15  |
| 20C Bulk treatment    | DONE (deployed) | `phase-20c` | —               | 2026-12-15  |
| 20D Breeding alerts   | DONE (deployed) | `phase-20d` | —               | 2026-12-16  |
| 20E Breeding backfill | DONE (deployed) | `phase-20e` | —               | 2026-12-16  |
| 20F Milk sample no.   | DONE (deployed) | `phase-20f` | —               | 2026-12-16  |
| 20G Milk delete       | DONE (deployed) | `phase-20g` | —               | 2026-12-16  |

Statuses: `NOT STARTED` → `IN PROGRESS` → `IN REVIEW` → `DONE`, or `BLOCKED (<reason>)`.

#### Agent protocol (every agent working on a 20x sub-plan)

1. **Read order:**
   1. this Phase 20 section (status board, prerequisite check, how to build)
   2. your sub-plan, starting with its **Progress** block and the last **Handoff log** entry
   3. `CLAUDE.md`
   4. `MEMORY.md`

   Don't re-explore what the sub-plan already states.

2. **One agent per sub-plan at a time.** Before starting, check that the Progress block isn't `IN PROGRESS` with a `Last updated` within the last 24h. If it is, stop and report: someone else is on it.
3. **Claim it:** set Progress → `IN PROGRESS`, the current slice, `Last updated`.
4. **Work slice by slice**, in order:
   - commit per slice on branch `phase-20x`, message `feat(20A-S2): <what>` (Foundation = `S0`, Part N of 20A = `P<N>-S<M>`)
   - after each slice: run its **Verify** step + the relevant test suite, tick the checkbox with the commit hash, update Progress
5. **Plan doesn't match the code?**
   - Small mismatch (a line number moved, a file renamed): adapt and note it under **Deviations**.
   - Design-level mismatch (an endpoint or table behaves differently than the plan assumes, a decision is needed): **stop**, set `BLOCKED (<reason>)`, write a Handoff entry. Don't improvise.
6. **Only edit your own sub-plan file.** Never edit another sub-plan, the status board above, or `MEMORY.md`; report those changes back to the orchestrator.
7. **End of session** (finished, out of context, or blocked): always append a Handoff log entry. The next agent starts from it.
8. **Done =**
   - all slices ticked
   - the sub-plan's Release checklist done
   - full `npm test` + `cd client && npm run test:run` + `npm run lint` + typecheck green
   - status `IN REVIEW`

   Then the orchestrator runs `/code-review` in a separate session before marking it `DONE`.

9. **Plans are committed** (since `56e9c71`). Branch `phase-20x` from an up-to-date `main`. The working tree may hold another session's uncommitted work, so `git add` **only the paths your slice owns** (each sub-plan lists them under **Owns**), never `git add -A`. Never run `git clean` or `git stash -u`.

**How to build each sub-plan** (in order 20A → 20B → 20C → 20D):

1. **Fresh-eyes plan check:** a new session reads the sub-plan cold and verifies it against the code, then fixes the plan, not the code.
2. **Build:** one session implements all slices in order, running tests after each slice.
3. **Independent review:** `/code-review` in a separate session → fix → repeat (max 3 rounds).
4. Ship (rebuild `client/dist`, push), then the next sub-plan.

**Prerequisite check: run before starting ANY 20x sub-plan.** Stop and report if any check fails.

The sync hard-delete gap was fixed by **Phase 19.5 (unified write path)**, merged and deployed 2026-12-14. Confirm that still holds:

1. `server/services/writes/index.ts` exists and its `SYNC_ENTITIES` lists every synced entity; `server/services/writes/tombstones.ts` exports `recordTombstone`.
2. `npm test -- --testPathPatterns="sync|syncPersistence|syncEdgeCases|architecture"` passes. Those suites cover tombstones on hard delete, pull returning them, and the single-write-path guard.
3. A full `npm test` and `cd client && npm run test:run` are green on `main` before branching.
4. `git status --short`: note any modified tracked files that belong to someone else, and never stage them (rule 9).

**Conventions every 20x agent must follow (since Phase 19.5 and the PWA update banner):**

- **Server writes:** every insert/update/delete of a domain table goes through `server/services/writes/<entity>.ts`; routes call it via `withWrite(req, (ctx) => service.x(ctx, …))`. A new synced entity = a new write service + one line in `SYNC_ENTITIES`, which wires REST, `/sync/push` and `/sync/pull`. Add any new domain table to `DOMAIN_TABLES` in `server/tests/architecture.test.ts`.
- **Hard deletes** call `recordTombstone()` in the same transaction.
- **Client writes:** stores use `writeThrough` / `writeThroughBatch` (`client/src/services/offlineWrite.ts`) or `offlineCrud` (`services/offlineCrud.ts`). **Never call `enqueue` from a store.** Creates send a client-generated `id` (uuid), so retries are idempotent.
- **Sync push** sends at most **100 changes per push**; each sync cycle sends one push.
- **Dexie:** the current schema version is **13** (`client/src/db/indexedDB.ts`); a new table or index = the next version.
- **Routes where users type data** need `meta: { form: true }`, or the update banner may reload mid-form.
- **MySQL rehearsal:** run `npm run test:mysql` before marking `IN REVIEW` when a slice adds a migration or raw SQL.
- **Guided tours are gone** (Phase 21): add no `data-tour` attributes or tour steps.

**Production state (2026-12-14):** all animals, treatments, health issues, breeding events and milk records were wiped on ANGORA, DEMO and SKAAP (users, medications, breed/issue types and settings kept). The team must log out and back in once to clear cached phone data. No data backfills are needed for 20B.

**Deliverable:** Farmers see who is actually milking, enter dates the local way, treat whole groups in one save, and get breeding alerts on their phones.

---

### Phase 21: Remove Guided Tours — COMPLETE

**Goal:** Remove the driver.js walkthroughs and "?" tour button from all 15 screens. Farmers find them in the way. Frontend only. **Build after Phase 19.5 ships, before Phase 20A** (avoids conflicts in shared views).

> Sub-plan: [plans/remove-guided-tours.md](plans/remove-guided-tours.md) (COMPLETE)

**Deliverable:** No tour popups or tour buttons anywhere; `driver.js` uninstalled; no leftover code, text or styling.

---

### Phase 22: Fix Blank App on Reload During First Sync — COMPLETE

**Goal:** A reload during the first-login full sync no longer leaves the app blank (measured 148 s with 114k milk records). Write pulled rows in chunks of 2000 and limit full pulls to the last 90 days of milk records. **Build before Phase 20A.**

> Sub-plan: [plans/sync-blank-reload-fix.md](plans/sync-blank-reload-fix.md) (COMPLETE)

**Deliverable:** Reload during sync renders within 5 s; phone holds only recent milk history; older history stays available online.

---

### Phase 23: Offline Herd List Keeps Deleted Animals — COMPLETE

**Goal:** Found testing Angora milk recording (2026-12-17): a full herd load (`GET /api/animals`) only adds animals to the phone, so animals deleted elsewhere stay in the offline list and milk entered on them fails with "Animal not found". Fix the herd cache, refresh the milk screen after a sync, show a calm offline notice, make failed sync items say which cow and what to do, and make Clear Failed remove what it leaves behind. Client only.

> Sub-plan: [plans/offline-stale-herd-fix.md](plans/offline-stale-herd-fix.md) (COMPLETE)

**Deliverable:** A phone never offers a deleted animal for recording after any online herd load or pull; a stuck entry names the cow and can be cleared without leftovers.

---

### Phase 24: Dead Animals Can't Be Found, Duplicate Tags Fail Late — BUILT (review pending)

**Goal:** Found on Angora (2026-12-17): a dead cow could not be found by searching (the herd list hides dead animals even while searching; offline the herd search did nothing at all), so she was created again offline and the sync failed with a generic "already exists". Make a herd search find every animal, mirror the server's filters offline, explain on the milk screen why a searched cow isn't listed, catch a taken tag in the animal form before saving (offline too), and give the sync panel a clear hint. Small server change: a taken tag answers `code: TAG_TAKEN` with the animal holding it. Builds after Phase 23 ships.

> Sub-plan: [plans/herd-search-dead-duplicate-tags.md](plans/herd-search-dead-duplicate-tags.md)

**Deliverable:** Searching a tag always finds the animal (any status, online or offline); creating an animal with a taken tag is stopped up front with a link to the animal that has it.

---

### Phase 25: Dismiss Upcoming Breeding Alerts — DEPLOYED 2026-12-22 (main cd478d3d; Ayrshire one-off applied on prod)

**Goal:** Found on Angora (2026-12-17): a heat alert can only be dismissed once it is overdue, and dismissing hides every alert of that breeding event (heat, preg check, calving, dry-off), not just the one tapped. Make a dismissal per alert type (new `breeding_events.dismissed_alerts`, migration 049), then show Dismiss on coming-up heats, preg checks and calvings too.

> Sub-plan: [plans/dismiss-upcoming-alerts.md](plans/dismiss-upcoming-alerts.md)

**Deliverable:** A farmer can dismiss any alert the moment it shows, and only that alert goes; the cow's other alerts still come, in the list and on the phones. Also: a heat alert stays two days, a late calving stays until logged, and changing a breed's timing days moves the dates of open cycles.

---

### Phase 26: Weak Signal: Show Saved Data First, Don't Wait on a Bad Connection — COMPLETE

**Goal:** Found at the Angora dairy (2026-12-17): on a weak, dropping signal the installed app stayed blank (Google Fonts `@import` blocked the first paint) and every screen and save waited up to 15 s for the server before using the phone's own data. Ship the fonts with the app (26.0, built), tell a weak signal from offline, show saved data first and refresh after, queue saves at once on a weak signal, and tell the farmer when the app is ready offline.

> Sub-plan: [plans/weak-signal-local-first.md](plans/weak-signal-local-first.md) (COMPLETE)

**Deliverable:** With the server unreachable but the connection "up", the app opens, shows the herd and keeps a milk save in under a second.

---

### Phase 30: Late Morning Milk Session — DEPLOYED 2026-12-18

A farm that milks at 04:00, 10:00 and 15:00 had two milkings in the Morning session. New session Late morning (09:00-11:59) for every farm; Afternoon starts at 12:00. Migration 046.

> Sub-plan: [plans/late-morning-session.md](plans/late-morning-session.md) (COMPLETE)

---

### Phase 27: Settings Follow Through: Medicine Withdrawal Times and Worker Permissions — DEPLOYED 2026-12-22 (main 4dc6037f)

**Goal:** From a check of every setting (2026-12-17): (A) changing a medicine's withdrawal time doesn't update cows already on withdrawal, so a longer time lets their milk count as clean too early: recalculate running withdrawals, discard milk recorded in the added days, and show the admin what changed; (B) a worker's permissions/role live in the login token and only change when it renews (up to 7 days): read them from the user row on each request and let the app renew its login quietly.

> Sub-plan: [plans/settings-follow-through.md](plans/settings-follow-through.md) (COMPLETE)

**Deliverable:** A medicine or worker setting change takes effect on existing records and sessions at once, and the admin sees what it changed.

### Phase 28: Edit Health Issues and Treatments, Clear Delete Block — DEPLOYED 2026-12-23 (main 3ef92eb4)

**Goal:** Found by the user (2026-12-17): a health issue can only change status and a treatment can't be edited at all, so a mistake means delete and re-log. Deleting an issue with a linked treatment shows an English-only error that hides the whole issue. Add edit for both (offline too; a group treatment edited per animal or as a whole group; withdrawal recalculated and milk in the withdrawal discarded automatically), list the treatments given for an issue, and let deleting an issue delete its treatments too.

> Sub-plan: [plans/edit-issues-treatments.md](plans/edit-issues-treatments.md) (COMPLETE)

**Deliverable:** A farmer fixes a wrong issue or treatment from its detail screen, online or offline, and deleting an issue takes its treatments with it.

---

### Phase 29: Usable Milk: Calf Milk After Calving, Corrected Totals, Milk Taken Out — COMPLETE: Part A DEPLOYED 2026-12-23 (main 18660417), Part B DEPLOYED 2026-12-24 (main 779aba96)

**Goal:** Asked by the user (2026-12-18): the litres shown as production must be the litres that can be used or sold. (A) For 5 days after calving the milk screen advises that a cow's milk is for her calf, and the worker chooses Calf or Use; calf and withdrawal milk leave the production totals (withdrawal milk wrongly counted until now) and go on the discarded milk report, while cow productivity still counts all milk given. (B) Milk taken out of a session for the bigger calves, the household or spoilage is recorded with litres and a reason, and leaves the usable total.

> Sub-plan: [plans/usable-milk.md](plans/usable-milk.md) (COMPLETE)

**Deliverable:** Given − withdrawal − calf − taken out = usable, the same on the milk screen, dashboard, analytics and reports.

---

### Phase 31: First Download on a Slow Link — DEPLOYED 2026-12-28 (main bbca9d9b)

**Goal:** A new device's first download of the farm never finishes on a weak signal: the app gives up after 60 s from the start and begins again from zero, over and over (ANGORA: 8.4 MB, sent compressed as ~740 KB by LiteSpeed, about 5 minutes at 20 kbit/s). Give up only when nothing arrives for 30 s, make the Docker harness compress like production, and prove it with a farm as big as ANGORA.

> Sub-plan: [plans/slow-first-download.md](plans/slow-first-download.md) (COMPLETE)

**Deliverable:** On the harness's slow profile (20 kbit/s), a fresh device downloads a farm the size of ANGORA in one attempt and becomes ready to work offline; a milking saved meanwhile arrives exactly once.

### Phase 34: Late Heifers (replaces "Ready to breed") — DEPLOYED 2026-12-29 (main c41dd87a)

The "heifers ready to breed" alert becomes "late heifers": 18+ months old and not confirmed pregnant. It is off by default.

> Sub-plan: [plans/late-heifers.md](plans/late-heifers.md) (COMPLETE)

---

## Key Library Choices

| Purpose        | Library                | Why                                        |
| -------------- | ---------------------- | ------------------------------------------ |
| ORM            | Knex.js                | Lightweight, migrations, database-agnostic |
| Auth hashing   | bcryptjs               | Pure JS, no native build issues on cPanel  |
| JWT            | jsonwebtoken           | Industry standard                          |
| Validation     | Joi                    | Input validation on all API routes         |
| Frontend state | Pinia                  | Official Vue 3 state management            |
| IndexedDB      | Dexie.js               | Best IndexedDB wrapper, offline support    |
| i18n           | vue-i18n               | Official Vue internationalization          |
| PWA            | vite-plugin-pwa        | Automatic service worker generation        |
| PDF reports    | pdfkit                 | Server-side PDF generation                 |
| Excel reports  | exceljs                | Server-side Excel generation               |
| HTTP client    | axios                  | Request interceptors for auth tokens       |
| Charts         | Chart.js / vue-chartjs | Analytics visualizations                   |

---

## Deployment Strategy (cPanel)

```
Local Development:
  npm run dev        → Runs Vue dev server + Express concurrently

Build:
  npm run build      → Vite builds Vue to client/dist/

On cPanel:
  1. Upload project via Git or file manager
  2. Set up Node.js app in cPanel (entry: server/index.js)
  3. Create MySQL database + user in cPanel
  4. Set environment variables:
     - DB_HOST, DB_USER, DB_PASSWORD, DB_NAME
     - JWT_SECRET (long random string)
     - NODE_ENV=production
  5. Run migrations: npx knex migrate:latest
  6. Express serves client/dist/ as static files
  7. Enable HTTPS via Let's Encrypt (free in cPanel)

Updates:
  1. Build locally → push to server
  2. Restart Node.js app in cPanel
  3. PWA auto-updates on next user visit
```

---

## What "Done" Looks Like

When all 7 phases are complete:

1. ✅ Installable on PC and phone (PWA)
2. ✅ Works completely offline for field workers
3. ✅ Health issues logged in ~10 seconds (big buttons, teat selector)
4. ✅ All treatments tracked with medication, dosage, cost
5. ✅ Automatic withdrawal period calculation
6. ✅ BIG RED warnings during milking for withdrawal cows
7. ✅ Milk recording with auto-save (no save button)
8. ✅ Daily milk production per cow per session
9. ✅ Cow lineage (sire/dam) with searchable dropdowns
10. ✅ Full breeding & reproduction tracking (heat prediction, AI, gestation, calving alerts)
11. ✅ Auto-calculated reproductive dates (next heat, preg check, calving, dry-off)
12. ✅ Analytics with seasonal issue prediction and culling candidates
13. ✅ Audit-ready reports (PDF/Excel)
14. ✅ English and Afrikaans
15. ✅ Role-based access with per-feature permissions
16. ✅ Zero data loss (offline sync + soft deletes + audit log)
17. ✅ Single cPanel server deployment
18. ✅ Database-migration-ready via Knex ORM

### Phase 32: Milk Taken Out in Milk History — DEPLOYED 2026-12-28 (main 0034a174)

**Goal:** Asked by the user (2026-12-24): milk taken out (Phase 29 B) also shows on Milk History ("Sien rekords"), as its own card above the cows' milkings, following the date, session and recorder filters, with delete for the owner or an admin. Client only: no server change, no migration, no Dexie version change.

> Sub-plan: [plans/milk-history-taken-out.md](plans/milk-history-taken-out.md) (COMPLETE)

### Phase 33: Suggested Tag and Name for New Animals — DEPLOYED 2026-12-29 (main 608ec16d)

**Goal:** Asked by the user (2026-12-29): each farm admin sets a numbering pattern for tags and names, per sex (e.g. ANGORA `{YY}{SEQ:2}` → 2601, bulls `BUL-{YY}{SEQ:2}` → BUL-2601, own count). The add-animal form fills in the next free number from the birth year; always editable. Uses existing `app_settings` (no migration, no Dexie change). Renumbering existing males is a later discussion.

> Sub-plan: [plans/auto-animal-numbers.md](plans/auto-animal-numbers.md) (COMPLETE)

### Phase 35: See Each User's Devices and App Version — DEPLOYED 2026-12-30 (main 475ee04c), all 4 slices; minimum version check off

**Goal:** Asked by the user (2026-12-29) after Kirslee's device seemed behind: every build gets a version, the app sends it with each sync, and admins see per user which devices they use (e.g. "Android · Chrome", installed or browser tab), which version each runs and whether it is behind. Super admins see it across farms in System Health; Profile shows the version so a farmer can read it out. Migration 054 (`app_devices`), no Dexie change. Also fixes pulls being logged as device `unknown`.

> Sub-plan: [plans/app-version-tracking.md](plans/app-version-tracking.md) (COMPLETE)

### Phase 36: Sync Panel Says What Keeps a Device From Working Offline — PLANNED + AUDITED 2026-12-30; phone save fix DEPLOYED 2026-12-31 (main c9d279e0); 36.1 (panel names the missing part) BUILT 2027-01-02 on branch phase-36-1-offline-panel (445167b8), review pending; www move parked

**Goal:** Kirslee's device couldn't work offline (2026-12-30) and the panel only said "Not ready yet". The panel now names the missing part (app not saved / saving / browser can't save it / farm not downloaded) and why saving the app failed, and shows the address and app version. No migration, no Dexie change. The www vs myherder.co.za question (two separate offline copies) is parked in the sub-plan; the farm works on www.

> Sub-plan: [plans/offline-ready-panel.md](plans/offline-ready-panel.md)

### Phase 37: CI Safety Nets: Production Engine Tests, Real Deploy Checks, Rollback — S1 DEPLOYED 2026-12-30 (main 09599f4a); S2-S4 DEPLOYED 2026-12-31 (main d5c94cf4, 9caca2f3, 87aabf11); safe package updates DEPLOYED 2027-01-01 (main 6499bd5c); S5 DEPLOYED 2027-01-01 (main f7b38fe0); S6 DEPLOYED 2027-01-01 (main 648f8ebc); S7 DEPLOYED 2027-01-01 (main 9fbd6e0a); S8 DEPLOYED 2027-01-01 (main 1eb3004b) — COMPLETE

**Goal:** Asked by the user (2026-12-30) after a walk-through of the test setup: close the gaps between "tests pass" and "production is safe". Backend tests on MariaDB (the production engine) in CI and on every branch, one deploy at a time (S1); the browser and Docker e2e tests in CI (S2, S3); blocking dependency audit and dead-code check (S4); a health check that proves the new build and database are live (S5); a database dump before migrations and a one-click code rollback (S6); migrations rehearsed on a copy of the live database (S7); phone conditions and a real-device checklist (S8). No migration, no Dexie change.

> Sub-plan: [plans/ci-safety-nets.md](plans/ci-safety-nets.md) (COMPLETE)
