import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { boundedFetch, SERVER_SILENCE_LIMIT_MS, SLOWEST_UPLOAD_CHARS_PER_MS } from "@/lib/platform/supabase-fetch";

const SERVER = "https://project.supabase.co";
const REFRESH_URL = `${SERVER}/auth/v1/token?grant_type=refresh_token`;

/** A server that accepts the connection and never answers: only an abort ends the request. */
const silentFetch = (_input: RequestInfo | URL, init?: RequestInit) =>
  new Promise<Response>((_, reject) => {
    const signal = init?.signal;
    if (signal?.aborted) reject(signal.reason);
    else signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });

/** Resolves to the error's name once the request is rejected; undefined while it is still waiting. */
function outcomeOf(request: Promise<Response>) {
  const outcome: { error?: string } = {};
  request.catch((error: Error) => (outcome.error = error.name));
  return outcome;
}

describe("boundedFetch", () => {
  const fetchMock = vi.fn(silentFetch);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    fetchMock.mockReset().mockImplementation(silentFetch);
  });

  it.each([
    ["the token refresh", REFRESH_URL, { method: "POST" }],
    ["a sync request", `${SERVER}/rest/v1/sets`, { method: "POST", headers: { "x-device-id": "device-a" } }],
  ])("gives up on %s the server never answers", async (_name, url, init) => {
    const outcome = outcomeOf(boundedFetch(url, init));
    await vi.advanceTimersByTimeAsync(SERVER_SILENCE_LIMIT_MS - 1);
    expect(outcome.error).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    // postgrest-js and the sync's error classification know this name as a network failure.
    expect(outcome.error).toBe("AbortError");
  });

  it.each([
    ["a password sign-in", `${SERVER}/auth/v1/token?grant_type=password`, { method: "POST" }],
    ["a list read", `${SERVER}/rest/v1/teams?select=*`, { method: "GET" }],
    ["a form save", `${SERVER}/rest/v1/teams`, { method: "POST" }],
  ])("leaves %s as it is", async (_name, url, init) => {
    const outcome = outcomeOf(boundedFetch(url, init));
    await vi.advanceTimersByTimeAsync(10 * SERVER_SILENCE_LIMIT_MS);
    expect(outcome.error).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith(url, init);
  });

  it("leaves a large request the time to be sent", async () => {
    const body = "x".repeat(100_000);
    const outcome = outcomeOf(
      boundedFetch(`${SERVER}/rest/v1/score_points`, { method: "POST", headers: { "x-device-id": "device-a" }, body })
    );
    await vi.advanceTimersByTimeAsync(SERVER_SILENCE_LIMIT_MS + 1000);
    expect(outcome.error).toBeUndefined();
    await vi.advanceTimersByTimeAsync(body.length / SLOWEST_UPLOAD_CHARS_PER_MS);
    expect(outcome.error).toBe("AbortError");
  });

  it("stops counting once the server has answered", async () => {
    const response = new Response("[]");
    fetchMock.mockResolvedValue(response);
    await expect(boundedFetch(REFRESH_URL, { method: "POST" })).resolves.toBe(response);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["the token refresh", REFRESH_URL, 503],
    ["a password sign-in", `${SERVER}/auth/v1/token?grant_type=password`, 429],
    ["a sync request", `${SERVER}/rest/v1/sets`, 429],
  ])("answers a 429 to %s with the server's body", async (_name, url, status) => {
    fetchMock.mockResolvedValue(new Response("slow down", { status: 429 }));
    const response = await boundedFetch(url, { method: "POST", headers: url.includes("/rest/") ? { "x-device-id": "device-a" } : {} });
    expect(response.status).toBe(status);
    expect(await response.text()).toBe("slow down");
  });

  it("still lets the caller abort", async () => {
    const caller = new AbortController();
    const outcome = outcomeOf(
      boundedFetch(`${SERVER}/rest/v1/sets`, { headers: { "x-device-id": "device-a" }, signal: caller.signal })
    );
    caller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome.error).toBe("AbortError");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ends at once when the caller had already aborted", async () => {
    const outcome = outcomeOf(
      boundedFetch(`${SERVER}/rest/v1/sets`, { headers: { "x-device-id": "device-a" }, signal: AbortSignal.abort() })
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome.error).toBe("AbortError");
  });
});
