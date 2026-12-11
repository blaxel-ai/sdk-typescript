import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock the generated client so create/list can be scripted per test. sandbox.ts
// imports the same module ("../client/index.js"), so vitest rewires both.
vi.mock("../../@blaxel/core/src/client/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../@blaxel/core/src/client/index.js")>();
  return { ...actual, createSandbox: vi.fn(), listSandboxes: vi.fn() };
});

import { createSandbox, listSandboxes } from "../../@blaxel/core/src/client/index.js";
import { CREATE_AUTH_RETRIES, SandboxCreateError, SandboxInstance } from "../../@blaxel/core/src/sandbox/sandbox.js";
import { getBlaxelErrorCode, getBlaxelErrorRequestId, isBlaxelError } from "../../@blaxel/core/src/common/error-types.js";

const mockedCreate = vi.mocked(createSandbox);
const mockedList = vi.mocked(listSandboxes);

const created = (name = "agent-errors") =>
  ({ data: { metadata: { name }, spec: { runtime: {} }, status: "DEPLOYED" }, response: { status: 200 }, request: {} }) as never;

const failed = (status: number, error: Record<string, unknown>) =>
  ({ error, response: { status }, request: {} }) as never;

// The 403 body as it reaches create: the control plane's error plus the
// documentation link the authentication interceptor adds.
const authFailed = () =>
  failed(403, {
    code: "UNAUTHORIZED",
    message: "Authorization failed",
    status_code: 403,
    documentation: "For more information on authentication, visit: https://docs.blaxel.ai/sdk-reference/introduction#how-authentication-works",
  });

const authUnavailable = () =>
  failed(503, { code: "AUTHENTICATION_UNAVAILABLE", message: "Unable to verify credentials, please retry", status_code: 503 });

// Start a create and let its retry backoff (500ms then 1s, jitter zeroed) elapse.
async function createWithBackoff(config: Parameters<typeof SandboxInstance.create>[0], options = {}) {
  const pending = SandboxInstance.create(config, options).then(
    (value) => ({ value, error: undefined as unknown }),
    (error: unknown) => ({ value: undefined, error }),
  );
  await vi.advanceTimersByTimeAsync(5_000);
  return pending;
}

