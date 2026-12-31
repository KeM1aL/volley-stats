# Migration Path & Testing

## Migration Path to Separate API

When ready to migrate from Supabase REST API to a custom backend API:

### Step 1: Create REST API DataStore
```typescript
// lib/api/rest.ts (new file, alongside lib/api/supabase.ts)
class RestApiDataStore<T> implements DataStore<T> {
  constructor(private baseUrl: string, private endpoint: string) {}

  async getAll(filters?: Filter[], sort?: Sort<T>[], joins?: string[]): Promise<T[]> {
    const queryParams = buildQueryString(filters, sort, joins)
    const response = await fetch(`${this.baseUrl}/${this.endpoint}?${queryParams}`)
    return response.json()
  }

  // Implement other methods...
}
```

### Step 2: Update API Factories
Each `createXApi` factory builds its own `SupabaseDataStore`. Let it receive a `DataStore` instead, and choose the implementation in `createApi`:

```typescript
// lib/api/teams/index.ts
export const createTeamApi = (dataStore: DataStore<Team>) => ({
  getTeams: (filters?: Filter[], sort?: Sort<Team>[], joins?: string[]) => dataStore.getAll(filters, sort, joins),
  createTeam: (team: Partial<Team>) => dataStore.create(team),
  // ...
})

// lib/api/index.ts
export const createApi = (config: ApiConfig) => {
  const store = <T>(table: TableName) =>
    config.type === 'rest'
      ? new RestApiDataStore<T>(config.baseUrl, table)
      : new SupabaseDataStore(table, config.supabaseClient)

  return {
    teams: createTeamApi(store('teams')),
    matches: createMatchApi(store('matches')),
    // ...one entry per domain
  }
}
```

### Step 3: Environment Configuration
```typescript
// .env
API_TYPE=rest  # or 'supabase'
API_BASE_URL=https://api.volley-stats.com/v1
```

