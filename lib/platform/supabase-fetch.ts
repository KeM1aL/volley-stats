/** How long the server may stay silent before a request that others wait for is given up. */
export const SERVER_SILENCE_LIMIT_MS = 10_000;
/** The slowest connection a large request may still pass on: a whole record is sent in one, and must not be cut for its size. */
export const SLOWEST_UPLOAD_CHARS_PER_MS = 5;

function silenceLimit(init?: RequestInit): number {
  const size = typeof init?.body === "string" ? init.body.length : 0;
  return SERVER_SILENCE_LIMIT_MS + Math.round(size / SLOWEST_UPLOAD_CHARS_PER_MS);
}

function isTokenRefresh(input: RequestInfo | URL): boolean {
  const url = new URL(input instanceof Request ? input.url : input);
  return url.pathname.endsWith("/auth/v1/token") && url.searchParams.get("grant_type") === "refresh_token";
}

/**
 * Whether the server put the token refresh off (408, 429) instead of refusing the session. auth-js takes both
 * answers for a refusal and signs the person out.
 */
export function isRefreshPutOff(input: RequestInfo | URL, response: Response): boolean {
  return (response.status === 408 || response.status === 429) && isTokenRefresh(input);
}

/**
 * Requests that must end even when the server accepts them and never answers. Every other Supabase request
 * waits for the token refresh, and the sync's requests (they carry `x-device-id`) are retried by RxDB only
 * once they ended. The others (sign-in, lists, form saves, uploads) may be slow, and nothing waits behind them.
 */
function mustEnd(input: RequestInfo | URL, init?: RequestInit): boolean {
  if (new Headers(init?.headers).has("x-device-id")) return true;
  return isTokenRefresh(input);
}

/**
 * The Supabase clients' `fetch`: gives up on a request that must end after SERVER_SILENCE_LIMIT_MS without an answer
 * (longer for a large one, which takes time to send), and shows auth-js a token refresh that was put off as a 503,
 * which it retries while keeping the session.
 */
export const boundedFetch: typeof fetch = async (input, init) => {
  if (!mustEnd(input, init)) return fetch(input, init);
  // Not AbortSignal.any, which older Android WebViews don't have. abort() without a reason rejects with an
  // AbortError, which postgrest-js and the sync classify as a network failure.
  const controller = new AbortController();
  const callerSignal = init?.signal;
  if (callerSignal?.aborted) controller.abort();
  else callerSignal?.addEventListener("abort", () => controller.abort(), { once: true });
  const timer = setTimeout(() => controller.abort(), silenceLimit(init));
  try {
    const response = await fetch(input, { ...init, signal: controller.signal });
    return isRefreshPutOff(input, response) ? new Response(response.body, { status: 503 }) : response;
  } finally {
    clearTimeout(timer);
  }
};
