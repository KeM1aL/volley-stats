import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { updateSession } from "@/lib/server/session";

const COOKIE = "sb-project-auth-token";
const NOW = new Date("2026-06-01T10:00:00Z");
const unixNow = NOW.getTime() / 1000;

const base64Url = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

function sessionExpiringIn(seconds: number, refreshToken: string) {
  const exp = unixNow + seconds;
  return {
    access_token: `${base64Url({ alg: "HS256", typ: "JWT" })}.${base64Url({ sub: "user-1", exp })}.c2ln`,
    refresh_token: refreshToken,
    token_type: "bearer",
    expires_in: 3600,
    expires_at: exp,
    user: { id: "user-1" },
  };
}

const EXPIRED_COOKIE = `base64-${base64Url(sessionExpiringIn(-60, "old"))}`;

/** Asks for a page with an expired session cookie, while the auth server gives this answer to the token refresh. */
async function openPage(refreshAnswer: () => Response, otherAnswer = () => Response.json({ id: "user-1" })) {
  const refreshes = vi.fn(refreshAnswer);
  vi.stubGlobal("fetch", async (url: string) => (url.includes("grant_type=refresh_token") ? refreshes() : otherAnswer()));
  const request = new NextRequest("https://app.example/teams", { headers: { cookie: `${COOKIE}=${EXPIRED_COOKIE}` } });
  // Time stands still: a page that waited for auth-js's retries would never come.
  const response = await updateSession(request);
  return {
    refreshes,
    cookiesSent: response.cookies.getAll().filter(({ name }) => name.startsWith(COOKIE)),
    cookieForThePage: request.cookies.get(COOKIE)?.value,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://project.supabase.co");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon-key");
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("updateSession with an expired session", () => {
  it.each([429, 408])("keeps the session cookie, without delaying the page, when the refresh gets a %i", async (status) => {
    const page = await openPage(() => Response.json({ message: "Try again later" }, { status }));
    expect(page.cookiesSent).toEqual([]);
    expect(page.cookieForThePage).toBe(EXPIRED_COOKIE);
    expect(page.refreshes).toHaveBeenCalledTimes(1);
  });

  it("removes the session cookie when the server refuses the token", async () => {
    const page = await openPage(() => Response.json({ code: "refresh_token_not_found" }, { status: 400 }));
    expect(page.cookiesSent).toEqual([expect.objectContaining({ name: COOKIE, value: "" })]);
    expect(page.cookieForThePage).toBe("");
  });

  it("sends the renewed session, even when the request that follows gets a 429", async () => {
    const page = await openPage(
      () => Response.json(sessionExpiringIn(3600, "new")),
      () => Response.json({ message: "Too many requests" }, { status: 429 })
    );
    expect(page.cookiesSent).toHaveLength(1);
    const renewed = Buffer.from(page.cookiesSent[0].value.replace("base64-", ""), "base64url").toString();
    expect(JSON.parse(renewed).refresh_token).toBe("new");
    expect(page.cookieForThePage).toBe(page.cookiesSent[0].value);
  });
});
