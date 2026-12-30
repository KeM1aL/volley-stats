# Offline Live Match Architecture

Only live match tracking works offline. It reads and writes RxDB, and `SyncManager` replicates RxDB with Supabase. Every other screen reads and writes live Supabase data through the API layer hooks (see [03-code-patterns.md](03-code-patterns.md)).

Keep local data scoped to what a match needs. Reference data is synced at sign-in, and match data is replicated per tracked match (`syncMatch(matchId)` tracks a match). Don't add whole-table syncs of match data: the app shouldn't load all data onto the device.

## RxDB Configuration

**Location**: [lib/rxdb/](../../lib/rxdb/) — [database.ts](../../lib/rxdb/database.ts) creates the database, [schema.ts](../../lib/rxdb/schema.ts) defines the schemas.

**Storage Engine**: Dexie (IndexedDB); `?storage=memory` in the URL switches to in-memory storage

**Access**: `useLocalDb()` from [components/providers/local-database-provider.tsx](../../components/providers/local-database-provider.tsx) returns `{ localDb, isLoading, error }`. `localDb.syncManager` is the `SyncManager` instance.

**Collections** (13: the 12 mirroring every Supabase table except `profiles`, plus the local-only `pending_changes`):
1. clubs
2. club_members
3. teams
4. team_members
5. championships
6. seasons
7. match_formats
8. matches
9. sets
10. score_points
11. player_stats
12. events (includes substitutions, as `event_type: 'substitution'`)
13. pending_changes (local only: unsent rows, see Synchronization Mechanism)

**Schema Features**:
- Primary keys: UUID strings on all tables
- Every schema has `created_at`, `updated_at` and `_deleted`
- Indexes: `created_at`, `updated_at` + domain-specific indexes (`match_id`, `set_id`, `team_id`, …)
- Validation: JSON Schema via AJV (`wrappedValidateAjvStorage`)
- Timestamps: `preInsert` hook fills missing `created_at`/`updated_at`; on update, Supabase triggers set `updated_at` server-side only for requests without `x-device-id` (API layer); sync requests keep the device's value
- Schema errors (version mismatch) in development, or with `?remove-database=true`, drop and recreate the local database, except while it holds unsent changes: the reset is then refused (`sync.guards.resetBlocked`); the error screen then offers "Delete local data anyway" behind a confirmation, which reloads with `?remove-database=force` and resets despite the unsent changes
- **Database generation**: the local database is named `volleystats_db_v17` (`DB_GENERATION` in [database.ts](../../lib/rxdb/database.ts)). RxDB major versions do not share an on-disk format, so when upgrading RxDB's major version, bump `DB_GENERATION`: older databases are deleted on startup and the live match re-syncs from Supabase (unsynced local data from the old version is lost). Never bump it while devices may hold unsent rows; see Data-loss guards. Covered by `tests/e2e/04c-rxdb-legacy.spec.ts`.

---

## Synchronization Mechanism

Design: [docs/superpowers/specs/2026-10-07-offline-sync-reliability-design.md](../../docs/superpowers/specs/2026-10-07-offline-sync-reliability-design.md).

**Location**: [lib/rxdb/sync/](../../lib/rxdb/sync/)

| File | Role |
|---|---|
| `manager.ts` | `SyncManager`: signed-in user, tracked matches, scorer claim, resume on reconnect/foreground |
| `match-sync.ts` | The five replications of one match (`matches`, `sets`, `player_stats`, `score_points`, `events`) |
| `reference-sync.ts` | Pull-only replications of reference tables |
| `replication.ts` | `replicateSupabase()`: RxDB <-> Supabase adapter (pull by `_modified` checkpoint, push row by row) |
| `pending-changes.ts` | `pending_changes` local collection: every unsent row, filled by collection hooks |
| `dependencies.ts` | Parent-first gate (foreign keys) and claim gate |
| `errors.ts` | Push error classification (temporary / permanent / superseded) |
| `conflict-handler.ts` | The scoring device wins conflicts on match data |
| `tracked-matches.ts`, `sync-state.ts` | Local documents shared by every tab |
| `scorer-claim.ts` | `claim_match_scorer` / `get_match_scorer` RPCs |
| `take-back.ts` | Discards superseded (take-back) or rejected (account deletion) changes: rows and replication meta set to the server's version |
| `platform/` | `SyncPlatform` (connectivity, foreground, device id); `web.ts` for the browser |
| `status.ts` | Sync badge state |

### What gets synced

