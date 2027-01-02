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
- **Database generation**: the local database is named `volleystats_db_v17` (`DB_GENERATION` in [database.ts](../../lib/rxdb/database.ts)). RxDB major versions do not share an on-disk format, so when upgrading RxDB's major version, bump `DB_GENERATION`: older databases are deleted on startup and the live match re-syncs from Supabase (unsent changes and scores put aside in the old version are lost with it, unless they are moved first). Never bump it while devices may hold some; see Data-loss guards. Covered by `tests/e2e/04c-rxdb-legacy.spec.ts`.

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
| `errors.ts` | Push error classification (temporary / permanent / another device scores) |
| `conflict-handler.ts` | The scoring device wins conflicts on match data; the match row is merged field by field |
| `tracked-matches.ts`, `sync-state.ts` | Local documents shared by every tab |
| `scorer-claim.ts` | `claim_match_scorer` / `get_match_scorer` RPCs |
| `exit-check.ts` | The exit rule: whether the server has another device's work that this one never took in |
| `settlement.ts`, `match-record.ts` | A match two devices recorded: reading both scores, whether there is something to choose, rewriting the match here to the server's |
| `replace-record.ts` | Puts this device's score in the place of the server's: the call of `replace_match_record`, what is sent, what each refusal means |
| `set-aside.ts` | The scores that were not kept, on this device only |
| `loose-events.ts` | Sends the comments and events outside the sets, whoever scores |
| `replication-meta.ts` | Reads and writes what the replications believe the server has |
| `discard-changes.ts` | Discards the rejected changes (account deletion): rows and replication meta set to the server's version |
| `platform/` | `SyncPlatform` (connectivity, foreground, device id); `web.ts` for the browser |
| `status.ts` | Sync badge state |

### What gets synced