describe("SandboxInstance.create on a transient authentication failure", () => {
  beforeEach(() => {
    // Keep edgeDomain null so create() skips the real H2 warm-up path.
    vi.stubEnv("BL_REGION", "");
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    mockedCreate.mockReset();
  });

  it("retries a 403 UNAUTHORIZED and resolves once the create goes through", async () => {
    mockedCreate.mockResolvedValueOnce(authFailed()).mockResolvedValueOnce(authFailed()).mockResolvedValueOnce(created());

    const { value, error } = await createWithBackoff({ name: "agent-errors" });

    expect(error).toBeUndefined();
    expect(value?.metadata.name).toBe("agent-errors");
    expect(mockedCreate).toHaveBeenCalledTimes(3);
  });

  it("retries a 503 AUTHENTICATION_UNAVAILABLE", async () => {
    mockedCreate.mockResolvedValueOnce(authUnavailable()).mockResolvedValueOnce(created());

    const { error } = await createWithBackoff({ name: "agent-errors" });

    expect(error).toBeUndefined();
    expect(mockedCreate).toHaveBeenCalledTimes(2);
  });

  it("waits with a backoff between attempts", async () => {
    mockedCreate.mockResolvedValueOnce(authFailed()).mockResolvedValueOnce(created());

    const pending = SandboxInstance.create({ name: "agent-errors" });
    await vi.advanceTimersByTimeAsync(0);
    expect(mockedCreate).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(499);
    expect(mockedCreate).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(mockedCreate).toHaveBeenCalledTimes(2);
  });

  it("gives up after the bounded retries without claiming the key is invalid", async () => {
    mockedCreate.mockResolvedValue(authFailed());

    const { error } = await createWithBackoff({ name: "agent-errors" });

    expect(mockedCreate).toHaveBeenCalledTimes(CREATE_AUTH_RETRIES + 1);
    expect(error).toMatchObject({ code: "UNAUTHORIZED", status_code: 403 });
    const message = (error as { message: string }).message;
    expect(message).toMatch(/^Authorization failed \(HTTP 403 UNAUTHORIZED, after 3 attempts\)/);
    expect(message).toContain("both for a key it does not recognize and when its credential check fails");
    expect(message).toContain("if they are right, retry in a few seconds");
    expect(message).toContain("BL_API_KEY and BL_WORKSPACE");
    // The documentation link the interceptor added is kept.
    expect(error).toHaveProperty("documentation");
  });

  it("throws a persisting 503 AUTHENTICATION_UNAVAILABLE as retryable, not as a credential error", async () => {
    mockedCreate.mockResolvedValue(authUnavailable());

    const { error } = await createWithBackoff({ name: "agent-errors" });

    expect(mockedCreate).toHaveBeenCalledTimes(CREATE_AUTH_RETRIES + 1);
    expect(error).toMatchObject({ code: "AUTHENTICATION_UNAVAILABLE", status_code: 503, retryable: true });
    const message = (error as { message: string }).message;
    expect(message).toBe(
      "Unable to verify credentials, please retry (HTTP 503 AUTHENTICATION_UNAVAILABLE: the API could not check " +
        "credentials for a moment; not a credential or permission error; retry in a few seconds)",
    );
    expect(message).not.toContain("BL_API_KEY");
  });

  it("waits the server's Retry-After on a 503 AUTHENTICATION_UNAVAILABLE and reports it", async () => {
    const withRetryAfter = () =>
      ({
        error: { code: "AUTHENTICATION_UNAVAILABLE", message: "Unable to verify credentials, please retry", retryable: true },
        response: new Response(null, { status: 503, headers: { "Retry-After": "7" } }),
        request: {},
      }) as never;
    mockedCreate.mockResolvedValue(withRetryAfter());

    const pending = SandboxInstance.create({ name: "agent-errors" }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(6_999);
    expect(mockedCreate).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mockedCreate).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(7_000);
    const error = await pending;

    expect(mockedCreate).toHaveBeenCalledTimes(CREATE_AUTH_RETRIES + 1);
    expect(error).toMatchObject({ retryable: true, retry_after: 7 });
    expect((error as { message: string }).message).toContain("not a credential or permission error; retry after 7 s");
  });

  it("does not retry a 503 AUTHENTICATION_UNAVAILABLE the server says not to retry", async () => {
    mockedCreate.mockResolvedValue(
      ({
        error: { code: "AUTHENTICATION_UNAVAILABLE", message: "Unable to verify credentials" },
        response: new Response(null, { status: 503, headers: { "X-Should-Retry": "false" } }),
        request: {},
      }) as never,
    );

    const { error } = await createWithBackoff({ name: "agent-errors" });

    expect(mockedCreate).toHaveBeenCalledTimes(1);
    expect(error).toMatchObject({ retryable: false });
    expect((error as { message: string }).message).toContain("the server says not to retry");
  });

  it("caps the server's Retry-After between create attempts", async () => {
    mockedCreate.mockResolvedValue(
      ({
        error: { code: "AUTHENTICATION_UNAVAILABLE", message: "Unable to verify credentials, please retry" },
        response: new Response(null, { status: 503, headers: { "Retry-After": "3600" } }),
        request: {},
      }) as never,
    );

    const pending = SandboxInstance.create({ name: "agent-errors" }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mockedCreate).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10_000);
    const error = await pending;

    expect(mockedCreate).toHaveBeenCalledTimes(CREATE_AUTH_RETRIES + 1);
    expect(error).toMatchObject({ retryable: true, retry_after: 3600 });
  });

  it("retries at once on Retry-After: 0", async () => {
    mockedCreate.mockResolvedValue(
      ({
        error: { code: "AUTHENTICATION_UNAVAILABLE", message: "Unable to verify credentials, please retry" },
        response: new Response(null, { status: 503, headers: { "Retry-After": "0" } }),
        request: {},
      }) as never,
    );

    const pending = SandboxInstance.create({ name: "agent-errors" }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1);
    const error = await pending;

    expect(mockedCreate).toHaveBeenCalledTimes(CREATE_AUTH_RETRIES + 1);
    expect(error).toMatchObject({ retryable: true, retry_after: 0 });
  });

  it.each([
    ["the error envelope", { error: { code: "AUTHENTICATION_UNAVAILABLE", message: "Unable to verify credentials" } }],
    ["v1 details", { code: 503, message: "Unable to verify credentials", details: { error_code: "AUTHENTICATION_UNAVAILABLE" } }],
  ])("retries a 503 AUTHENTICATION_UNAVAILABLE named in %s", async (_, body) => {
    mockedCreate.mockResolvedValue(failed(503, body));

    const pending = SandboxInstance.create({ name: "agent-errors" }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5_000);
    const error = await pending;

    expect(mockedCreate).toHaveBeenCalledTimes(CREATE_AUTH_RETRIES + 1);
    expect(error).toMatchObject({ code: "AUTHENTICATION_UNAVAILABLE", retryable: true });
  });

  it("does not retry a v1 WORKSPACE_ACCESS_DENIED sent with the generic code UNAUTHORIZED", async () => {
    mockedCreate.mockResolvedValue(
      failed(403, { code: "UNAUTHORIZED", message: "No access to this workspace", details: { error_code: "WORKSPACE_ACCESS_DENIED" } }),
    );

    const error = await SandboxInstance.create({ name: "agent-errors" }).catch((e: unknown) => e);

    expect(mockedCreate).toHaveBeenCalledTimes(1);
    expect(error).toMatchObject({ code: "WORKSPACE_ACCESS_DENIED", status: 403 });
  });

  it("does not wait between create attempts past the create timeout", async () => {
    mockedCreate.mockResolvedValue(
      ({
        error: { code: "AUTHENTICATION_UNAVAILABLE", message: "Unable to verify credentials, please retry" },
        response: new Response(null, { status: 503, headers: { "Retry-After": "3600" } }),
        request: {},
      }) as never,
    );

    const pending = SandboxInstance.create({ name: "agent-errors" }, { timeout: 3 }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(3_000);
    const error = await pending;

    expect(mockedCreate).toHaveBeenCalledTimes(2);
    expect(error).toBeInstanceOf(SandboxCreateError);
  });

  it.each([
    [401, { code: "TOKEN_REVOKED", message: "Token has been revoked", status_code: 401 }],
    [403, { code: "UNAUTHORIZED_WORKSPACE", message: "You don't have write access to this workspace", status_code: 403 }],
    [403, { code: "QUOTA", message: "nope", status_code: 403 }],
    [409, { code: "ALREADY_EXISTS", message: "exists", status_code: 409 }],
    [503, { code: "SERVICE_UNAVAILABLE", message: "unavailable", status_code: 503 }],
  ])("does not retry a final %i %o", async (status, body) => {
    mockedCreate.mockResolvedValue(failed(status, body));

    const { error } = await createWithBackoff({ name: "agent-errors" });

    expect(mockedCreate).toHaveBeenCalledTimes(1);
    expect(error).toBeInstanceOf(SandboxCreateError);
    expect((error as SandboxCreateError).toJSON()).toEqual({
      ...body,
      status,
      message: `${body.message} (HTTP ${status} ${body.code})`,
    });
  });

  it.each([403, 401])("does not retry a %i AUTHENTICATION_FAILED and says the API key is not valid", async (status) => {
    mockedCreate.mockResolvedValue(
      failed(status, {
        code: "AUTHENTICATION_FAILED",
        error_code: "AUTHENTICATION_FAILED",
        message: "The API key is not valid",
        status_code: status,
      }),
    );

    const { error } = await createWithBackoff({ name: "agent-errors" });

    expect(mockedCreate).toHaveBeenCalledTimes(1);
    expect(error).toMatchObject({ code: "AUTHENTICATION_FAILED", status_code: status, retryable: false });
    expect((error as { message: string }).message).toBe(
      `The API key is not valid (HTTP ${status} AUTHENTICATION_FAILED: this API key is not valid; not retried, the same ` +
        "key is refused every time). Check the API key the SDK sends (BL_API_KEY) for a typo or a missing part; if it " +
        "was deleted, create a new one in the Blaxel Console.",
    );
  });

  it("retries the same way for createIfNotExists", async () => {
    mockedCreate.mockResolvedValueOnce(authFailed()).mockResolvedValueOnce(created());

    const pending = SandboxInstance.createIfNotExists({ name: "agent-errors" });
    await vi.advanceTimersByTimeAsync(5_000);
    await pending;

    expect(mockedCreate).toHaveBeenCalledTimes(2);
    for (const [call] of mockedCreate.mock.calls) {
      expect(call.query).toEqual({ createIfNotExist: true });
    }
  });
});

