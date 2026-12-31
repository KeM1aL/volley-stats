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
| `settlement.ts`, `match-record.ts` | Settling a match two devices recorded: reading the server's record, which one is kept, rewriting the match here to the server's |
| `replace-record.ts` | Puts this device's record in the place of the server's: the call of `replace_match_record`, what is sent, what each refusal means |
| `loose-events.ts` | Sends the comments and events outside the sets, whoever scores |
| `replication-meta.ts` | Reads and writes what the replications believe the server has |
| `discard-changes.ts` | Discards superseded (pruning) or rejected (account deletion) changes: rows and replication meta set to the server's version |
| `platform/` | `SyncPlatform` (connectivity, foreground, device id); `web.ts` for the browser |
| `status.ts` | Sync badge state |

### What gets synced

- **Reference tables** (`championships`, `seasons`, `match_formats`, `clubs`, `teams`, and `club_members`/`team_members` of the user's clubs/teams): pull-only, from sign-in.
- Reference replication identifiers are `sync2_<table>_v<schema version>_<user>_<filter>`. A schema bump of a reference collection therefore starts a fresh checkpoint and pulls the table again in full once, so rows changed on the server before the device knew the new columns are not missed. A schema change of any synced collection needs a `version` bump with a `migrationStrategies` entry (`collections.ts`, `RxDBMigrationSchemaPlugin`), never a `DB_GENERATION` bump.
- **Match data**: one pull+push replication per (table, tracked match), identifier `sync2_<table>_match_<matchId>`, filtered to the match; a push modifier drops other matches' rows. A match is tracked once the live page calls `syncMatch(matchId)`. Tracked matches live in the `tracked-matches` local document and are replicated **from app start on every screen**, by the leader tab only. A match leaves the list 14 days after it was last opened, once nothing of it is pending, rejected or superseded. A lost match (another device took it over) keeps its banner and superseded changes for those 14 days, so taking scoring back can compare them; a match with superseded changes stays tracked until then. After that it is no longer checked on resume and is pruned: its comments outside the sets are sent, then it is aligned with the server (each superseded row becomes the server's version, or a local tombstone that is never pushed) and its superseded entries are deleted. This alignment talks to the server, so it runs outside the lifecycle queue (nothing waits for it), in the leader tab only, bounded by 10 s; if it fails, times out or the match was opened meanwhile (offline, server error) the match stays tracked and the pruning is retried at the next start. A match tracked for another account is not handed to the account that opens it while that account's changes to it are unsent on the device.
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

