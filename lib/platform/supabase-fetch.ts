/** How long the server may stay silent before a request that others wait for is given up. */
export const SERVER_SILENCE_LIMIT_MS = 10_000;

/**
 * Requests that must end even when the server accepts them and never answers. Every other Supabase request
 * waits for the token refresh, and the sync's requests (they carry `x-device-id`) are retried by RxDB only
 * once they ended. The others (sign-in, lists, form saves, uploads) may be slow, and nothing waits behind them.
 */
function mustEnd(input: RequestInfo | URL, init?: RequestInit): boolean {
  if (new Headers(init?.headers).has("x-device-id")) return true;
  const url = new URL(input instanceof Request ? input.url : input);
  return url.pathname.endsWith("/auth/v1/token") && url.searchParams.get("grant_type") === "refresh_token";
}

/** The Supabase clients' `fetch`: gives up on a request that must end after SERVER_SILENCE_LIMIT_MS without an answer. */
export const boundedFetch: typeof fetch = async (input, init) => {
  if (!mustEnd(input, init)) return fetch(input, init);
  // Not AbortSignal.any, which older Android WebViews don't have. abort() without a reason rejects with an
  // AbortError, which postgrest-js and the sync classify as a network failure.
  const controller = new AbortController();
  const callerSignal = init?.signal;
  if (callerSignal?.aborted) controller.abort();
  else callerSignal?.addEventListener("abort", () => controller.abort(), { once: true });
  const timer = setTimeout(() => controller.abort(), SERVER_SILENCE_LIMIT_MS);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
};
