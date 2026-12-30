/**
 * The promise's outcome, or "timeout" when it hasn't settled after `ms`. The promise is not cancelled: a caller
 * that kept it can still use its late outcome.
 */
export async function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ms);
  });
  try {
    return await Promise.race([promise, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}