- Rows are sent one at a time, except when a record replaces another device's: then the whole of it goes through a database function (see Settling). A row waits (up to 5 s, then retried) while a parent insert of the same match is unsent (`sets -> matches`, `player_stats/score_points/events -> sets`).
- A batch stops at the first row that must wait (for a parent insert or for an offline claim); the remaining rows are retried with the batch.
- Rows that reached a final outcome (uploaded, rejected, superseded) are not sent or reported again when their batch is retried.
- A pull that read a row before this device uploaded a newer version of it gives RxDB the uploaded version: otherwise a slow pull would put the older one back.
- Conflicts on match data: if the device knew a previous server version, the device wins; otherwise the later `updated_at` wins.
- Errors: network/auth/server errors retry forever without counting; `parent_missing`/unknown errors count, and are rejected after 20 attempts (`too_many_attempts`). These permanent errors are rejected at once: `rls`, `invalid_data`, `schema_mismatch`, `duplicate` (unique violation), `reference_missing` (a foreign key to a table outside the match), `deleted_on_server` (the row is gone from the server) and `parent_rejected` (the parent row was rejected, so its children are rejected with it and re-queued with it on **Retry**). A rejected row never blocks later rows, except as a rejected unsent parent insert. `scorer_mismatch` marks the match's unsent rows `superseded`.
- Rejected rows stay in `pending_changes` with a reason; the badge's **Retry** re-queues them (an entry whose row is gone from the device entirely is dropped with a warning).
- **Discarding rejected rows** (`SyncManager.discardRejected(matchId?)`, used by the account deletion card): the same alignment as the pruning of a lost match (`planRejectedDiscard` + `applyDiscardPlan` in `discard-changes.ts`): each rejected row becomes the server's version, or a local tombstone that is never pushed, the replication meta is set to the same state, and the entries are deleted. It stops the affected matches' replications, reads the server's version of every refused row (bounded by 15 s, `DISCARD_TIMEOUT_MS`, the request is aborted), and only then writes, locally; the replications restart whatever happened. Before writing, the local rows are read, then the entries' status straight from storage (not the document cache); only rows whose entry is still rejected are written, against the rows read, and an entry is deleted only if unchanged since it was read. Because the pending hook marks an entry before its row is written, an edit made meanwhile is either seen as pending (left alone) or makes the write conflict (left as it is). This relies on that mark-then-write order; rows and entries are separate collections, so it is not one atomic step. Pending entries are never touched. Leader tab only (it waits up to 5 s to lead). Failures change nothing: `DiscardBlockedError` (`other-tab`: another tab leads, the card says to close the other tabs; `timeout`) or the server's error.
- A `pending` entry is cleared when its version is uploaded, or by the settle check that runs when the table's replication for the match is idle and in sync (`clearSettled`). An entry whose write never landed (the hook marks the row before writing it, so closing the app in between leaves an entry for a version the device doesn't have) is dropped by that check once it is 30 s old (`SETTLE_GRACE_MS`); if it is younger, the check runs again when the 30 s are up, so the badge doesn't wait for other activity on the table. Nothing is cleared on the word of a replication that was stopped, or is being stopped: RxDB then ends a push that failed as if it had passed, and the row was never sent.
- An UPDATE that matches no row while the server row is unchanged is a refusal: `rls` with a session, a temporary `auth` error without one (match tables are publicly readable, so a lost session reads the row back unchanged).
- After a claim is lost, the live page is read-only: scoring, set setup, substitutions/events and undo are blocked, because the match is no longer replicated.

### Scoring device claim

One device scores a match (`matches.scorer_*`). The live page asks for scoring when it opens; the claim of a tracked match (`claim` in `tracked-matches`) says what this device may do:

| `claim` | Meaning | Local writes | Uploads and pulls |
|---|---|---|---|
| `null` | only opened | refused | yes (rows left by an older version of the app) |
| `held` | the server named this device, **and** the match was read from the server since | yes | yes |
| `pending-force` | scored without reaching the server, or its record is about to replace another one | yes | held back until settled |
| `settling` | the server's record is replacing the one on this device | refused | held back until settled |
| `lost` | another device scores | refused | stopped |

**One rule on writing.** `mayWriteMatch` is checked by the hooks every local write goes through, before and after the row's entry is marked. Screens write through `SyncManager.record(matchId, displayed, write)`, which also refuses an action computed from a screen that is behind the match stored on the device (another tab scored, the match was settled): the score, server and rotation of an action come from the screen. A refusal is a `WriteRefusedError` (`scoring-moved` or `screen-behind`), nothing is written, and the page says why. Read the match for that with `storedRows`, not `find()`: the query cache lags behind another tab.

**Settling.** Every way of getting scoring settles the match (`settleClaimed`): the server's match is read, one record is kept whole, on the server and here, and the claim becomes `held` (or `lost`) last. An interrupted settlement is done again.

