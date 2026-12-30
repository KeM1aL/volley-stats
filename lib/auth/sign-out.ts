import type { SupabaseClient } from "@supabase/supabase-js";
import { settleWithin } from "@/lib/utils/settle-within";

type Auth = SupabaseClient["auth"];

const SIGN_OUT_LIMIT_MS = 5_000;

/** Signs out on the server when it answers in time, and always removes the session from this device. */
export async function signOutOfDevice(auth: Auth): Promise<void> {
  const sessionRemoved = await settleWithin(signOutAsAuthJsDoes(auth), SIGN_OUT_LIMIT_MS);
  // auth-js has no public way to drop a session it kept: unit-tested with the real client.
  if (sessionRemoved !== true) await auth["_removeSession"]();
}

/**
 * Whether auth-js removed the session. When the server can't be reached it still removes one whose token is valid,
 * but keeps an expired one and would sign the person in again once the network is back.
 */
async function signOutAsAuthJsDoes(auth: Auth): Promise<boolean> {
  const { error: signOutError } = await auth.signOut();
  if (!signOutError) return true;
  const { data, error } = await auth.getSession();
  return !data.session && !error;
}