- **Reference tables** (`championships`, `seasons`, `match_formats`, `clubs`, `teams`, and `club_members`/`team_members` of the user's clubs/teams): pull-only, from sign-in.
- Reference replication identifiers are `sync2_<table>_v<schema version>_<user>_<filter>`. A schema bump of a reference collection therefore starts a fresh checkpoint and pulls the table again in full once, so rows changed on the server before the device knew the new columns are not missed. A schema change of any synced collection needs a `version` bump with a `migrationStrategies` entry (`collections.ts`, `RxDBMigrationSchemaPlugin`), never a `DB_GENERATION` bump.
- **Match data**: one pull+push replication per (table, tracked match), identifier `sync2_<table>_match_<matchId>`, filtered to the match; a push modifier drops other matches' rows. A match is tracked once the live page calls `syncMatch(matchId)`. Tracked matches live in the `tracked-matches` local document and are replicated **from app start on every screen**, by the leader tab only. A match leaves the list 14 days after it was last opened, once nothing of it is unsent (whatever the status) and no score is to choose. A match tracked for another account is not handed to the account that opens it while that account's changes to it are unsent on the device.
- First start after the sync rework (`upgrade.ts`): local matches the server still has are tracked and every local row of theirs is marked pending (the badge shows the rescue until each row is confirmed, marked with a few bulk writes; if marking fails the upgrade throws and runs again at the next start); `lastOpenedAt` is the match's own date (never in the future), so old matches are pruned once their rescue is done. Without a session or offline, nothing is seeded and it runs again at the next start. An unreadable `lastOpenedAt` counts as old.
- `syncMatch(matchId)` waits (bounded by its timeout) for the user to be set, because the live page can call it before the provider's `setUser`.

### Local database

- The local database has exactly 13 collections: the 12 tables plus `pending_changes`. RxDB's free edition refuses more than 13 open collections per JavaScript process (error COL23; each browser tab is its own process), so adding a collection requires RxDB Premium or removing one.
- The database is created with `allowSlowCount: true`, because `pending_changes` counts filter on non-indexed fields / `$in`, which RxDB rejects on Dexie otherwise.

### Server columns and triggers

- `_modified` (all 12 tables): server-clock checkpoint, set on every insert/update. Not in local schemas; `pickSchemaFields` drops it and any other column the local schema doesn't know.
- `updated_at`: time of the last edit. Requests with `x-device-id` (sync) keep the device's value; other requests (API layer) get `now()`.
- `matches.archived_at` is deliberately **not** in the RxDB `matchSchema`: pull and push carry schema fields only, so a device never reads, sets or resets the archive (a push can't unarchive a match). Archive, restore and delete go through the API layer. After deleting an upcoming match, `SyncManager.forgetMatch(matchId)` stops tracking it on that device (unless something of it is unsent, or a score is to choose); other devices drop it through the usual pruning of untouched tracked matches.
- `matches.scorer_*` + `claim_match_scorer` / `get_match_scorer`: one scoring device per match. A trigger refuses sync writes from another device (`P0001 scorer_mismatch`).

### Push rules

- Rows are sent one at a time, except when a person keeps this device's score over another one: then the whole of it goes through a database function (see Two scores). A row waits (up to 5 s, then retried) while a parent insert of the same match is unsent (`sets -> matches`, `player_stats/score_points/events -> sets`).
- A batch stops at the first row that must wait (for a parent insert or for an offline claim); the remaining rows are retried with the batch.
- **Allowed isn't sent.** Between the gate's answer and the request there can be a slow answer, a tab that slept, or the rest of a batch. So each request that writes a row is preceded, last of all, by a look at the session and at what is stored (`createRowFollower`), the insert that follows an UPDATE finding no row included. All of it is read from storage, never from RxDB's memory: a tab that wakes up hasn't heard of the other ones yet.
  - The row goes while it has an entry, if the match is still one that is sent and the exit rule's answer still holds (`stillHolds`: not in doubt, and nothing changed in the tracked match that this tab hasn't heard of). Otherwise the gate is asked again at once, once, then the batch waits.
  - **Without an entry since its batch began, it is only a copy of the server's, and is never written over it** (below).
  - It waits when the match's replications were stopped, or when its entry just went and its row not yet.
  - Another version stored without an entry means that a person gave this one up, in this tab or another one: it is dropped, never noted as the server's, and a refusal that comes in later makes no entry for it. Except in the tab where the choice was made and scoring taken back at once: its stopped replication still notes the refusal of a new row it had sent, which shows in the badge, or makes the app ask a second time.
  - `sendLooseEvents` checks the session and reads each comment again just before it leaves.
- `sent$` names every row of a batch, those refused or given up too. They are left out (`notSent`): otherwise a new row sent again with **Retry** while its batch is still going out would count as being on the server, and would never be inserted.
- Rows that reached a final outcome (uploaded, rejected) are not sent or reported again when their batch is retried.
- A row that this device uploaded while a pull was reading it came back older than the upload, or newer (the website changed it since), and nothing tells which. The pull leaves it out, keeps its checkpoint before it, and asks for another read, which RxDB starts once the uploads are done.
- Conflicts on match data: if the device knew a previous server version, the device wins; otherwise the later `updated_at` wins; a row of which nothing is unsent always gives way to the server's (below). They only concern versions of a row this device may write: two scores never meet there. On the match row, only the score (`status`, `home_score`, `away_score`, always this device's: a point won, undone and won again comes back to the value the server had before the undo) and what this device changed since the version it knew replace the server's, and the players added late on both sides are kept (`matchRowConflictHandler`).
- **A row of which nothing is unsent is never written over the server's.** RxDB stores a downloaded row, then notes that the server has it. Closed in between, the app offers that row for sending, as a new one or as a change of the version known before. One place deals with it, before the first write of any row (`heldBack`): the server's row is read, and taken, whatever the times (`copiesOfServer`, on the match row too). It costs one read, no write, and only for such a row. The row goes on as before when the server doesn't have it, or still has the version known here: then it wasn't downloaded, it is a change made here whose entry went too early (the clock was moved while its write was on its way). A copy found equal isn't an upload: a pull under way keeps it.
- Errors: network/auth/server errors retry forever without counting; `parent_missing`/unknown errors count, and are rejected after 20 attempts (`too_many_attempts`). These permanent errors are rejected at once: `rls`, `invalid_data`, `schema_mismatch`, `duplicate` (unique violation), `reference_missing` (a foreign key to a table outside the match), `deleted_on_server` (the row is gone from the server) and `parent_rejected` (the parent row was rejected, so its children are rejected with it and re-queued with it on **Retry**). A rejected row never blocks later rows, except as a rejected unsent parent insert. `scorer_mismatch` rejects nothing: the row waits, and the device asks who scores.
- Rejected rows stay in `pending_changes` with a reason; the badge's **Retry** re-queues them (an entry whose row is gone from the device entirely is dropped with a warning). For each match with rejected rows, the badge also saves this device's score in a file (`SyncManager.refusedScore`, the format of Scores put aside): every row of the match, those of a set that is gone here included. It only reads, works without network, and is for the account of the match, signed in.
- **A rejected row is never changed by a download**, only by the person: an edit, **Retry**, **Discard**, or a choice between two scores. RxDB notes every row that a push doesn't return as a conflict as the server's version, a refused one too, and the next download of the row then replaces it here. So on a refusal the push handler writes again what was known of the server's version (`keepAssumedState`): RxDB's own note, prepared before the push, then fails and is skipped. RxDB keeps its hands off a row that differs from the version known, whenever the read started, and **Retry** sends it as a change of that version (on the match row, the date, the place and the late players of both are kept). For a row without a known version (a refused insert), and one noted wrongly by an earlier version of the app, the pull handler gives RxDB this device's version in place of the downloaded one (`refused`, from `pending_changes`). Neither asks the server for anything.
- A copy an older version of the app left is marked unsent by the upgrade, unlike a download that was cut (above). When its insert is refused, it only counts as the server's when the server has the row, removed alike, and none is later here. Otherwise it is rejected like any other.
- **Discarding rejected rows** (`SyncManager.discardRejected(matchId?)`, used by the account deletion card): `planRejectedDiscard` + `applyDiscardPlan` in `discard-changes.ts`: each rejected row becomes the server's version, or a local tombstone that is never pushed, the replication meta is set to the same state, and the entries are deleted. It stops the affected matches' replications, reads the server's version of every refused row (bounded by 15 s, `DISCARD_TIMEOUT_MS`, the request is aborted), and only then writes, locally; the replications restart whatever happened. Before writing, the local rows are read, then the entries' status straight from storage (not the document cache); only rows whose entry is still rejected are written, against the rows read, and an entry is deleted only if unchanged since it was read. Because the pending hook marks an entry before its row is written, an edit made meanwhile is either seen as pending (left alone) or makes the write conflict (left as it is). This relies on that mark-then-write order; rows and entries are separate collections, so it is not one atomic step. Pending entries are never touched. Leader tab only (it waits up to 5 s to lead). Failures change nothing: `DiscardBlockedError` (`other-tab`: another tab leads, the card says to close the other tabs; `timeout`) or the server's error.
- A `pending` entry is cleared when its version is uploaded and is still the one stored and marked, or by the settle check that runs when the table's replication for the match is idle and in sync (`clearSettled`): **only when the row stored here is the version RxDB noted as the server's.** A row that differs is unsent, and stays so in the badge, however old its entry. Two times of this device only tell whether two versions are the same, never which is the later: its clock may be set back between two changes, and two changes can share a millisecond.
- **Offered again at the start** (`offerAgain`): before a match's replications start, in the tab that replicates, the uploads go back to the first row that still has a `pending` entry, when RxDB's own mark is later. That mark is a time of this device: with its clock set back and the app closed, the rows recorded since would never be offered. These rows go through the gate, the exit rule and the last look like any other, and one the server already has is settled by the same rules. Refused rows (`rejected`) don't count, and one that RxDB offers again along with the others is stopped by the last look: it waits for the person's press, or for another change.
- An entry marked for another version than the one stored waits 30 s more (`SETTLE_GRACE_MS`): the hook marks the row before writing it, so its write may be on its way. After that it never landed (the app was closed in between), or the server's version took the row's place. The check runs again when the 30 s are up, so the badge doesn't wait for other activity on the table. Nobody is asked because of such an entry, unless another device takes scoring and changes that same row meanwhile.
- Nothing is cleared on the word of a replication that was stopped, or is being stopped: RxDB then ends a push that failed as if it had passed, and the row was never sent.
- An UPDATE that matches no row while the server row is unchanged is a refusal: `rls` with a session, a temporary `auth` error without one (match tables are publicly readable, so a lost session reads the row back unchanged).
- Once a claim is lost, the live page is read-only: scoring, set setup, substitutions/events and undo are blocked, because the match is no longer replicated.