describe("SandboxInstance.create with an invalid name", () => {
  beforeEach(() => {
    vi.stubEnv("BL_REGION", "");
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    mockedCreate.mockReset();
  });

  it("sends the name unchanged", async () => {
    mockedCreate.mockResolvedValueOnce(created("sesn_01AbC"));

    await SandboxInstance.create({ name: "sesn_01AbC" });

    expect(mockedCreate.mock.calls[0][0].body?.metadata.name).toBe("sesn_01AbC");
  });

  it("adds the naming rule and the sanitized name to the 400", async () => {
    const message = "metadata.name must contain only lower case alphanumeric characters and hyphens";
    mockedCreate.mockResolvedValueOnce(failed(400, { code: "BAD_REQUEST", message, status_code: 400 }));

    const error = await SandboxInstance.create({ name: "sesn_01AbC" }).catch((e: unknown) => e);

    expect(error).toMatchObject({ code: "BAD_REQUEST", status_code: 400 });
    const text = (error as { message: string }).message;
    expect(text.startsWith(`${message} (HTTP 400 BAD_REQUEST). Sandbox names use`)).toBe(true);
    expect(text).toContain("lowercase letters, digits and single hyphens");
    expect(text).toContain('sanitizeSandboxName("sesn_01AbC") gives "sesn-01abc"');
    expect(mockedCreate).toHaveBeenCalledTimes(1);
  });

  it("adds no naming rule to a 400 for a valid name", async () => {
    const body = { code: "BAD_REQUEST", message: "invalid memory", status_code: 400 };
    mockedCreate.mockResolvedValueOnce(failed(400, body));

    const error = await SandboxInstance.create({ name: "valid-name" }).catch((e: unknown) => e);

    expect((error as SandboxCreateError).toJSON()).toEqual({ ...body, status: 400, message: "invalid memory (HTTP 400 BAD_REQUEST)" });
  });
});

