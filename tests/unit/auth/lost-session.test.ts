import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient } from "@supabase/supabase-js";
import { sessionStatus } from "@/lib/auth/session-status";
import { signOutOfDevice } from "@/lib/auth/sign-out";
import { boundedFetch } from "@/lib/platform/supabase-fetch";
import { memoryStorage } from "../helpers/storage";

const STORAGE_KEY = "sb-test-auth-token";
const NOW = new Date("2026-06-01T10:00:00Z");

const unixSeconds = (date: Date) => Math.floor(date.getTime() / 1000);

function sessionExpiringIn(seconds: number) {
  return {
    access_token: "access",
    refresh_token: "refresh",
    token_type: "bearer",
    expires_in: 3600,
    expires_at: unixSeconds(NOW) + seconds,
    user: { id: "user-1", aud: "authenticated", app_metadata: {}, user_metadata: {}, created_at: NOW.toISOString() },
  };
}

const noNetwork = async (): Promise<Response> => {
  throw new TypeError("Failed to fetch");
};
const neverAnswers = (signal?: AbortSignal | null) =>
  new Promise<Response>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
const refusesTheToken = async () =>
  Response.json({ code: "refresh_token_not_found", message: "Invalid Refresh Token" }, { status: 400 });
const asksToTryLater = (status: number) => async () =>
  Response.json({ error_code: "over_request_rate_limit", msg: "Request rate limit reached" }, { status });
const renewsTheToken = async () => Response.json(sessionExpiringIn(3 * 3600));

type ServerAnswer = (signal?: AbortSignal | null) => Promise<Response>;

/** The real auth client over an in-memory storage, as the app is when it is opened again. */
function openApp(serverAnswer: ServerAnswer, stored: object | null) {
  const storage = memoryStorage();
  if (stored) storage.setItem(STORAGE_KEY, JSON.stringify(stored));
  const server = { answer: serverAnswer };
  vi.stubGlobal("fetch", (_url: string, init?: RequestInit) => server.answer(init?.signal));
  const { auth } = createClient("https://project.supabase.co", "anon-key", {
    auth: { storageKey: STORAGE_KEY, storage },
    global: { fetch: boundedFetch },
  });
  opened.push(auth);
  const events: string[] = [];
  auth.onAuthStateChange((event) => void events.push(event));
  return { auth, events, server, storesASession: () => storage.getItem(STORAGE_KEY) !== null };
}

const opened: { stopAutoRefresh(): Promise<void> }[] = [];

/** Lets fake time pass until the promise settles (auth-js retries a failed refresh for up to 30 s). */
async function settled<T>(promise: Promise<T>): Promise<T> {
  await vi.advanceTimersByTimeAsync(40_000);
  return promise;
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(async () => {
  await Promise.all(opened.splice(0).map((auth) => auth.stopAutoRefresh()));
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("sessionStatus", () => {
  it("tells an expired session that can't be renewed without network from a sign-out", async () => {
    const app = openApp(noNetwork, sessionExpiringIn(-60));
    const { data, error } = await settled(app.auth.getSession());
    expect(sessionStatus({ session: data.session, error })).toBe("unreachable");
    expect(app.storesASession()).toBe(true);
    expect(app.events).not.toContain("SIGNED_OUT");
  });

  it.each([429, 408])("keeps an expired session when the server answers %i, and renews it later", async (status) => {
    const app = openApp(asksToTryLater(status), sessionExpiringIn(-60));
    const { data, error } = await settled(app.auth.getSession());
    expect(sessionStatus({ session: data.session, error })).toBe("unreachable");
    expect(app.storesASession()).toBe(true);

    app.server.answer = renewsTheToken;
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect((await app.auth.getSession()).data.session?.expires_at).toBeGreaterThan(unixSeconds(NOW));
    expect(app.events).toContain("TOKEN_REFRESHED");
    expect(app.events).not.toContain("SIGNED_OUT");
  });

  it("is signed out once the server refuses to renew the session", async () => {
    const app = openApp(refusesTheToken, sessionExpiringIn(-60));
    const { data, error } = await settled(app.auth.getSession());
    expect(sessionStatus({ session: data.session, error })).toBe("signed-out");
    expect(app.events).toContain("SIGNED_OUT");
    expect(app.storesASession()).toBe(false);
  });

  it("is signed out when the device has no session", async () => {
    const { auth } = openApp(noNetwork, null);
    const { data, error } = await settled(auth.getSession());
    expect(sessionStatus({ session: data.session, error })).toBe("signed-out");
  });

  it("is active while the token is valid, even without network", async () => {
    const { auth } = openApp(noNetwork, sessionExpiringIn(3600));
    const { data, error } = await settled(auth.getSession());
    expect(sessionStatus({ session: data.session, error })).toBe("active");
  });
});

it("shows the server's own error when a password sign-in gets a 429", async () => {
  const { auth } = openApp(asksToTryLater(429), null);
  const { error } = await auth.signInWithPassword({ email: "scorer@example.test", password: "secret" });
  expect(error).toMatchObject({ status: 429, code: "over_request_rate_limit", message: "Request rate limit reached" });
});

describe("signOutOfDevice", () => {
  it.each([
    ["without network", noNetwork],
    ["while the server answers 429", asksToTryLater(429)],
    ["while the server never answers", neverAnswers],
  ])("removes an expired session %s, for good", async (_name, serverAnswer) => {
    const app = openApp(serverAnswer, sessionExpiringIn(-60));
    const signOut = signOutOfDevice(app.auth);
    await vi.advanceTimersByTimeAsync(5000);
    await signOut;
    expect(app.storesASession()).toBe(false);

    // The network is back and the auto-refresh runs: nothing signs the person in again.
    app.server.answer = renewsTheToken;
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(app.storesASession()).toBe(false);
    expect((await app.auth.getSession()).data.session).toBeNull();
  });

  it.each<[string, ServerAnswer]>([
    ["on the server too when it answers", async () => new Response(null, { status: 204 })],
    ["of this device without network", noNetwork],
  ])("signs out %s, announced once, while the token is valid", async (_name, serverAnswer) => {
    const app = openApp(serverAnswer, sessionExpiringIn(3600));
    await settled(signOutOfDevice(app.auth));
    expect(app.events.filter((event) => event === "SIGNED_OUT")).toHaveLength(1);
    expect(app.storesASession()).toBe(false);
  });
});