### Scoring device claim

**The rule.** The app never removes, changes or hides a row that another device recorded, and never drops a row of its own that the server doesn't have, unless a person chose to. The rule wins over everything else. No duration and no device's clock decides which score is kept.

*Unsent* means: listed in `pending_changes` for the match, whatever the status, except comments and events outside the sets, which are kept from both sides (`sendLooseEvents`, sent without `x-device-id`). An entry whose row is just the same on the server isn't unsent: it was sent, and the answer was lost.

**First, the exit rule.** Before any row kept on this device leaves for the server without a press, the server is asked what it has of the match ([exit-check.ts](../../lib/rxdb/sync/exit-check.ts)). If it has another device's work that this one never took in, nothing leaves and the match becomes `two-scores`. It doesn't look at who is named, at the claim, or at how the match got there: it is there for the case nobody thought of.

- *Another device's work*: a live row, in a live set, whose id this device never had, live or removed; or a row live here and removed on the server (or the other way round) when that isn't the last state this device knew of it (its replication state tells). Comments and events outside the sets don't count. The server doesn't say which device wrote a row, so any row this device never had counts.
- *A row with something unsent is never one of the second kind*: this device may have removed it itself, lost the answer, and recorded it again under the same id.
- *When*: once before the first row leaves, each time the match's replications start, and when the app comes back. In between, the server refuses the other devices; and when rows this device doesn't know come in while something is unsent, the rule is asked again before they enter (`pullGate`).
- *After the server could not be reached*, one small request tells whether the answer still holds: only if `get_match_scorer` names this device **and** gives exactly the `scorer_claimed_at` it gave when the answer was made, read before the rows were. Every claim changes that moment, this device's own too. So when another device took scoring and it came back, when this device claimed it again, when a claim crossed the check, or without a moment in the answer, all of it is checked again. It is the server that tells, never what this device remembers of its claim.
- *After any change of the tracked matches*, the same small request: another tab may have taken scoring back, and one with an older version of the app notes nothing but the time. This device's own changes cost that request too, but they come with opening a match, a claim or a cut, never with a point.
- *With nothing unsent* there is nothing to protect, so nothing is asked: a row offered then is a copy of the server's. That says nothing of the next rows: the first change made here is asked about in full.
- *Where*: `mayLeave` in [manager.ts](../../lib/rxdb/sync/manager.ts), behind the one gate every row goes through (`createPushGate`).
- *Light*: only `id`, `set_id` and `_deleted` are read. Without an answer nothing leaves, and it is asked again later. This device being named and the ids are small reads: one that fails is asked again at once, twice (`insist`), or a row waiting for several answers would hardly ever leave on a bad network.