describe("SandboxInstance.create on a limit or an edge block", () => {
  beforeEach(() => {
    vi.stubEnv("BL_REGION", "");
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    mockedCreate.mockReset();
  });

  const rejected = (status: number, error: unknown, headers: Record<string, string> = {}) =>
    ({ error, response: { status, headers: new Headers(headers) }, request: {} }) as never;

  it("says a 429 QUOTA_EXCEEDED is not retryable and links the quotas page", async () => {
    const body = { code: "QUOTA_EXCEEDED", message: "Sandbox quota exceeded", status_code: 429 };
    mockedCreate.mockResolvedValueOnce(rejected(429, body, { "Retry-After": "5" }));

    const error = await SandboxInstance.create({ name: "agent-errors" }).catch((e: unknown) => e);

    expect(mockedCreate).toHaveBeenCalledTimes(1);
    expect(error).toMatchObject({ code: "QUOTA_EXCEEDED", status_code: 429, retryable: false });
    expect((error as { message: string }).message).toBe(
      "Sandbox quota exceeded (HTTP 429 QUOTA_EXCEEDED: not retryable until usage drops, the request asks for less (such as a smaller volume), or the quota is raised: https://docs.blaxel.ai/Security/Quotas)",
    );
  });

  it("says a 429 WORKSPACE_RATE_LIMIT_EXCEEDED is retryable after the Retry-After delay", async () => {
    const body = { code: "WORKSPACE_RATE_LIMIT_EXCEEDED", message: "Too many sandbox creations", status_code: 429 };
    mockedCreate.mockResolvedValueOnce(rejected(429, body, { "Retry-After": "7" }));

    const error = await SandboxInstance.create({ name: "agent-errors" }).catch((e: unknown) => e);

    expect(mockedCreate).toHaveBeenCalledTimes(1);
    expect(error).toMatchObject({ code: "WORKSPACE_RATE_LIMIT_EXCEEDED", retryable: true, retry_after: 7 });
    expect((error as { message: string }).message).toBe(
      "Too many sandbox creations (HTTP 429 WORKSPACE_RATE_LIMIT_EXCEEDED: too many creations in flight in this workspace; retry after 7 s)",
    );
  });

  it("says a 429 CLUSTER_RATE_LIMIT_EXCEEDED is the region's limit and retryable without a body signal", async () => {
    const body = { error_code: "CLUSTER_RATE_LIMIT_EXCEEDED", code: 429, message: "Too many operations are in progress in this region.", status_code: 429 };
    mockedCreate.mockResolvedValueOnce(rejected(429, body, { "Retry-After": "5" }));

    const error = await SandboxInstance.create({ name: "agent-errors" }).catch((e: unknown) => e);

    expect(mockedCreate).toHaveBeenCalledTimes(1);
    expect(error).toMatchObject({ code: "CLUSTER_RATE_LIMIT_EXCEEDED", status: 429, retryable: true, retry_after: 5 });
    expect((error as { message: string }).message).toBe(
      "Too many operations are in progress in this region. (HTTP 429 CLUSTER_RATE_LIMIT_EXCEEDED: the region's creation rate limit was reached; retry after 5 s)",
    );
  });

  it("says to back off on a WORKSPACE_RATE_LIMIT_EXCEEDED without Retry-After", async () => {
    const body = { code: "WORKSPACE_RATE_LIMIT_EXCEEDED", message: "Too many sandbox creations", status_code: 429 };
    mockedCreate.mockResolvedValueOnce(rejected(429, body));

    const error = await SandboxInstance.create({ name: "agent-errors" }).catch((e: unknown) => e);

    expect(error).not.toHaveProperty("retry_after");
    expect((error as { message: string }).message).toMatch(/in flight in this workspace; retry with backoff\)$/);
  });

  it.each([
    ["the body the auth interceptor leaves", "\nFor more information on authentication, visit: https://docs.blaxel.ai/sdk-reference/introduction#how-authentication-works"],
    ["an empty object", {}],
    ["an empty JSON object the auth interceptor annotated", { documentation: "For more information on authentication, visit: https://docs.blaxel.ai/sdk-reference/introduction#how-authentication-works" }],
    ["an HTML error page from the edge", "<!DOCTYPE HTML><HTML><BODY><H1>403 ERROR</H1>Generated by cloudfront (CloudFront)</BODY></HTML>"],
  ])("says a 403 without a JSON error body is not a quota and was blocked before the API (%s)", async (_, error) => {
    mockedCreate.mockResolvedValueOnce(rejected(403, error));

    const thrown = await SandboxInstance.create({ name: "agent-errors" }).catch((e: unknown) => e);

    expect(mockedCreate).toHaveBeenCalledTimes(1);
    expect(thrown).toBeInstanceOf(SandboxCreateError);
    expect((thrown as SandboxCreateError).toJSON()).toEqual({
      message:
        "HTTP 403 without a JSON error body: not a quota. The request was blocked or throttled before the API could answer it, " +
        "for example by an edge rate limit or firewall block. " +
        "Slow down and retry after about 60 s. Blaxel quota and permission errors carry a JSON error code",
      status: 403,
      status_code: 403,
    });
    // The raw body stays reachable, off the enumerable fields.
    expect((thrown as SandboxCreateError).body).toEqual(error);
  });

  it.each([
    ["plain text", "403 Request blocked"],
    ["an HTML page", "<!DOCTYPE html><html><body><h1>Request blocked.</h1></body></html>"],
  ])("gives the edge's Request blocked page (%s) the REQUEST_BLOCKED advice", async (_, page) => {
    mockedCreate.mockResolvedValue(rejected(403, page));

    const thrown = await SandboxInstance.create({ name: "agent-errors" }).catch((e: unknown) => e);

    expect(mockedCreate).toHaveBeenCalledTimes(1);
    expect(thrown).toBeInstanceOf(SandboxCreateError);
    expect((thrown as SandboxCreateError).toJSON()).toEqual({
      code: "REQUEST_BLOCKED",
      status: 403,
      status_code: 403,
      retryable: false,
      message:
        "Request blocked (HTTP 403 REQUEST_BLOCKED: blocked at the edge before the API read the request; " +
        "not a quota and not an API key problem; send a User-Agent header and slow down; do not rotate the API key, it was never checked)",
    });
    expect((thrown as SandboxCreateError).body).toBe(page);
  });

  it("does not retry a 403 WORKSPACE_ACCESS_DENIED that still carries code UNAUTHORIZED", async () => {
    const body = {
      code: "UNAUTHORIZED",
      error_code: "WORKSPACE_ACCESS_DENIED",
      message: "You do not have access to this workspace",
      status_code: 403,
      action: "Ask a workspace admin for access, or use a key from this workspace.",
    };
    mockedCreate.mockResolvedValue(rejected(403, body));

    const thrown = await SandboxInstance.create({ name: "agent-errors" }).catch((e: unknown) => e);

    expect(mockedCreate).toHaveBeenCalledTimes(1);
    expect(thrown).toMatchObject({ code: "WORKSPACE_ACCESS_DENIED", status: 403 });
    expect((thrown as Error).message).toBe(
      "You do not have access to this workspace (HTTP 403 WORKSPACE_ACCESS_DENIED: Ask a workspace admin for access, or use a key from this workspace)",
    );
  });

  it("ends a code without advice of its own with the API's action and docs link", async () => {
    const body = {
      code: 409,
      error_code: "SANDBOX_ALREADY_EXISTS",
      message: "Sandbox agent-errors already exists",
      status_code: 409,
      error: {
        code: "SANDBOX_ALREADY_EXISTS",
        action: "Use createIfNotExists, or pick another name.",
        docs_url: "https://docs.blaxel.ai/Sandboxes/Overview",
      },
    };
    mockedCreate.mockResolvedValueOnce(rejected(409, body));

    const thrown = await SandboxInstance.create({ name: "agent-errors" }).catch((e: unknown) => e);

    expect((thrown as Error).message).toBe(
      "Sandbox agent-errors already exists (HTTP 409 SANDBOX_ALREADY_EXISTS: Use createIfNotExists, or pick another name: https://docs.blaxel.ai/Sandboxes/Overview)",
    );
  });

  it("keeps a JSON 403 from the API, naming its code and status", async () => {
    const body = { code: "UNAUTHORIZED_WORKSPACE", message: "no write access", status_code: 403 };
    mockedCreate.mockResolvedValueOnce(rejected(403, body));

    const thrown = await SandboxInstance.create({ name: "agent-errors" }).catch((e: unknown) => e);

    expect((thrown as SandboxCreateError).toJSON()).toEqual({
      ...body,
      status: 403,
      message: "no write access (HTTP 403 UNAUTHORIZED_WORKSPACE)",
    });
  });

  it("says a JSON 403 REQUEST_BLOCKED came from the edge, is not an API key problem, and does not retry it", async () => {
    const body = {
      code: "REQUEST_BLOCKED",
      message: "Request blocked.",
      error: {
        code: "REQUEST_BLOCKED",
        message: "Request blocked.",
        action: "Send a User-Agent header and slow down.",
        do_not: "Do not rotate the API key; it was never checked.",
        retryable: false,
      },
    };
    mockedCreate.mockResolvedValue(rejected(403, body));

    const thrown = await SandboxInstance.create({ name: "agent-errors" }).catch((e: unknown) => e);

    expect(mockedCreate).toHaveBeenCalledTimes(1);
    expect(thrown).toMatchObject({ code: "REQUEST_BLOCKED", status: 403, retryable: false });
    expect((thrown as Error).message).toBe(
      "Request blocked. (HTTP 403 REQUEST_BLOCKED: blocked at the edge before the API read the request; " +
        "not a quota and not an API key problem; Send a User-Agent header and slow down.)",
    );
  });

  it("reads retryable and the wait from the error envelope", async () => {
    const body = { error: { code: "WORKSPACE_RATE_LIMIT_EXCEEDED", message: "Too many sandbox creations", retryable: false, retry_after: 4 } };
    mockedCreate.mockResolvedValueOnce(rejected(429, body));
    const quota = { error: { code: "QUOTA_EXCEEDED", message: "Sandbox quota exceeded", retryable: true, retry_after: "6" } };
    mockedCreate.mockResolvedValueOnce(rejected(429, quota));

    const first = await SandboxInstance.create({ name: "agent-errors" }).catch((e: unknown) => e);
    const second = await SandboxInstance.create({ name: "agent-errors" }).catch((e: unknown) => e);

    expect(first).toMatchObject({ code: "WORKSPACE_RATE_LIMIT_EXCEEDED", retryable: false });
    expect(first).not.toHaveProperty("retry_after");
    expect((first as Error).message).toBe(
      "Too many sandbox creations (HTTP 429 WORKSPACE_RATE_LIMIT_EXCEEDED: too many creations in flight in this workspace; the server says not to retry)",
    );
    expect(second).toMatchObject({ code: "QUOTA_EXCEEDED", retryable: true, retry_after: 6 });
    expect((second as Error).message).toBe(
      "Sandbox quota exceeded (HTTP 429 QUOTA_EXCEEDED: retry after 6 s: https://docs.blaxel.ai/Security/Quotas)",
    );
  });

  it("prefers the Retry-After header over the body's retry_after", async () => {
    const body = { code: "WORKSPACE_RATE_LIMIT_EXCEEDED", message: "Too many sandbox creations", status_code: 429, retryable: true, retry_after: 4 };
    mockedCreate.mockResolvedValueOnce(rejected(429, body, { "Retry-After": "9" }));

    const error = await SandboxInstance.create({ name: "agent-errors" }).catch((e: unknown) => e);

    expect(error).toMatchObject({ retryable: true, retry_after: 9 });
    expect((error as { message: string }).message).toMatch(/retry after 9 s\)$/);
  });

  it("says a 429 RATE_LIMIT_EXCEEDED is retryable", async () => {
    const body = { code: "RATE_LIMIT_EXCEEDED", message: "rate limit exceeded", status_code: 429 };
    mockedCreate.mockResolvedValueOnce(rejected(429, body));

    const error = await SandboxInstance.create({ name: "agent-errors" }).catch((e: unknown) => e);

    expect(mockedCreate).toHaveBeenCalledTimes(1);
    expect(error).toMatchObject({ code: "RATE_LIMIT_EXCEEDED", retryable: true });
    expect((error as { message: string }).message).toBe(
      "rate limit exceeded (HTTP 429 RATE_LIMIT_EXCEEDED: the region's creation rate limit was reached; retry with backoff)",
    );
  });

  it("says a 400 QUOTA_EXCEEDED for one volume is not retryable as is", async () => {
    const message = "Ephemeral volume 'scratch' size 900000 MB exceeds maximum allowed size";
    const body = { code: "QUOTA_EXCEEDED", message, status_code: 400 };
    mockedCreate.mockResolvedValueOnce(rejected(400, body));

    const error = await SandboxInstance.create({ name: "agent-errors" }).catch((e: unknown) => e);

    expect(mockedCreate).toHaveBeenCalledTimes(1);
    expect(error).toMatchObject({ code: "QUOTA_EXCEEDED", status_code: 400, retryable: false });
    expect((error as { message: string }).message).toBe(
      `${message} (HTTP 400 QUOTA_EXCEEDED: not retryable as is; request a smaller volume or raise the quota: https://docs.blaxel.ai/Security/Quotas)`,
    );
  });
});