### Step 4: No Changes Required In
- ✅ Components (use hooks, agnostic to implementation)
- ✅ Hooks (call API methods, don't care about implementation)
- ✅ RxDB schemas (same structure)

The live match sync ([lib/rxdb/sync/](lib/rxdb/sync/)) talks to Supabase directly through `replicateSupabase`, not through the API layer, so it needs its own pull/push handlers for a new backend.

**Estimated Migration Effort**: 2-3 days for basic REST API implementation, assuming API endpoints mirror Supabase structure.

---

## Testing Strategy

E2E tests run on Playwright ([tests/e2e/](tests/e2e/), config in `playwright.config.ts`, `pnpm test:e2e`). Pure modules have unit tests in `tests/unit/` (Vitest, node environment, `pnpm test`); there are no component tests and Jest is not installed, so the unit and integration sections below remain recommendations for React components.

### Unit Tests (recommended: Jest + React Testing Library)
```typescript
// Example: hooks/use-team-api.test.ts
import { renderHook } from '@testing-library/react'
import { useTeamApi } from './use-team-api'

describe('useTeamApi', () => {
  it('should fetch teams', async () => {
    // Mock API
    const { result } = renderHook(() => useTeamApi())
    const teams = await result.current.getTeams()
    expect(teams).toHaveLength(5)
  })
})

// Example: tests/unit/report/mvp.test.ts
import { mvp } from '@/lib/report/metrics/mvp'

describe('mvp', () => {
  it('should calculate MVP based on weighted stats', () => {
    const stats = [/* mock player stats */]
    const result = mvp(stats)
    expect(result?.playerId).toBe('player-123')
  })
})
```

### Integration Tests (recommended: RxDB + Sync)
```typescript
// Example: lib/rxdb/sync/manager.test.ts
import { SyncManager } from './manager'
import { createTestDatabase } from '../test-utils'

describe('SyncManager', () => {
  it('should pull one match into RxDB with syncMatch', async () => {
    const db = await createTestDatabase()      // memory storage
    const syncManager = new SyncManager(db, mockSupabaseClient)
    await syncManager.setUser(testUser)

    const synced = await syncManager.syncMatch('match-123')

    expect(synced).toBe(true)
    expect(await db.matches.findOne('match-123').exec()).not.toBeNull()
  })
})
```

### E2E Tests (Playwright)

Playwright projects ([playwright.config.ts](playwright.config.ts)): `setup` (sign-in), `seed` (API seeding), `core`, `live`, `finished-match`, `stats` (dependencies run automatically; `pnpm test:e2e:quick` runs `core` + `live`), and `tools` with `E2E_TOOLS=1`. Specs in [tests/e2e/](tests/e2e/): public access (`00`), teams, matches, championships (+ `03b` dialog with keyboard, `03c` date range and cursor), live match offline/reconnect (`04-live-offline.spec.ts`), settings (+ `05b` service worker must not cache Supabase), match stats (incl. logged-out access and PDF export), and team detail (`07-team-detail`).

Route, auth and locale specs: `09-routes` (old URLs redirect, `?id=` pages), `10-auth-guard`, `11-auth-confirm` (`/auth/confirm` with `token_hash`), `12-locale`, `13-account-deletion`.

Opt-in or machine-local specs (skipped otherwise):
- `04b-rxdb-capture` runs only with `CAPTURE_LEGACY_DB=1` and must run on the *previous* RxDB major to capture a legacy IndexedDB into `playwright/.auth/rxdb-legacy-state.json` (git-ignored: it is a full storage-state dump).
- `04c-rxdb-legacy` replays that capture; without the file it skips, so it only runs on a machine that captured one before an RxDB major upgrade.
- `06z-screenshots` runs only with `SCREENSHOT_LABEL=<label>` and writes light/dark screenshots to `playwright/screens/<label>/` for before/after visual comparisons.

Cleanup: `tests/global-teardown.ts` runs after every suite (pass or fail) and deletes what the specs created in the shared Supabase project: teams named `E2E Team …` with their players, matches and match data, and championships named `E2E Championship …` ([tests/helpers/e2e-cleanup.ts](tests/helpers/e2e-cleanup.ts)). It runs as the test account; championships, which row-level security does not let their creator delete, are deleted with `SUPABASE_SERVICE_ROLE_KEY`. Set `E2E_KEEP_DATA=1` to keep the data, and run `pnpm test:e2e:cleanup [--dry-run]` to clean up by hand.

Expected failure: `07` "delete E2E team (cleanup)" is marked `test.fail` because the app cannot delete a team that has played matches (`matches_home_team_id_fkey`).

Helpers in `tests/helpers/`:
- `match-setup.ts` — `createAndStartMatch()` creates a match and opens its live page
- `court.ts` — `setupCourtPositions()` fills the set lineup, `startPrefilledSet()` starts a later set with the lineup already in place
- `network.ts` — `goOffline()`, `goOnline()`, `blockSupabase()`

Use `04-live-offline.spec.ts` as the template for offline scenarios.

`playwright.config.ts` runs two workers by default (`E2E_WORKERS=1` for one) against `BASE_URL` (default `http://localhost:3000`) with no `webServer`, so start the app first. Run it against a production build (`pnpm build && pnpm start -p 3100`, then `CI=1 BASE_URL=http://localhost:3100 pnpm test:e2e`): the service worker is disabled in development, and set `BASE_URL` explicitly because `.env.test.local` may point to a deployed site. Test credentials load from `.env.test` (then `.env.test.local`, `.env.local`, `.env`).

#### Export suite (mobile target)

The same specs run against the static export. Tests tagged `@web` (service worker, proxy and other web-only behaviour) are skipped when `E2E_TARGET=mobile`. The export has no API of its own, so `E2E_API_URL` points at the web server it calls for `/api/v1`:

```bash
pnpm build && API_CORS_ORIGINS=http://localhost:3200 pnpm start -p 3100      # web server (background)
pnpm build:mobile && pnpm check:export && pnpm serve:mobile                   # export on 3200 (background)
CI=1 BASE_URL=http://localhost:3200 E2E_TARGET=mobile E2E_API_URL=http://localhost:3100 npx playwright test --project=core --project=live --project=stats
```

`pnpm build:mobile` needs `NEXT_PUBLIC_API_ORIGIN` and `NEXT_PUBLIC_WEB_ORIGIN` (for this run, both `http://localhost:3100`).