**A device that only watched** (an older version of the app, which marked nothing; the upgrade then marks every row). Nobody is asked when the server has every one of those rows, with the same removed mark and none later here than there: this device recorded nothing that the server lacks, and takes its score (`isOlderCopy`). One row missing there, later here, or removed on one side only: `two-scores`. Only for a `null` claim. The times are compared, as for two versions of a row whose known server version isn't noted, but never to drop a row: the one that is later here makes a person choose.

**Second, the invariant.** The server names this device (`matches.scorer_*`) only:

- when nobody scored before, never by force, and the device noted it asked before asking;
- by force, asked by a person, with nothing unsent here, and the device noted it asked before asking: the match here becomes the server's before anything can be written;
- by force, asked by a person who chose to keep this device's score.

The note is `asking: { over }` on the tracked match, written **before** the claim is sent (`requestClaim`): `over` is the device scoring is taken from, null for nobody. The answer may never come, and the server then names this device without it knowing. Only an answer that was acted on clears it, never an error. A name already noted stays when the claim is asked again.

`claim` in `tracked-matches` says what this device may do:

| `claim` | Meaning | Local writes | Uploads and pulls |
|---|---|---|---|
| `null` | only opened | refused | yes (rows left by an older version of the app) |
| `held` | the server named this device, and nobody else scored since what is stored here | yes | yes, once the exit rule passed; rows it doesn't know only come in after it asked who scores |
| `pending-force` | scored without reaching the server (the name comes from older versions, which forced the claim) | yes | wait until the server says who scores |
| `settling` | the match here is becoming the server's | refused | stopped |
| `lost` | another device scores, and nothing is unsent here | refused | stopped |
| `two-scores` | something is unsent here and another device scores, or scored, the match: a person has to choose. `lostTo`: the other scorer (null: not known) | yes | stopped, in every tab |

