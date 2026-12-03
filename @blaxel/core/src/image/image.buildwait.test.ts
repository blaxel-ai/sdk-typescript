/**
 * @vitest-environment node
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { POLL_MAX_INTERVAL_MS } from "../common/transient-retry.js";
import { ImageInstance } from "./image.js";

afterEach(() => {
  vi.restoreAllMocks();
});

type WaitInternals = {
  _getSandboxStatus(name: string): Promise<string | null>;
  _waitForDeployment(name: string, timeout: number, pollInterval: number): Promise<string>;
};

function scriptedWait(statuses: string[], random: number) {
  const internals = ImageInstance.fromRegistry("python:3.12-slim") as unknown as WaitInternals;
  vi.spyOn(internals, "_getSandboxStatus").mockImplementation(() => Promise.resolve(statuses.shift() ?? null));
  vi.spyOn(Math, "random").mockReturnValue(random);
  const sleeps: number[] = [];
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((resolve: () => void, ms: number) => {
    sleeps.push(ms);
    resolve();
    return 0;
  }) as never);
  return { wait: internals._waitForDeployment("build", 900_000, 3000), sleeps };
}

describe("image build wait", () => {
  it("backs off between status reads once the build runs", async () => {
    const { wait, sleeps } = scriptedWait(["DEPLOYED", ...Array<string>(8).fill("BUILDING"), "DEPLOYED"], 0);

    await expect(wait).resolves.toBe("DEPLOYED");

    expect(sleeps).toEqual([3000, 3000, 6000, 12000, 24000, POLL_MAX_INTERVAL_MS, POLL_MAX_INTERVAL_MS, POLL_MAX_INTERVAL_MS, POLL_MAX_INTERVAL_MS]);
  });

  it("keeps the interval until the build starts", async () => {
    const { wait, sleeps } = scriptedWait([...Array<string>(6).fill("DEPLOYED"), "BUILDING", "BUILDING", "DEPLOYED"], 0);

    await expect(wait).resolves.toBe("DEPLOYED");

    expect(sleeps).toEqual([3000, 3000, 3000, 3000, 3000, 3000, 3000, 6000]);
  });

  it("never reads more often than the interval", async () => {
    const { wait, sleeps } = scriptedWait([...Array<string>(4).fill("DEPLOYED"), ...Array<string>(6).fill("BUILDING"), "DEPLOYED"], 0.999);

    await expect(wait).resolves.toBe("DEPLOYED");

    expect(Math.min(...sleeps)).toBeGreaterThanOrEqual(3000);
    expect(sleeps.slice(0, 4)).toEqual([3000, 3000, 3000, 3000]);
  });
});
