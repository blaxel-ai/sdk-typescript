import {
  getBlaxelErrorCode,
  getBlaxelErrorMessage,
  getBlaxelErrorRequestId,
  getBlaxelErrorStatus,
  getImage,
  isBlaxelError,
  isFeatureNotEnabledError,
  ResponseError,
  SandboxCreateError,
  SandboxInstance,
} from "@blaxel/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultImage, defaultLabels, defaultRegion, uniqueName, workspaceFeatureEnabled } from "./helpers.js";

// Verify the additive helpers on current wire responses; errors stay unwrapped.
describe("API error types over current thrown values", () => {
  const name = uniqueName("error-types");
  let sandbox: SandboxInstance;

  beforeAll(async () => {
    sandbox = await SandboxInstance.create({
      name, image: defaultImage, region: defaultRegion, memory: 2048,
      labels: defaultLabels, ttl: "5m",
    });
  }, 45_000);

  afterAll(async () => {
    await SandboxInstance.delete(name).catch((err: unknown) => {
      if (getBlaxelErrorStatus(err) !== 404) throw err;
    });
    // Deletion finishes in the background (~5-6s in prod, longer under suite
    // load); waiting on it here only made cleanup flaky. The ttl and the
    // integration-test labels let the global teardown catch any leftover.
  }, 15_000);

  it("reads the raw control-plane body for a missing sandbox", async () => {
    const err: unknown = await SandboxInstance.get(uniqueName("missing-errors")).catch((err: unknown) => err);
    expect(err).not.toBeInstanceOf(Error);
    expect(err).toMatchObject({ code: 404, error_code: "RESOURCE_NOT_FOUND" });
    expect(err).toHaveProperty("error");
    expect(isBlaxelError(err)).toBe(true);
    expect(getBlaxelErrorCode(err)).toBe("RESOURCE_NOT_FOUND");
    expect(getBlaxelErrorStatus(err)).toBe(404);
    expect(getBlaxelErrorMessage(err)).toEqual(expect.any(String));
    expect(getBlaxelErrorRequestId(err)).toEqual(expect.any(String));
    expect(err).toHaveProperty("request_id", getBlaxelErrorRequestId(err));
    expect(structuredClone(err)).toEqual(err);
  }, 15_000);

  it("distinguishes a missing sandbox image from a gateway 404", async () => {
    const { error, response } = await getImage({
      path: { resourceType: "sandbox", imageName: uniqueName("missing-image") },
      throwOnError: false,
    });
    expect(response.status).toBe(404);
    expect(response.headers.get("x-blaxel-error-code")).toBe("RESOURCE_NOT_FOUND");
    expect(response.headers.has("x-blaxel-source")).toBe(false);
    expect(error).toMatchObject({ code: 404, error_code: "RESOURCE_NOT_FOUND", retryable: false });
    expect(error).not.toHaveProperty("origin");
    expect(getBlaxelErrorCode(error)).toBe("RESOURCE_NOT_FOUND");
  }, 15_000);

  it("throws a sandbox-create error as a SandboxCreateError with its code, status and request ID", async () => {
    const err: unknown = await SandboxInstance.create({
      name, image: defaultImage, region: defaultRegion, labels: defaultLabels,
    }).catch((err: unknown) => err);
    expect(err).toBeInstanceOf(SandboxCreateError);
    expect(err).toMatchObject({ code: "SANDBOX_ALREADY_EXISTS", status: 409, status_code: 409 });
    expect((err as Error).message).toContain("(HTTP 409 SANDBOX_ALREADY_EXISTS");
    expect(isBlaxelError(err)).toBe(true);
    expect(getBlaxelErrorCode(err)).toBe("SANDBOX_ALREADY_EXISTS");
    expect(getBlaxelErrorStatus(err)).toBe(409);
    expect(getBlaxelErrorMessage(err)).toEqual(expect.any(String));
    expect(getBlaxelErrorRequestId(err)).toBe((err as SandboxCreateError).requestId);
  }, 15_000);

  it("reads an existing sandbox ResponseError and its retained response headers", async () => {
    const err: unknown = await sandbox.fs.read("/pm2046/does-not-exist.txt").catch((err: unknown) => err);
    expect(err).toBeInstanceOf(ResponseError);
    expect(isBlaxelError(err)).toBe(true);
    expect(getBlaxelErrorStatus(err)).toBe(404);
    const responseError = err as ResponseError;
    expect(getBlaxelErrorMessage(err)).toBe(responseError.message);
    const requestId = ["x-cf-request-id", "x-amz-cf-id", "cf-ray"]
      .map((header) => responseError.response.headers.get(header)).find(Boolean) ?? undefined;
    expect(getBlaxelErrorRequestId(err)).toBe(requestId);
    expect(Object.keys(err as object)).not.toContain("requestId");
  }, 15_000);

  it("names the feature when the workspace cannot snapshot", async (ctx) => {
    if (await workspaceFeatureEnabled("fork")) ctx.skip("the workspace has the fork feature");
    const err: unknown = await sandbox.snapshots.create().catch((err: unknown) => err);
    expect(getBlaxelErrorStatus(err)).toBe(403);
    const body = (typeof err === "object" && err !== null ? err : {}) as { code?: unknown; error_code?: unknown };
    if (body.code !== "FEATURE_NOT_ENABLED" && body.error_code !== "FEATURE_NOT_ENABLED") ctx.skip("the API does not send FEATURE_NOT_ENABLED yet");
    expect(isFeatureNotEnabledError(err, "fork")).toBe(true);
  }, 15_000);

  it("recognizes API errors but not local errors", async () => {
    const apiError: unknown = await sandbox.fs.read("/pm2046/does-not-exist.txt").catch((err: unknown) => err);
    expect(isBlaxelError(apiError)).toBe(true);
    expect(isBlaxelError(new Error("boom"))).toBe(false);
    expect(isBlaxelError(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }))).toBe(false);
    expect(isBlaxelError("boom")).toBe(false);
  }, 15_000);
});