| From | What the server says | Then |
|---|---|---|
| `null`, `pending-force` | this device is named, with no name noted | `held`: its rows upload one by one once the exit rule passed |
| `null`, `pending-force` | this device is named, and a name is noted (`asking.over`) | something unsent here: `two-scores`, always, with that name; nothing: the match here becomes the server's, `held` |
| `null`, `pending-force` | nobody is named | claimed without force, then as above |
| `null`, `held` | it has another device's work (the exit rule) | `two-scores`, unless nothing is unsent any more |
| `null`, rows left by an older version | it has every one of them, none later here | the match here becomes the server's; `null`, or `held` if this device is named or takes scoring |
| any | another device is named | something unsent here: `two-scores`; nothing: `lost`, and the match here becomes the server's |
| `null`, nothing unsent | nobody, or this device, is named | claimed without force, the match here becomes the server's, `held` |
| any, the person takes scoring | something unsent here | `two-scores`: nothing is taken, the choice opens |
| any, the person takes scoring | nothing unsent here | claimed by force, `settling`, the match here becomes the server's, `held` |
| `settling`, interrupted | | nothing unsent: finished at the next contact with the server, or by any press, without claiming by force; something unsent: `two-scores`, without waiting for the server |
| `lost` | this device is named | the interrupted takeover is finished |
| `two-scores` | this device is named, and the server has its score and nothing else | `held`: the answer was lost, the rest uploads one by one |
| `two-scores` | nothing here differs any more | `lost`, `held` or `null`, as the server says |

Every state is brought up to date by `settle` in [manager.ts](../../lib/rxdb/sync/manager.ts), which never forces a claim: when a match opens, when its replications want to send or receive, at the start of the app and at each resume. A device alone is never asked a question, but for the case in Known limits.

**One rule on writing.** `mayWriteMatch` is checked by the hooks every local write goes through, before and after the row's entry is marked. Screens write through `SyncManager.record(matchId, displayed, write)`, which also refuses an action computed from a screen that is behind the match stored on the device (another tab scored, the match was settled): the score, server and rotation of an action come from the screen. A refusal is a `WriteRefusedError` (`scoring-moved` or `screen-behind`), nothing is written, and the page says why. Read the match for that with `storedRows`, not `find()`: the query cache lags behind another tab.

**One account.** While anything of a match recorded with one account is unsent or to choose on the device, comments outside the sets included, another account signed in here can't add to it, send it, retry it, choose, or discard it. It is checked where rows are written and where they leave (`isOwnedBy`, in `mayWriteMatch`, the push gate, `sendLooseEvents`, `retryRejected`, `discardRejected`, `keepScore`, `putGoneAside`), and the match isn't claimed for that account. A row only goes with the session of the account the sync works for (`hasSession`): another tab may have signed in with someone else's. The live page is read-only then, and says that signing in with the first account settles it. With nothing unsent, the match passes to the account that opens it.

**What an older version left.** `superseded` entries (a score put aside when another device took over) are unsent rows: they become `pending` when their account starts the app, and their match waits in `two-scores`. The value stays in the schema. Rows from before `pending_changes` existed are all marked unsent, removed ones included, by the upgrade when it runs, or when a match is opened before it could (it needs the network): the exit rule then tells them from another device's.

**How each path uses it:**