- **Reference tables** (`championships`, `seasons`, `match_formats`, `clubs`, `teams`, and `club_members`/`team_members` of the user's clubs/teams): pull-only, from sign-in.
- Reference replication identifiers are `sync2_<table>_v<schema version>_<user>_<filter>`. A schema bump of a reference collection therefore starts a fresh checkpoint and pulls the table again in full once, so rows changed on the server before the device knew the new columns are not missed. A schema change of any synced collection needs a `version` bump with a `migrationStrategies` entry (`collections.ts`, `RxDBMigrationSchemaPlugin`), never a `DB_GENERATION` bump.
- **Match data**: one pull+push replication per (table, tracked match), identifier `sync2_<table>_match_<matchId>`, filtered to the match; a push modifier drops other matches' rows. A match is tracked once the live page calls `syncMatch(matchId)`. Tracked matches live in the `tracked-matches` local document and are replicated **from app start on every screen**, by the leader tab only. A match leaves the list 14 days after it was last opened, once nothing of it is pending, rejected or superseded. A lost match (another device took it over) keeps its banner and superseded changes for those 14 days, so taking scoring back can discard them; a match with superseded changes stays tracked until then. After that it is no longer checked on resume and is pruned: first it is aligned with the server like a take-back (each superseded row becomes the server's version, or a local tombstone that is never pushed) and its superseded entries are deleted. This alignment talks to the server, so it runs outside the lifecycle queue (nothing waits for it), in the leader tab only, bounded by 10 s; if it fails, times out or the match was opened meanwhile (offline, server error) the match stays tracked and the pruning is retried at the next start. A match tracked for another account is not handed to the account that opens it while that account's changes to it are unsent on the device.
- First start after the sync rework (`upgrade.ts`): local matches the server still has are tracked and every local row of theirs is marked pending (the badge shows the rescue until each row is confirmed, marked with a few bulk writes; if marking fails the upgrade throws and runs again at the next start); `lastOpenedAt` is the match's own date (never in the future), so old matches are pruned once their rescue is done. Without a session or offline, nothing is seeded and it runs again at the next start. An unreadable `lastOpenedAt` counts as old.
- `syncMatch(matchId)` waits (bounded by its timeout) for the user to be set, because the live page can call it before the provider's `setUser`.

### Local database

- The local database has exactly 13 collections: the 12 tables plus `pending_changes`. RxDB's free edition refuses more than 13 open collections per JavaScript process (error COL23; each browser tab is its own process), so adding a collection requires RxDB Premium or removing one.
- The database is created with `allowSlowCount: true`, because `pending_changes` counts filter on non-indexed fields / `$in`, which RxDB rejects on Dexie otherwise.

### Server columns and triggers

