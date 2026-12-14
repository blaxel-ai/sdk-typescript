import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("../../common/env.js", () => ({ env: process.env }));
import { SandboxProcess } from "./process.js";
import { verifyProcessExitedWebhook, verifyWebhookSignature } from "../../common/webhook.js";
import type { Sandbox } from "../../client/types.gen.js";
import type { ProcessExitedEvent } from "../client/types.gen.js";

const secret = "a-random-secret-of-at-least-32-chars";
const api = () => new SandboxProcess({ metadata: { name: "local" }, spec: {}, forceUrl: "http://localhost", headers: {} } as Sandbox);
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const signed = (event: Partial<ProcessExitedEvent>, key = secret) => {
  const body = JSON.stringify(event);
  return {
    body,
    headers: {
      "x-blaxel-signature": "sha256=" + createHmac("sha256", key).update(body).digest("hex"),
      "x-blaxel-timestamp": String(event.timestamp),
    },
  };
};
const sample = (): ProcessExitedEvent => ({
  type: "process.exited", sandbox: "my-sandbox", pid: "42", name: "build", command: "npm run build",
  exitCode: 3, status: "failed", startedAt: "2026-01-01T12:00:00Z", completedAt: "2026-01-01T12:00:05Z",
  timestamp: Math.floor(Date.now() / 1000),
});

describe("process exit webhook", () => {
  it("sends callbackUrl and callbackSecret with exec", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ pid: "42", status: "running" }), { headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetch);
    await api().exec({ command: "npm run build", callbackUrl: "https://example.com/hook", callbackSecret: secret });
    const request = fetch.mock.calls[0][0] as Request;
    expect(new URL(request.url).pathname).toBe("/process");
    expect(await request.json()).toMatchObject({ command: "npm run build", callbackUrl: "https://example.com/hook", callbackSecret: secret });
  });

  it("matches the sandbox-api signature test vector", () => {
    // Same vector as TestSignCallbackMatchesAsyncSidecar in blaxel-ai/sandbox.
    expect(verifyWebhookSignature({
      body: '{"type":"process.exited","pid":"42"}',
      signature: "sha256=1d52c33e98165a2a5722a19d23cf55df1beb338f3cdc3a191d9893fe9e9b591e",
      secret: "test-secret",
    })).toBe(true);
  });

  it("verifies and types a signed event", () => {
    const event = verifyProcessExitedWebhook(signed(sample()), secret);
    expect(event).toEqual(sample() satisfies ProcessExitedEvent);
  });

  it("rejects a tampered body, a wrong secret and a missing signature", () => {
    const request = signed(sample());
    expect(() => verifyProcessExitedWebhook({ ...request, body: request.body.replace('"exitCode":3', '"exitCode":0') }, secret)).toThrow("signature");
    expect(() => verifyProcessExitedWebhook(signed(sample(), "x".repeat(32)), secret)).toThrow("signature");
    expect(() => verifyProcessExitedWebhook({ body: request.body, headers: {} }, secret)).toThrow("signature");
  });

  it("rejects a replayed event even with a fresh timestamp header", () => {
    const request = signed({ ...sample(), timestamp: Math.floor(Date.now() / 1000) - 3600 });
    request.headers["x-blaxel-timestamp"] = String(Math.floor(Date.now() / 1000));
    expect(() => verifyProcessExitedWebhook(request, secret)).toThrow("Expired");
  });

  it("rejects another event type", () => {
    expect(() => verifyProcessExitedWebhook(signed({ ...sample(), type: "other" as "process.exited" }), secret)).toThrow("Not a process.exited");
  });
});
