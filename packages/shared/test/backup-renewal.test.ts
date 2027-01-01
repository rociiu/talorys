import { expect, it, vi } from "vitest";
import { FILE_LIMITS, startExportPinRenewal } from "../src";

it("retries transient renewal failures and stops on an expired pin", async () => {
  vi.useFakeTimers();
  const renew = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(503).mockResolvedValueOnce(409);
  const stop = startExportPinRenewal(renew);
  try {
    await vi.advanceTimersByTimeAsync(FILE_LIMITS.exportPinTtlMs / 2);
    expect(renew).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(renew).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    stop();
    vi.useRealTimers();
  }
});