- `_modified` (all 12 tables): server-clock checkpoint, set on every insert/update. Not in local schemas; `pickSchemaFields` drops it and any other column the local schema doesn't know.
- `updated_at`: time of the last edit. Requests with `x-device-id` (sync) keep the device's value; other requests (API layer) get `now()`.
- `matches.archived_at` is deliberately **not** in the RxDB `matchSchema`: pull and push carry schema fields only, so a device never reads, sets or resets the archive (a push can't unarchive a match). Archive, restore and delete go through the API layer. After deleting an upcoming match, `SyncManager.forgetMatch(matchId)` stops tracking it on that device (unless it still has pending, rejected or superseded changes); other devices drop it through the usual pruning of untouched tracked matches.
- `matches.scorer_*` + `claim_match_scorer` / `get_match_scorer`: one scoring device per match. A trigger refuses sync writes from another device (`P0001 scorer_mismatch`).

### Push rules

- Rows are sent one at a time. A row waits (up to 5 s, then retried) while a parent insert of the same match is unsent (`sets -> matches`, `player_stats/score_points/events -> sets`).
- A batch stops at the first row that must wait (for a parent insert or for an offline claim); the remaining rows are retried with the batch.
- Rows that reached a final outcome (uploaded, rejected, superseded) are not sent or reported again when their batch is retried.
- Conflicts on match data: if the device knew a previous server version, the device wins; otherwise the later `updated_at` wins.
- Nothing is pushed without a session: supabase-js would send the anon key. The batch is retried until the session is back.
- Errors: network/auth/server errors retry forever without counting; `parent_missing`/unknown errors count, and are rejected after 20 attempts (`too_many_attempts`). These permanent errors are rejected at once: `rls`, `invalid_data`, `schema_mismatch`, `duplicate` (unique violation), `reference_missing` (a foreign key to a table outside the match), `deleted_on_server` (the row is gone from the server) and `parent_rejected` (the parent row was rejected, so its children are rejected with it and re-queued with it on **Retry**). A rejected row never blocks later rows, except as a rejected unsent parent insert. `scorer_mismatch` marks the match's unsent rows `superseded`.
- Rejected rows stay in `pending_changes` with a reason; the badge's **Retry** re-queues them (an entry whose row is gone from the device entirely is dropped with a warning).
- **Discarding rejected rows** (`SyncManager.discardRejected(matchId?)`, used by the account deletion card): the same alignment as a take-back (`planRejectedDiscard` + `applyDiscardPlan` in `take-back.ts`): each rejected row becomes the server's version, or a local tombstone that is never pushed, the replication meta is set to the same state, and the entries are deleted. It stops the affected matches' replications, reads the server's version of every refused row (bounded by 15 s, `DISCARD_TIMEOUT_MS`, the request is aborted), and only then writes, locally; the replications restart whatever happened. Before writing, the local rows are read, then the entries' status straight from storage (not the document cache); only rows whose entry is still rejected are written, against the rows read, and an entry is deleted only if unchanged since it was read. Because the pending hook marks an entry before its row is written, an edit made meanwhile is either seen as pending (left alone) or makes the write conflict (left as it is). This relies on that mark-then-write order; rows and entries are separate collections, so it is not one atomic step. Pending entries are never touched. Leader tab only (it waits up to 5 s to lead). Failures change nothing: `DiscardBlockedError` (`other-tab`: another tab leads, the card says to close the other tabs; `timeout`) or the server's error.
- A `pending` entry is cleared when its version is uploaded, or by the settle check that runs when the table's replication for the match is idle and in sync (`clearSettled`). An entry whose write never landed (the hook marks the row before writing it, so closing the app in between leaves an entry for a version the device doesn't have) is dropped by that check once it is 30 s old (`SETTLE_GRACE_MS`); if it is younger, the check runs again when the 30 s are up, so the badge doesn't wait for other activity on the table.
- An UPDATE that matches no row while the server row is unchanged is a refusal: `rls` with a session, a temporary `auth` error without one (match tables are publicly readable, so a lost session reads the row back unchanged).
- After a claim is lost, the live page is read-only: scoring, set setup, substitutions/events and undo are blocked, because the match is no longer replicated.

### Scoring device claim

One device scores a match (`matches.scorer_*`). The live page claims it when opened online; the claim state of a tracked match is `held`, `pending-force` or `lost` (`claim` in `tracked-matches`).