- There is something to choose only when this device has unsent changes **and** another device recorded something: the server has a row this device never had, or deleted one it still has (`changedElsewhere`). A claim alone, an edited row or an upload whose answer was lost prove nothing. One device alone never compares.
- The more complete record (`goesFurther`): a match won beats one that isn't, then the most rallies, counted from distinct point numbers (a set row counts only for a set without points). The server's on a tie.
- **No duration decides anything.** Waiting only leads to looking again. In doubt (the match can't be read, or keeps changing) this device keeps its whole record and doesn't take scoring.
- Server's record kept: the match here becomes the server's, nothing is sent. This device's kept and nobody else recorded anything: its rows upload one by one, as usual. This device's kept over another one: it replaces it whole, see below. The match row keeps the server's fields that aren't the score (date, place) and the players added late here.
- Comments and events outside the sets are kept from both sides (`sendLooseEvents`, sent without `x-device-id`).

**Reading the server's record** (`readServerRecord`). The tables are read apart, so the server is asked first when the match last changed (`get_match_scorer`, `last_activity_at`); a row read with a later `_modified` means that a write crossed the reading, and all of it is read again, four times at most, then at the next retry. The window is one round trip, so a device scoring a point every few seconds doesn't prevent it; one uploading a long backlog row by row on a slow network can, until it is done. `_modified` is the time its transaction **started**: a write that started before the question and is committed after the tables were read isn't seen. Each write is a transaction of one statement, so this takes a write in progress at that very moment; the claim doesn't exclude it either (the scorer is checked when the write starts, and an update takes no lock on the match row). That is why nothing rests on one reading: before a takeover, the match is read again after the claim; the function that replaces a record refuses when the match isn't the one that was read; and a replacement only counts as done once the server was read again.

**Replacing another device's record** (`replace-record.ts`). One call of the database function `replace_match_record(p_match_id, p_seen, p_record)`: the whole record passes in one transaction, or nothing does. A screen or another device therefore never sees anything but one of the two records, and there is never a half-sent one to recognize or to finish. A device that recorded the match alone never calls it: its rows upload one by one.

- **The function must be in the database before this version of the app is released.** Without it (`PGRST202`) matches scored on one device work as before, but a record that should replace another one stays on its device with the reason `server_outdated`; it goes at the next **Retry** or start of the app once the function exists. It never falls back to several requests.
- `p_seen`: the SHA-256 of one line per row read, `<table>/<id>/<_modified in microseconds>`, sorted, removed rows included, events outside the sets left out (`seenOf`). It says which match was compared; the function answers `match_changed` when it isn't that one any more. A row without a readable time stops the call.
- `p_record`: the match's status, set totals, players and `updated_at`; then the live rows of the live sets (`recordRows`), with the same fields in every row of a table. Never `_modified`, never an event outside the sets.
- The function marks the rows only the other record has as `_deleted` and leaves their `updated_at`: this is how the replaced device recognizes them (`wasReplaced`). Sent again after a lost answer, it finds the record in place and changes nothing.
- **Then the server is read once more.** A row that this device didn't send may have come in: a request of the former device that the server had started before. Any live row counts, one in a removed set too; only the events outside the sets don't. While this device scored all along (the claim still has the time given in the function's answer), such a row is the end of the former record, and a second call removes it. If another device scored in between, even if this one has scoring back, the row is that device's work: the two records are compared again.

| Answer | What the device does |
|---|---|
| done, or already in place | reads the server again (above), then holds scoring |
| `match_changed` | reads and compares again, five readings at most, then at the next retry; a match that never stops changing ends refused, `too_many_attempts` |
| `scorer_mismatch` | another device took scoring: compared again at the next retry, like any match scored on two devices |
| no network, 5xx, `40P01`, lost session | sent again with the usual delays, as long as it takes |
| `57014`, or no answer within the time a large request gets | the same, but the fifth in a row ends refused, `too_slow` |
| `PGRST202` | refused, `server_outdated` |
| `record_not_stored`: the server would keep something else than what was sent | refused, `not_stored` |
| `match_not_found`, `match_not_allowed` | refused, `deleted_on_server`, `rls` |
| `invalid_record`, `invalid_device_id`, any `22xxx` or `23xxx` | refused: `invalid_data`, `duplicate`, or `reference_missing` (a player who no longer exists) |

- **Refused** means: nothing changed on the server, the record stays whole here, every unsent row of the match is `rejected` with the reason, and the badge offers **Retry**. It goes again on **Retry**, at the next start of the app, or when something more was recorded, five minutes after the refusal at the soonest (`REFUSED_RECORD_RETRY_MS`); between those, nothing is asked of the server for it. Discarding the refused changes (`discardRejected`) gives the match back to the server's record.
- **The match can be scored meanwhile**, in every case above and without network. The claim is `pending-force`, never `settling`: an action tapped during the call is recorded at once and uploaded after it, row by row; one recorded after a failure is part of the record sent next. `replacing` on the tracked match remembers that this record was chosen over another one, under which claim, and how far that other one went. The choice stands, over a cut, a lost answer or a restart, as long as nobody else got scoring (the claim's time is the same) and this record still goes further than the one it replaces: what is left goes whole again instead of row by row, and a late row of the former device doesn't bring its record back.
- Only the tab that replicates sends it.

What the app leaves when it closes: before the call, or during a call that doesn't pass, the server has the other record and this device its own; after a call that passed, answered or not, the server has this device's record. Either way the next start reads and compares again, and ends with the same record in both places.

**Why devices can't take scoring from each other for ever.** For each match a device remembers the furthest record it took scoring over by itself, and how many times (`tookOver`). It counts **before** it asks, so a takeover whose answer is lost counts too, and the count is stored: closing the app doesn't start it again, only a record that goes further does. A request that never got through isn't counted twice: the other device's claim still has the same time (`from`), so it is the same request sent again. It does it only over a record that goes strictly less far than its own, and only if that record goes further than the last one it took over, or for the third time at most over the same (`MAX_TAKEOVERS_OF_A_RECORD`: a takeover may be cut before the record is replaced). So each device takes scoring by itself a bounded number of times, whatever the others do, however many they are: records are bounded by its own, which only grows when a person scores. After that the person decides: the live page says that the match is scored on two devices and offers to take over (`lostTo` on a `pending-force` match), opening the match asks, as for any match another device scores, and the device keeps its record, and can go on scoring, until then. In practice there is one takeover per device at most: the most complete record replaces the others, and no device replaces it.

**Why one settlement can't go on for ever.** It reads the server five times at most (`SETTLE_READS`) and calls the function less often than it reads. The next attempt comes with the delay of the replications (5 s). Attempts that no connection explains are counted, and the fifth ends refused, with a message; a refused record waits for a person, or for something new to send. What remains without a limit is a server that can't be reached, asked at the same delay as for any other row.

**How each path uses it:**

- **Opening** (`claimMatch`): asks without forcing. A match already `held` costs that one request; otherwise it is read and settled before it can be scored. The page waits 5 s in all, then opens a `held`/`pending-force` match as it is, or asks the offline question.
- **Without network** (`claimMatchOffline`, or an upload that can't reach the server): `pending-force`. Once the server answers, the device compares **before** asking for scoring. Not more complete: it becomes `lost` without disturbing the device scoring. More complete: it takes scoring by itself (within the bound above), then compares again. The other device may have been uploading a longer record row by row: refused from then on, it compares in turn, and takes scoring back.
- **Taking over or back** (`takeScoring`, the person's choice): forces the claim (unless the server already names this device), then settles. The page can score as soon as the record is about to be sent. If the server's match can't be read, nothing can be scored and the page offers a retry; the next resume finishes it.
- **Refused by the server** (`isClaimForbidden`: the match was deleted, or this person may no longer score it): there is nothing to settle, so the gates open and each row ends refused with its reason. If another device scores the match, it is `lost` instead.
- **Takeover seen by the other device**: a refused push (`scorer_mismatch`), the pull gate or the check on resume marks the match `lost`: its unsent rows become `superseded` and the page is read-only with a banner. A device online when it was taken over never takes scoring back by itself.
- **A record made without network, or kept over another one**, is remembered (`unsentRecord`) until it is all uploaded: the server only has a part of it, so losing scoring meanwhile settles the match again instead of waiting for the person. When nothing was recorded elsewhere but what is unsent here doesn't go further (an undo, an event of a set), the match is `lost` and those changes are kept aside (`superseded`).

`SyncManager.settled$` tells the screens: `SyncToasts` says which score was kept, the live page shows the match again. The banner also shows above the final score.

**Telling a device that its record was replaced.** `replaced` on the tracked match says it, from then on and over restarts, until this device holds scoring again. The banner reads it. The points of this device leave it when the other record comes in, so it is noted before that, wherever it comes in:
- while settling, when the server's record takes the place of points that the server never had or deleted as they were (`replacesPoints`; a point undone by the scoring device got a new time instead);
- in the pull gate, on a device that hasn't learned yet that it lost scoring. Once the rows are stored it asks who scores: a finished match is opened without a claim;
- on a `lost` match, which pulls nothing: `wasReplaced` asks the server for the points deleted as they were, at each resume, and while the live page is open (every 5 s for a minute, then every 30 s): the other device may have taken scoring long before its record gets through.

Limits:
- A device alone uploads row by row. One that takes scoring in the middle finds a part of its record; the first one, back online, settles the match again.
- A late row of the former device that comes in after the last reading stays beside the record until the match is replaced again. One that comes in before it goes, even if the app was closed in between, unless another device gets scoring first: that one then goes on with it.
- A record that a row of the server's rules refuses waits as a whole, however good its other rows are: the person sees the reason, and which player is missing can only be repaired on the website.
- A record of more than 5,000 rows in one table is refused (`invalid_data`).
- How often a record was refused is only known until the app closes: each start tries again.
- When the server's record is the one kept, nothing is uploaded, so there is no last reading: a write of the other device that was in progress during the takeover can be missing from the match here.
- A set without points (old matches) counts by its score, which nothing verifies.
- A device whose record was all uploaded, then replaced while its app stays open and untouched, learns it on its next action, when the app comes back to the foreground or when the connection returns.

### Not paused offline

Replications are never paused: RxDB's retry waits for the `online` event. Reconnecting or coming back to the foreground calls `reSync()` and re-checks scorer claims; a match scored without network is settled then, and so is a lost match whose server holder is this device (scoring was taken back, then the server couldn't be read).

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
✅ Cold start / reload of the live match page while offline: the service worker serves the page (web only: its copy is kept for 24 h after it was last fetched from the server), `AuthProvider` uses the profile saved on the device ([lib/auth/user-cache.ts](../../lib/auth/user-cache.ts)), also when the session expired and can't be renewed, and the live page skips the blocking `syncMatch` wait (replication resumes when the connection returns and the session is renewed)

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
- Precaches the build's JS/CSS and runtime-caches pages, images and fonts (`defaultCache`, except that `/` and `/matches/live` open from their saved copy when the web server stays silent for 5 s); Supabase API calls are NetworkOnly, so non-live screens always read live data and no user data sits in Cache Storage.
- `SerwistProvider` keeps `cacheOnNavigation` on: each client-side navigation asks the worker to fetch and cache that page, which is what lets the live page load again offline (together with the saved profile, see below). It costs one extra page request per navigation.
- `reloadOnOnline` is off so reconnecting does not reload a live match.
- A page that can't load (offline or a weak signal) gets `public/offline.html` (Serwist `fallbacks`, document requests only; precached through the default `public/**/*` glob). It is static (inline CSS and texts in five languages, picked from the language saved on the device (`localStorage` key `volleystats:locale`) or the browser language) and its **Back to the live match** button opens the match the live page saves in `localStorage` (`volleystats:last-live-match`, see [lib/matches/last-live-match.ts](../../lib/matches/last-live-match.ts)) when it was left by the person whose profile is saved on the device, or goes back in history when there is none.
- `skipWaiting` + `clientsClaim`: a new deploy takes over open tabs immediately. A tab still running the previous build that then goes offline and needs a chunk it never loaded can fail to load it; reload once online.
- After an RxDB major upgrade (`DB_GENERATION` bump), the new build deletes the old local databases. A tab still running the old build loses its database connection mid-session; reload it.

**Saved profile** ([lib/auth/user-cache.ts](../../lib/auth/user-cache.ts)): after each successful profile load, `AuthProvider` stores the user (profile + team/club memberships) in `localStorage` (`volleystats:cached-user`). It is used when the server can't be reached or stays silent at the start, including when the stored session expired and can't be renewed (`sessionStatus`); with a session, only for its user id. Once the session is renewed or the connection returns, the profile is reloaded in the background. It is removed, with the last live match, on sign-out (`signOutOfDevice` also drops the stored session when the server can't be told), when the server refuses the session, and whenever the app starts with no session stored.

**User Experience**:
- The sync badge (header and live page) shows "All saved", "Saving N changes...", "N changes saved on this device", "N changes couldn't be saved" (with **Retry**), or "changes from another account".
- Matches with unsent changes are flagged in the match list.
- Opening a match another device scores asks before taking over; the previous device becomes read-only and keeps its unsent changes as "not uploaded", compared if scoring is taken back.
- When two devices recorded the same match, the more complete score is kept without a question, and both devices are told.
- Leaving a match in progress through the app (header links, logo, sign out) asks first, with the match's unsent count (`LeaveGuardProvider`, `useLeaveGuard`, `GuardedLink`). Browser Back is not intercepted. Finished matches leave freely.
