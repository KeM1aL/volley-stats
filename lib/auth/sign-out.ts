import type { SupabaseClient } from "@supabase/supabase-js";
import { settleWithin } from "@/lib/utils/settle-within";

const SIGN_OUT_LIMIT_MS = 5_000;

/** Signs out on the server when it answers in time, and always removes the session from this device. */
export async function signOutOfDevice(auth: SupabaseClient["auth"]): Promise<void> {
  const outcome = await settleWithin(auth.signOut(), SIGN_OUT_LIMIT_MS);
  // With an expired token and no answer from the server, auth-js keeps the stored session and would sign the
  // person in again once the network is back. It has no public way to drop it: unit-tested with the real client.
  if (outcome === "timeout" || outcome.error) await auth["_removeSession"]();
}