describe("SandboxInstance.create throws a SandboxCreateError", () => {
  beforeEach(() => {
    vi.stubEnv("BL_REGION", "");
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    mockedCreate.mockReset();
  });

  const rejected = (status: number, error: unknown, headers: Record<string, string> = {}) =>
    ({ error, response: new Response(null, { status, headers }), request: {} }) as never;

  // The quota answer under the registered error contract: the string code in
  // `code` and `error_code`, plus the platform fields and X-Should-Retry.
  const quota = {
    code: "QUOTA_EXCEEDED",
    error_code: "QUOTA_EXCEEDED",
    message: "You have reached the maximum memory (32768) for your account. Requested: 49152",
    status_code: 429,
    action: "Free quota by deleting sandboxes you no longer need, or raise the quota.",
    docs_url: "https://docs.blaxel.ai/Security/Quotas",
    retryable: false,
    safe_to_retry_request: false,
    dispatch_state: "not_dispatched",
    origin: "platform",
    request_id: "req-123",
  };

  it("is a real Error with the code, the HTTP status and the request ID", async () => {
    mockedCreate.mockResolvedValue(rejected(429, quota, { "X-Should-Retry": "false", "x-amz-cf-id": "edge-id" }));

    const error = await SandboxInstance.create({ name: "agent-errors" }).catch((e: unknown) => e);

    expect(mockedCreate).toHaveBeenCalledTimes(1);
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(SandboxCreateError);
    const err = error as SandboxCreateError;
    expect(err.name).toBe("SandboxCreateError");
    expect(err.stack).toContain("SandboxCreateError");
    expect(err).toMatchObject({
      code: "QUOTA_EXCEEDED",
      status: 429,
      status_code: 429,
      requestId: "req-123",
      retryable: false,
      action: quota.action,
      docs_url: quota.docs_url,
      dispatch_state: "not_dispatched",
    });
    expect(err.message).toContain("(HTTP 429 QUOTA_EXCEEDED: not retryable until usage drops");
    expect(err.message).toContain("https://docs.blaxel.ai/Security/Quotas");
    expect(isBlaxelError(err)).toBe(true);
    expect(getBlaxelErrorCode(err)).toBe("QUOTA_EXCEEDED");
    expect(getBlaxelErrorRequestId(err)).toBe("req-123");
    expect(JSON.parse(JSON.stringify(err))).toMatchObject({ code: "QUOTA_EXCEEDED", status: 429, message: err.message });
  });

  it("reads the registered error_code over a numeric code", async () => {
    mockedCreate.mockResolvedValue(rejected(429, { ...quota, code: 429 }));

    const error = await SandboxInstance.create({ name: "agent-errors" }).catch((e: unknown) => e);

    expect(mockedCreate).toHaveBeenCalledTimes(1);
    expect(error).toMatchObject({ code: "QUOTA_EXCEEDED", retryable: false });
  });

  it("takes the request ID from the edge header when the body has none", async () => {
    const body: Record<string, unknown> = { ...quota };
    delete body.request_id;
    mockedCreate.mockResolvedValue(rejected(429, body, { "x-amz-cf-id": "edge-id" }));

    const error = await SandboxInstance.create({ name: "agent-errors" }).catch((e: unknown) => e);

    expect(error).toMatchObject({ requestId: "edge-id" });
    expect(getBlaxelErrorRequestId(error)).toBe("edge-id");
  });

  it("follows the server's retry headers on a WORKSPACE_RATE_LIMIT_EXCEEDED", async () => {
    const body = { code: "WORKSPACE_RATE_LIMIT_EXCEEDED", message: "Too many sandbox creations", status_code: 429 };
    mockedCreate.mockResolvedValue(rejected(429, body, { "X-Should-Retry": "true", "Retry-After": "1" }));

    const error = await SandboxInstance.create({ name: "agent-errors" }).catch((e: unknown) => e);

    expect(error).toMatchObject({ code: "WORKSPACE_RATE_LIMIT_EXCEEDED", status: 429, retryable: true, retry_after: 1 });
    expect((error as Error).message).toMatch(/\(HTTP 429 WORKSPACE_RATE_LIMIT_EXCEEDED: .*; retry after 1 s\)$/);
  });

  it.each(["response", "body", "name", "stack", "toJSON", "constructor", "__proto__", "toString", "valueOf", "hasOwnProperty"])(
    "keeps its own %s when the body has a field of that name",
    async (key) => {
      const raw = JSON.parse(`{"code":"CONFLICT","message":"taken","status_code":409,"${key}":{"from":"the server"}}`) as Record<string, unknown>;
      mockedCreate.mockResolvedValue(rejected(409, raw));

      const error = await SandboxInstance.create({ name: "agent-errors" }).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(SandboxCreateError);
      const err = error as SandboxCreateError;
      expect(err.constructor).toBe(SandboxCreateError);
      expect(err.name).toBe("SandboxCreateError");
      expect(err.body).toBe(raw);
      expect(err.response).toBeInstanceOf(Response);
      expect(err.message).toBe("taken (HTTP 409 CONFLICT)");
      expect(typeof err.stack).toBe("string");
      expect(String(err)).toBe("SandboxCreateError: taken (HTTP 409 CONFLICT)");
      expect(`${err}`).toBe("SandboxCreateError: taken (HTTP 409 CONFLICT)");
      expect(JSON.parse(JSON.stringify(err))).toMatchObject({ code: "CONFLICT", status: 409, message: "taken (HTTP 409 CONFLICT)" });
    },
  );

  it("takes the message from the error field of an older body", async () => {
    mockedCreate.mockResolvedValue(rejected(404, { code: 404, error: "Workspace not found" }));

    const error = await SandboxInstance.create({ name: "agent-errors" }).catch((e: unknown) => e);

    expect(error).toMatchObject({ code: 404, status: 404 });
    expect((error as Error).message).toBe("Workspace not found (HTTP 404)");
  });

  it("takes the message from the error envelope", async () => {
    mockedCreate.mockResolvedValue(rejected(409, { error: { code: "CONFLICT", message: "Sandbox name is taken" } }));

    const error = await SandboxInstance.create({ name: "agent-errors" }).catch((e: unknown) => e);

    expect(error).toMatchObject({ code: "CONFLICT", status: 409 });
    expect((error as Error).message).toBe("Sandbox name is taken (HTTP 409 CONFLICT)");
  });

  it("says a quota error can be retried when the server says so", async () => {
    const body = { code: "QUOTA_EXCEEDED", message: "Sandbox quota exceeded", status_code: 429 };
    mockedCreate.mockResolvedValue(rejected(429, body, { "X-Should-Retry": "true", "Retry-After": "30" }));

    const error = await SandboxInstance.create({ name: "agent-errors" }).catch((e: unknown) => e);

    expect(error).toMatchObject({ code: "QUOTA_EXCEEDED", retryable: true, retry_after: 30 });
    expect((error as Error).message).toBe(
      "Sandbox quota exceeded (HTTP 429 QUOTA_EXCEEDED: retry after 30 s: https://docs.blaxel.ai/Security/Quotas)",
    );
  });

  it("says a rate limit cannot be retried when the body says so", async () => {
    const body = { code: "WORKSPACE_RATE_LIMIT_EXCEEDED", message: "Too many sandbox creations", status_code: 429, retryable: false };
    mockedCreate.mockResolvedValue(rejected(429, body, { "Retry-After": "1" }));

    const error = await SandboxInstance.create({ name: "agent-errors" }).catch((e: unknown) => e);

    expect(error).toMatchObject({ code: "WORKSPACE_RATE_LIMIT_EXCEEDED", retryable: false });
    expect(error).not.toHaveProperty("retry_after");
    expect((error as Error).message).toBe(
      "Too many sandbox creations (HTTP 429 WORKSPACE_RATE_LIMIT_EXCEEDED: too many creations in flight in this workspace; the server says not to retry)",
    );
  });

  it.each(
    (
      [
        [429, "QUOTA_EXCEEDED"],
        [400, "QUOTA_EXCEEDED"],
        [429, "WORKSPACE_RATE_LIMIT_EXCEEDED"],
        [429, "RATE_LIMIT_EXCEEDED"],
        [503, "AUTHENTICATION_UNAVAILABLE"],
        [403, "AUTHENTICATION_FAILED"],
      ] as const
    ).flatMap(([status, code]) =>
      ([undefined, "true", "false"] as const).flatMap((header) =>
        ([undefined, true, false] as const).map((retryable) => [status, code, header, retryable] as const),
      ),
    ),
  )("keeps retryable and the message in agreement: %i %s, X-Should-Retry %s, body retryable %s", async (status, code, header, retryable) => {
    vi.useFakeTimers();
    const body = { code, message: "refused", status_code: status, ...(retryable === undefined ? {} : { retryable }) };
    mockedCreate.mockResolvedValue(rejected(status, body, header === undefined ? {} : { "X-Should-Retry": header }));

    const pending = SandboxInstance.create({ name: "agent-errors" }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(30_000);
    const error = (await pending) as SandboxCreateError;
    vi.useRealTimers();

    const expected = header !== undefined ? header === "true" : retryable ?? ["WORKSPACE_RATE_LIMIT_EXCEEDED", "RATE_LIMIT_EXCEEDED", "AUTHENTICATION_UNAVAILABLE"].includes(code);
    expect(error.retryable).toBe(expected);
    expect(/not retryable|not retried|says not to retry/.test(error.message)).toBe(!expected);
  });

  it("treats a 403 the edge marks REQUEST_BLOCKED in its header as an edge block", async () => {
    mockedCreate.mockResolvedValue(rejected(403, {}, { "X-Blaxel-Error-Code": "REQUEST_BLOCKED" }));

    const error = await SandboxInstance.create({ name: "agent-errors" }).catch((e: unknown) => e);

    expect(error).toMatchObject({ code: "REQUEST_BLOCKED", status: 403, retryable: false });
    expect((error as Error).message).toContain("(HTTP 403 REQUEST_BLOCKED: blocked at the edge before the API read the request");
  });

  it("treats a REQUEST_BLOCKED error_code as an edge block", async () => {
    mockedCreate.mockResolvedValue(rejected(403, { code: 403, error_code: "REQUEST_BLOCKED", error: "Request blocked." }));

    const error = await SandboxInstance.create({ name: "agent-errors" }).catch((e: unknown) => e);

    expect(error).toMatchObject({ code: "REQUEST_BLOCKED", status: 403, retryable: false });
    expect((error as Error).message).toMatch(/^Request blocked\. \(HTTP 403 REQUEST_BLOCKED: /);
  });

  it("names the status when the body is not JSON", async () => {
    mockedCreate.mockResolvedValue(rejected(502, "<html>bad gateway</html>"));

    const error = await SandboxInstance.create({ name: "agent-errors" }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(SandboxCreateError);
    expect((error as Error).message).toBe("Sandbox creation failed (HTTP 502, non-JSON body in err.body)");
    expect((error as SandboxCreateError).body).toBe("<html>bad gateway</html>");
    expect(error).toMatchObject({ status: 502 });
  });
});

describe("SandboxInstance.create without a region", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  // The notice is once per process: load a fresh copy of the module each time.
  async function freshModule() {
    vi.resetModules();
    const client = await import("../../@blaxel/core/src/client/index.js");
    const { SandboxInstance: Fresh } = await import("../../@blaxel/core/src/sandbox/sandbox.js");
    const create = vi.mocked(client.createSandbox);
    create.mockReset();
    create.mockResolvedValue(created());
    return { Fresh, create };
  }

  const regionNotices = (warn: { mock: { calls: unknown[][] } }): string[] =>
    warn.mock.calls
      .map(([text]) => text)
      .filter((text): text is string => typeof text === "string" && text.includes("no region set"));

  it("says once per process that the platform picks the region", async () => {
    vi.stubEnv("BL_REGION", "");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { Fresh } = await freshModule();

    await Fresh.create({ name: "agent-errors" });
    await Fresh.create({ name: "agent-errors" });
    await Fresh.create({ name: "agent-errors" });

    const notices = regionNotices(warn);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("BL_REGION");
    expect(notices[0]).toContain("shown once per process");
  });

  it("says nothing when the region comes from the config or BL_REGION", async () => {
    vi.stubEnv("BL_REGION", "");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { Fresh, create } = await freshModule();
    // Keep the H2 warm-up out of the way of a regioned create.
    vi.stubEnv("BL_DISABLE_H2", "true");

    await Fresh.create({ name: "agent-errors", region: "us-pdx-1" });
    vi.stubEnv("BL_REGION", "eu-lon-1");
    await Fresh.create({ name: "agent-errors" });

    expect(regionNotices(warn)).toHaveLength(0);
    expect(create.mock.calls[1][0].body?.spec?.region).toBe("eu-lon-1");
  });
});

describe("SandboxInstance.list on an empty workspace", () => {
  afterEach(() => {
    mockedList.mockReset();
  });

  it.each([[[]], [{ data: [], meta: { hasMore: false } }], [{}], [{ data: null }], [undefined]])(
    "returns an empty page for %j",
    async (body) => {
      mockedList.mockResolvedValueOnce({ data: body, response: { status: 200 }, request: {} } as never);

      const page = await SandboxInstance.list();

      expect(page.data).toEqual([]);
      expect(page.hasMore).toBe(false);
      expect(await page.autoPagingToArray({ limit: 10 })).toEqual([]);
    },
  );
});
