import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChunks, DEFAULT_COOKIE_OPTIONS } from "@supabase/ssr";
import { NextRequest } from "next/server";
import { updateSession } from "@/lib/server/session";

const COOKIE = "sb-project-auth-token";
const NOW = new Date("2026-06-01T10:00:00Z");
const unixNow = NOW.getTime() / 1000;

const base64Url = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

function sessionExpiringIn(seconds: number, refreshToken: string, userDetails = {}) {
  const exp = unixNow + seconds;
  return {
    access_token: `${base64Url({ alg: "HS256", typ: "JWT" })}.${base64Url({ sub: "user-1", exp })}.c2ln`,
    refresh_token: refreshToken,
    token_type: "bearer",
    expires_in: 3600,
    expires_at: exp,
    user: { id: "user-1", ...userDetails },
  };
}

interface Cookie {
  name: string;
  value: string;
}

/** The cookies the library stores a session in: one, or several numbered ones when it is too long. */
const sessionCookies = (session: object): Cookie[] => createChunks(COOKIE, `base64-${base64Url(session)}`);

const LONG_USER = { user_metadata: { bio: "x".repeat(3000) } };
const ONE_COOKIE = sessionCookies(sessionExpiringIn(-60, "old"));
const SPLIT_COOKIES = sessionCookies(sessionExpiringIn(-60, "old", LONG_USER));

/** The session cookies in the Set-Cookie headers, as the browser gets them. */
function sessionCookiesSent(response: Response) {
  return response.headers
    .getSetCookie()
    .filter((header) => header.startsWith(COOKIE))
    .map((header) => {
      const [pair, ...attributes] = header.split("; ");
      const [name, value] = pair.split("=");
      const maxAge = attributes.find((attribute) => attribute.startsWith("Max-Age="))?.slice("Max-Age=".length);
      return { name, value, maxAge: maxAge === undefined ? "until the browser closes" : Number(maxAge) };
    });
}

/** Asks for a page with an expired session, while the auth server gives this answer to the token refresh. */
async function openPage(
  refreshAnswer: () => Response,
  { cookies = ONE_COOKIE, otherAnswer = () => Response.json({ id: "user-1" }) } = {}
) {
  const refreshes = vi.fn(refreshAnswer);
  vi.stubGlobal("fetch", async (url: string) => (url.includes("grant_type=refresh_token") ? refreshes() : otherAnswer()));
  const request = new NextRequest("https://app.example/teams", {
    headers: { cookie: cookies.map(({ name, value }) => `${name}=${value}`).join("; ") },
  });
  // Time stands still: a page that waited for auth-js's retries would never come.
  const response = await updateSession(request);
  return {
    refreshes,
    cookiesSent: sessionCookiesSent(response),
    cookiesForThePage: request.cookies.getAll(),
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
  it("splits the long session of these tests into several cookies", () => {
    expect(SPLIT_COOKIES.map(({ name }) => name)).toEqual([`${COOKIE}.0`, `${COOKIE}.1`]);
  });

  describe.each([
    ["one cookie", ONE_COOKIE],
    ["several cookies", SPLIT_COOKIES],
  ])("stored in %s", (_, cookies) => {
    it.each([429, 408])("keeps the session, without delaying the page, when the refresh gets a %i", async (status) => {
      const page = await openPage(() => Response.json({ message: "Try again later" }, { status }), { cookies });
      expect(page.cookiesSent).toEqual([]);
      expect(page.cookiesForThePage).toEqual(cookies);
      expect(page.refreshes).toHaveBeenCalledTimes(1);
    });

    it("has the browser delete the session when the server refuses the token", async () => {
      const page = await openPage(() => Response.json({ code: "refresh_token_not_found" }, { status: 400 }), { cookies });
      expect(page.cookiesSent).toEqual(cookies.map(({ name }) => ({ name, value: "", maxAge: 0 })));
      expect(page.cookiesForThePage).toEqual(cookies.map(({ name }) => ({ name, value: "" })));
    });
  });

  it("sends the renewed session, even when the request that follows gets a 429", async () => {
    const page = await openPage(() => Response.json(sessionExpiringIn(3600, "new")), {
      otherAnswer: () => Response.json({ message: "Too many requests" }, { status: 429 }),
    });
    expect(page.cookiesSent).toHaveLength(1);
    const renewed = Buffer.from(page.cookiesSent[0].value.replace("base64-", ""), "base64url").toString();
    expect(JSON.parse(renewed).refresh_token).toBe("new");
    expect(page.cookiesForThePage).toEqual([{ name: COOKIE, value: page.cookiesSent[0].value }]);
  });

  it("has the browser keep the renewed session for as long as the library asks", async () => {
    const page = await openPage(() => Response.json(sessionExpiringIn(3600, "new")));
    expect(page.cookiesSent.map(({ maxAge }) => maxAge)).toEqual([DEFAULT_COOKIE_OPTIONS.maxAge]);
  });
});
