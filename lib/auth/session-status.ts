import { isAuthRetryableFetchError, type AuthError, type Session } from "@supabase/supabase-js";

/**
 * What `auth.getSession()` says about this device. `unreachable`: a session is stored here but its token expired
 * and the server couldn't be asked for a new one, so the person is still signed in. auth-js reports it with the
 * same null session as `signed-out` (nothing stored, or the server refused it).
 */
export function sessionStatus({
  session,
  error,
}: {
  session: Session | null;
  error: AuthError | null;
}): "active" | "unreachable" | "signed-out" {
  if (session) return "active";
  return isAuthRetryableFetchError(error) ? "unreachable" : "signed-out";
}