- **Offline**: confirming "score on this device" marks the claim `pending-force`. Before the match's first upload the device forces the claim (one RPC at a time, shared by the five replications); while the RPC cannot be reached the match's rows stay pending, and the gate re-reads the tracked entry before forcing so a claim that just landed is not forced twice. A claim the server refuses (`P0002`/`42501`, `forbidden`) stops the match from being tracked if it was tracked only for this claim, and the page shows a "cannot score this match" prompt instead of the offline one. A lost claim is only taken back online.
- **Takeover**: a refused push (`scorer_mismatch`) or the claim check on resume marks the match `lost`: its unsent rows become `superseded` and the page is read-only with a banner.
- **Take-back** (`takeBackMatch`): stops the match's replications, forces the claim, discards the device's superseded changes (`take-back.ts`: each row becomes the server's version, or a local tombstone that is never pushed; the replication meta is set to the same state so nothing is re-sent), marks the claim `held`, restarts the replications and pulls the match again. If the server cannot be reached after the forced claim, the claim stays `lost`; the next resume sees the server naming this device and completes the take-back, and the open live page refreshes itself.

### Not paused offline

Replications are never paused: RxDB's retry waits for the `online` event. Reconnecting or coming back to the foreground calls `reSync()` and re-checks scorer claims; a lost match whose server holder is this device (a take-back whose reset failed after its forced claim) has its take-back finished then.

### Data-loss guards

- Settings "clear local data" buttons are disabled while their tables have unsent rows.
- A schema-error database reset (`?remove-database=true` or dev auto-reset) is refused while the unsent hint (`volleystats:unsent-changes` in localStorage) is non-zero. Both reset links ("Clear local database", "Delete local data anyway") do a full page load, and the `remove-database` parameter is removed from the address once the reset ran, so a reload cannot reset again without confirmation. `SyncStatusProvider` (in `app/layout.tsx`, inside `LocalDatabaseProvider`) computes the sync status once for the badges and flags (`useSyncStatus()`) and keeps the hint up to date.
- **A future `DB_GENERATION` bump must not delete a database that still has unsent rows**: keep the old database until its `pending_changes` is empty (open it with the old schema, let its replications finish, then delete it).
- Sign-out with unsent changes asks first; local data is kept and uploads when the same user signs back in.

---

## What Works Offline

**Offline** (after the match has been opened once online so `syncMatch` could pull it):
✅ **Live match tracking** (scoring, stats, set setup)
✅ Player substitutions and other match events
✅ Undo/redo operations
✅ Cold start / reload of the live match page while offline: the service worker serves the page (web only: its copy is kept for 24 h after the last visit), `AuthProvider` uses the profile saved on the device ([lib/auth/user-cache.ts](../../lib/auth/user-cache.ts)), also when the session expired and can't be renewed, and the live page skips the blocking `syncMatch` wait (replication resumes when the connection returns and the session is renewed)
✅ Opening a match already on the device while the server stays silent: the profile is waited for 3 s (`START_LIMIT_MS`), then the archive check and the scorer claim for 5 s in all (`SERVER_CHECK_BUDGET_MS`); past that the page follows its offline path, and a late answer to the claim only updates the prompt (`promptAfterLateClaim`)

**Requires Online**:
❌ Opening a match for the first time on a device
❌ Starting the app offline on a device that has never signed in online (no saved profile)
❌ Teams, championships, match list, settings and other non-live screens (direct Supabase via the API layer); opened offline from inside the app, the teams, championships and match list screens show the in-app offline screen (`OfflineGate`, see [07-features.md](07-features.md#offline-gate)) instead of an empty page
❌ Match statistics page from the live page (its stats button is disabled offline; the stats page itself falls back to local data)
❌ Real-time updates from other users
❌ Authentication (login/signup)
❌ Avatar uploads
❌ FFVB match imports (admin only, web build only)

**Service worker** ([app/sw.ts](../../app/sw.ts), Serwist):
- Precaches the build's JS/CSS and runtime-caches pages, images and fonts (`defaultCache`); Supabase API calls are NetworkOnly, so non-live screens always read live data and no user data sits in Cache Storage.
- `SerwistProvider` keeps `cacheOnNavigation` on: each client-side navigation asks the worker to fetch and cache that page, which is what lets the live page load again offline (together with the saved profile, see below). It costs one extra page request per navigation.
- `reloadOnOnline` is off so reconnecting does not reload a live match.
- `/` and `/matches/live` are served from their saved copy when the web server hasn't answered after 5 s; without a copy they wait for it.
- A page that can't load (offline or a weak signal) gets `public/offline.html` (Serwist `fallbacks`, document requests only; precached through the default `public/**/*` glob). It is static (inline CSS and texts in five languages, picked from the language saved on the device (`localStorage` key `volleystats:locale`) or the browser language) and its **Back to the live match** button opens the match the live page saves in `localStorage` (`volleystats:last-live-match`, see [lib/matches/last-live-match.ts](../../lib/matches/last-live-match.ts)) when it was left by the person whose profile is saved on the device, or goes back in history when there is none.
- `skipWaiting` + `clientsClaim`: a new deploy takes over open tabs immediately. A tab still running the previous build that then goes offline and needs a chunk it never loaded can fail to load it; reload once online.
- After an RxDB major upgrade (`DB_GENERATION` bump), the new build deletes the old local databases. A tab still running the old build loses its database connection mid-session; reload it.

**Saved profile** ([lib/auth/user-cache.ts](../../lib/auth/user-cache.ts)): after each successful profile load, `AuthProvider` stores the user (profile + team/club memberships) in `localStorage` (`volleystats:cached-user`). It is used when the server can't be reached or stays silent at the start, including when the stored session expired and can't be renewed (`whyNoSession`); with a session, only for its user id. Once the session is renewed or the connection returns, the profile is reloaded in the background. It is removed, with the last live match, on sign-out (`signOutOfDevice` also drops the stored session when the server can't be told), when the server refuses the session, and whenever the app starts with no session stored.

**User Experience**:
- The sync badge (header and live page) shows "All saved", "Saving N changes...", "N changes saved on this device", "N changes couldn't be saved" (with **Retry**), or "changes from another account".
- Matches with unsent changes are flagged in the match list.
- Opening a match another device scores asks before taking over; the previous device becomes read-only and keeps its unsent changes as "not uploaded".
- Leaving a match in progress through the app (header links, logo, sign out) asks first, with the match's unsent count (`LeaveGuardProvider`, `useLeaveGuard`, `GuardedLink`). Browser Back is not intercepted. Finished matches leave freely.
