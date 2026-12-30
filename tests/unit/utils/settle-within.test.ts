import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { settleWithin } from "@/lib/utils/settle-within";

describe("settleWithin", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives the value when it comes in time, and leaves no timer", async () => {
    await expect(settleWithin(Promise.resolve("claimed"), 1000)).resolves.toBe("claimed");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("passes a failure on, and leaves no timer", async () => {
    await expect(settleWithin(Promise.reject(new Error("refused")), 1000)).rejects.toThrow("refused");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("answers timeout after the delay, and the promise still settles afterwards", async () => {
    const late = new Promise<string>((resolve) => setTimeout(() => resolve("claimed"), 3000));
    const outcome = settleWithin(late, 1000);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(outcome).resolves.toBe("timeout");
    await vi.advanceTimersByTimeAsync(2000);
    await expect(late).resolves.toBe("claimed");
  });
});