- **Opening** (`claimMatch`): asks without forcing. The page waits 5 s in all, then opens a match it may write as it is, or asks the offline question.
- **Without network** (`claimMatchOffline`, or an upload that can't reach the server): `pending-force`.
- **Taking over or back** (`takeScoring`, the person's choice): with something unsent it only opens the choice. If the server's match can't be read after the claim, nothing can be scored: the page says so for as long as the match is `settling`, always with **Retry** ([unfinished-notice.tsx](../../components/sync/unfinished-notice.tsx)); the next resume finishes it too.
- **Refused by the server** (`isClaimForbidden`: the match was deleted, or this person may no longer score it): the rows go on, and each one ends refused with its reason. They stay on the device.
- **Takeover seen by the other device**: a refused push (`scorer_mismatch`), a row it doesn't know, or the check on resume.

### Two scores, one person chooses

Two calls of `SyncManager`, in any tab:

- `readBothScores(matchId)`: both scores in numbers, how the match stands with each (`status`, which the dialog shows when one of them was closed before its end: it comes with the score that is kept), who holds the other one, `incomplete` when the first download of the match never finished here, `fuller` (an advice: a match won beats one that isn't, then the most rallies; equal: the server's) and `seen`, which names every row of both exactly as shown (of the server's match row, which a claim changes, only the status and the sets won). `null`: nothing is left to choose. Throws when the server can't be read.
- `keepScore(matchId, side, seen)`: keeps one side. `changed`, with the new numbers: a score isn't what was shown any more, and nothing was kept. Throws when the server can't be read or refuses, or when the storage of the device is full: nothing changed then, on either side, unless `isSettling` (below).

A failure leaves `two-scores`, and scoring usable at once, offline too: `settling` is only noted once the score is put aside, and the state comes back when something is still unsent. A full storage is named as such.

**One failure comes too late for that:** the server's score was chosen, this device's is put aside and its entries are gone, and the other one can't be stored (no room, no connection). The match stays in `settling`. `readBothScores`, `keepScore` and `takeScoring` all finish it first, so any press goes on with the choice that was made, and none takes scoring from the device that has it. The dialog says what happened (this score is put aside, the other one isn't here yet, make room, try again) and only offers **Retry**.

**Keeping the server's score:** this device's score is put aside; no tab can write any more (`settling`); it is read again, and must be the one put aside; then its entries go and the match here becomes the server's. The claim on the server isn't touched.

**Keeping this device's score:** the function below must exist (asked with an empty record, before anything is taken); the server's score is put aside on this device; scoring is claimed by force, unless this device is named already; the server is read again, and must hold the same rows; one call puts this device's score in the place of the other one; the server is read once more. A live row that this device didn't send was on its way from the other device: it is put aside too, and the call is made again, three times at most for one press. What was recorded here meanwhile uploads one by one.

The session is checked before the claim and before each call, like for the rows: another tab may have signed in with another account.

Stopped at any point, the match is found in `two-scores` or `settling` at the next start, and the table above applies. **No call of the function is ever made without a press.** When two devices choose at the same time, the claim and the function order them: one choice is applied, the other device gets `changed` and sees the new numbers.

**A match that is gone from the server** (`P0002`): its score can't go anywhere. The dialog says so, and offers to put it aside (`putGoneAside`): stored first, then its entries go and the match isn't tracked any more.

The live page ([score-choice-dialog.tsx](../../components/sync/score-choice-dialog.tsx)) opens the choice by itself once, also on a finished match, as soon as both scores are read (there may be nothing to choose after all), then from a banner above the scoring controls. **Decide later** changes nothing: scoring goes on, and what is scored counts the next time. Anywhere else a toast says it, and the badge links to the match.

**Reading the server's score** (`readServerRecord`). The tables are read apart, so the server is asked first when the match last changed (`get_match_scorer`, `last_activity_at`); a row read with a later `_modified` means that a write crossed the reading, and all of it is read again, four times at most. `_modified` is the time its transaction **started**: a write that started before the question and is committed after the tables were read isn't seen. That is why nothing rests on one reading: the match is read again after the claim, the function refuses when the match isn't the one that was read, and a replacement only counts as done once the server was read again.

**The function** `replace_match_record(p_match_id, p_seen, p_record)` (`replace-record.ts`): the whole score passes in one transaction, or nothing does. A screen or another device never sees anything but one of the two.

- **It must be in the database before this version of the app is released.** Without it (`PGRST202`) everything else works, but this device's score can't be kept over another one: the dialog says so, and both stay where they are. It never falls back to several requests.
- `p_seen`: the SHA-256 of one line per row read, `<table>/<id>/<_modified in microseconds>`, sorted, removed rows included, events outside the sets left out (`seenOf`).
- `p_record`: the match's status, set totals, players and `updated_at`; then the live rows of the live sets (`recordRows`), with the same fields in every row of a table. Never `_modified`, never an event outside the sets. The date and place stay the server's, and the players added late on both sides are kept.
- It marks the rows only the other score has as `_deleted` and leaves their `updated_at`: this is how the replaced device recognizes them (`wasReplaced`). Sent again after a lost answer, it finds the score in place and changes nothing.

| Answer | What the person sees |
|---|---|
| done, or already in place | the score is kept, once the server was read again |
| `match_changed`, `scorer_mismatch` | the two cards again, with the new numbers |
| no network, 5xx, `40P01`, lost session | choosing needs a connection |
| `57014`, or no answer within the time a large request gets | `too_slow` |
| `PGRST202` | `server_outdated` |
| `record_not_stored`: the server would keep something else than what was sent | `not_stored` |
| `match_not_found`, `match_not_allowed` | `deleted_on_server`, not allowed |
| `invalid_record` (a score without a set), any other `22xxx` or `23xxx` | `invalid_data`, `duplicate`, or `reference_missing` (a player who no longer exists) |

`SyncManager.settled$` tells the live page to show the match again.

**Telling a device that its score was replaced.** With something unsent it is asked, like any other. With nothing unsent it is `lost`, and `replaced` on the tracked match says that another device's score was kept, until this device holds scoring again. It is noted before the points leave this device (`replacesPoints`; a point undone by the scoring device got a new time instead), or found by `wasReplaced`, which asks the server for the points deleted as they were: at each resume, and while the live page is open (every 5 s for a minute, then every 30 s).

### Scores put aside

The score that isn't kept, whichever it is, is stored on this device **before** anything is removed ([set-aside.ts](../../lib/rxdb/sync/set-aside.ts), `syncManager.setAside`). A row counted as sent that the server turns out not to have is put aside in the same way before the match here becomes the server's.

- They are local documents of the database, not a collection (13 is the limit): `set-aside` is the list, `set-aside-<id>` one score with its rows. The id comes from the match and the content, so the same score is stored once.
- The app never removes one: not when closing, signing out, for another account, after 14 days, nor when it updates. Deleting the local database deletes them, so the guards below count them.
- The account that chose finds them in the details of the sync badge (header, and Profile page in the app), each with **Save the file**. There is no button to bring one back: it is done by hand, from the file.

**The file** (`volleystats-score-<date>-<id>.json`):

| Field | Content |
|---|---|
| `id`, `match_id`, `user_id`, `at` | what names it, the match, the account that chose, when it was put aside (a score with rejected rows: the account that saved it, and when) |
| `side` | whose score it was: `here` (this device's) or `server` |
| `summary` | `sets` (`number`, `home`, `away`), `points`, `statistics`, `events`, `lastActionAt`; counts the live sets only, while `record` also has the rows of a set that is gone |
| `record` | the rows of `matches`, `sets`, `player_stats`, `score_points` and `events`, one list per table, removed ones included (`_deleted: true`), with the columns of the local schema |

### Known limits

- A device named as scorer that recorded nothing still leads to the question on the one that scored offline: nothing tells whether it has something unsent.
- **A device alone that is asked**: its stored data was erased, its first download was then cut, and it scored without network. The server has rows it never had, and nothing tells they were its own.
- Another device removed a row that this device edited or recorded again without sending it: the exit rule alone doesn't see it (it can't be told from this device's own lost undo). The note of the claim and the check of who scores do, in the known stories.
- Keeping the server's score can fail after the score was put aside and its entries removed: the match stays in `settling`, and can't be scored, until it is finished (see above). After a full storage, make room, then press **Retry** or come back to the app; without network, it waits for the network.
- The person can keep the poorer score. The other one is put aside, and its rows stay on the server, marked removed.
- Taking over from a device that is scoring online often leaves it with one unsent rally: it is asked too.
- Deleting the app or the site's data deletes what is only there: unsent rows and scores put aside.
- A late row of the other device that comes in after the last reading stays beside the score that was kept.
- **A request of this device that reaches the server late**, already on its way when a person chose: the person is asked a second time, or a point stays doubled. Nothing can call it back.
- The app frozen between two writes of one action, while the other score is kept in another tab: the rest of the action is written over that score.
- A late player added with an older version of the app and never sent, or refused, is dropped: if the match changed later on the server, or when **Retry** is pressed after a refusal. When refused, that version had noted the row as the server's, so nothing tells any more that this device added the player.
- A match that was only watched with an older version of the app is asked about when the other device has undone a point or removed a set since. When nobody is named as scorer and this account may not write the match, nobody is asked: the badge shows refused changes instead, though this device recorded nothing. The badge can also show them when another device is named, if the match row is later here.
- A row can stay out of date on a phone that only watches: RxDB saves how far it has sent before its note of a downloaded row. Closed in between, the app never offers the row again, and later downloads skip it. As long as nothing is recorded there, nothing is sent or lost, and taking scoring puts it right. But when the person scores there without taking over, then keeps this device's score, the row goes with it as it is here: a correction made to it on the other device (the player of a point) is written over on the server.
- A date given on the website can be written over by an older one: the match row was downloaded and the app closed before it was noted, then this device changed that row itself before reading again. The downloaded date then counts as its own change. The same when this device's change comes first, and the app is closed while the conflict with the website's is being settled.
- A date given on the website while the answer to this device's own upload of the match row is on its way isn't shown here until the row changes again, if a pull brings it before that answer. The server has the right one.
- **After this device's clock was set back, points can wait for one more opening of the app.** `offerAgain` runs only when a match's replications start. When rows from before the change still wait then, the app is opened offline and more points are recorded, a resync (the network is back, the app comes to the front) makes RxDB drop the changes it had queued and read on from its own mark, which is later than those points. The same, more rarely, after a conflict settled during an upload, or when the clock is set back while the app is open. The badge says all the while that they are unsent, and everything goes at the next opening.
- The later time still wins between two versions of a row when this device knew none of the server's: with a clock set back here, or ahead on the other device, a change made here is lost if the answer to the row's first upload was lost, or the app was closed before its download was noted. The same rule settles the rows an older version of the app left.
- The upload of a first device that stopped half way leaves an incomplete score on the server: it is shown as it is, and can be chosen.
- In a second tab of the same device, the score that was given up stays on the screen until the page is reloaded, and nothing can be recorded there.
- An older version of the app open in another window tells this one that it took scoring back only once the server has answered it: a point scored here in that moment may go beside the other device's.
- A score with more than 5,000 rows in one table is refused (`invalid_data`), and so is one with a row the server's rules refuse: the other one can still be kept.
- **Two phones with one device id** (a backup restored on a second phone): the server takes them for one device, and the match can mix their rows. The exit rule sees what the other one wrote each time it is asked in full, not in between.
- **A forced claim of this device that reaches the server late**, after another device took scoring back (the request was held up, or the page that sent it is gone): this device is named again although nobody asks for it any more. When no request of its own failed meanwhile, the rows it sends before its next check go beside that device's. The next check (the app comes back to the foreground, or a cut) makes a person choose.
- A score of an account that was deleted from another device stays locked on this one: only that account could send it, choose, or put it aside.
- Rows left by an older version in a set that the server doesn't have and that is gone here (an interrupted takeover): the server refuses them, and they end as `too_many_attempts`. They stay on the device and the match can be used, but the badge only offers **Retry**, which ends the same way, and the file of this device's score, which holds them; they can only be discarded when deleting the account. The same goes for such a comment after keeping this device's score.
- An action stopped half way by closing the app, on a match taken over without network, counts as something unsent: the person is asked.
- A settlement interrupted at the wrong moment may put a part of the same score aside a second time.
- A set without points (old matches) counts by its score, which nothing verifies.
- A device whose score was all uploaded, then replaced while its app stays open and untouched, learns it on its next action, when the app comes back to the foreground or when the connection returns.

### Not paused offline

Replications are never paused: RxDB's retry waits for the `online` event. Reconnecting or coming back to the foreground calls `reSync()` and re-checks scorer claims; a match scored without network is settled then (see the table above), and so is a lost match whose server holder is this device (scoring was taken back, then the server couldn't be read).

### Data-loss guards

- Settings "clear local data" buttons are disabled while their tables have unsent rows or a score is to choose; the one that deletes the whole database also while a score is put aside. Deleting the account only waits for that account's own changes and choices, and leaves the local database in place when it holds a score put aside (the dialog says to save the files first) or another account's changes.
- A schema-error database reset (`?remove-database=true` or dev auto-reset) is refused while the unsent hint (`volleystats:unsent-changes` in localStorage: unsent changes of any account, scores to choose and scores put aside) is non-zero. Both reset links ("Clear local database", "Delete local data anyway") do a full page load, and the `remove-database` parameter is removed from the address once the reset ran, so a reload cannot reset again without confirmation. `SyncStatusProvider` (in `app/layout.tsx`, inside `LocalDatabaseProvider`) computes the sync status once for the badges and flags (`useSyncStatus()`) and keeps the hint up to date.
- **A future `DB_GENERATION` bump must not delete a database that still has unsent rows or scores put aside**: keep the old database until its `pending_changes` is empty (open it with the old schema, let its replications finish), and move the `set-aside` documents to the new one before deleting it.
- Sign-out with unsent changes, or a score to choose, asks first; local data is kept, and uploads (or asks again) when the same user signs back in.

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
- The sync badge (header and live page) shows "All saved", "Saving N changes...", "N changes saved on this device", "N changes couldn't be saved" (with **Retry**), "a score to choose" (with a link to the match), or "changes from another account". It never says that all is saved while something is on this device only: with nothing left to send and a score put aside, it says that instead. Its details list the scores put aside.
- Matches with unsent changes are flagged in the match list.
- Opening a match another device scores asks before taking over; one goes on from the server's score. The previous device becomes read-only, or is asked to choose when it has something unsent.
- When two devices recorded the same match, a person chooses the score to keep; the other one is put aside on the device where the choice is made.
- Leaving a match in progress through the app (header links, logo, sign out) asks first, with the match's unsent count (`LeaveGuardProvider`, `useLeaveGuard`, `GuardedLink`). Browser Back is not intercepted. Finished matches leave freely.
