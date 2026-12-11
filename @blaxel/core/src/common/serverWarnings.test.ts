import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("./env.js", () => ({ env: process.env }));

// Unsigned JWT, exp 2100-01-01: the SDK only decodes it to schedule renewal.
const ACCESS_TOKEN = "eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJleHAiOjQxMDI0NDQ4MDAsImlhdCI6MTcwMDAwMDAwMH0.";

const home = mkdtempSync(join(tmpdir(), "bl-warnings-"));
const servers: Server[] = [];

beforeEach(() => {
  vi.stubEnv("HOME", home);
  vi.stubEnv("DO_NOT_TRACK", "true");
  vi.stubEnv("BL_WORKSPACE", "test-workspace");
  vi.stubEnv("BL_API_KEY", "test-key");
  vi.stubEnv("BL_DISABLE_SERVER_WARNINGS", undefined);
  // Each test gets fresh SDK modules, so "once per process" starts over.
  vi.resetModules();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.closeAllConnections();
    server.close(() => resolve());
  })));
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

type Route = { status?: number; warning?: string | string[]; body: string };

/** A control plane on 127.0.0.1 that answers each path with a fixed response. */
async function controlPlane(routes: Record<string, Route>): Promise<void> {
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    const route = routes[path] ?? { status: 404, body: "{}" };
    const headers: Record<string, string | string[]> = { "content-type": "application/json" };
    if (route.warning !== undefined) headers.warning = route.warning;
    response.writeHead(route.status ?? 200, headers);
    response.end(route.body);
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing port");
  vi.stubEnv("BL_API_URL", `http://127.0.0.1:${address.port}`);
}

/** Load the SDK the way an app does, after the environment is set. */
async function loadSdk() {
  const sdk = await import("../index.js");
  const generated = await import("../client/sdk.gen.js");
  return { ...sdk, listAgents: generated.listAgents };
}

function captureConsoleWarn(): string[] {
  const lines: string[] = [];
  vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    lines.push(args.join(" "));
  });
  return lines;
}

describe("Warning headers from the Blaxel API", () => {
  it("reports a warning on an API response once, however many responses carry it", async () => {
    await controlPlane({
      "/agents": { warning: '299 - "This SDK version stops refreshing logins on 2027-01-15"', body: "[]" },
    });
    const lines = captureConsoleWarn();
    const { listAgents } = await loadSdk();

    await listAgents();
    await listAgents();
    await listAgents();

    expect(lines).toEqual([
      "Blaxel API warning: This SDK version stops refreshing logins on 2027-01-15",
    ]);
  });

  it("reports a warning sent with the token refresh response", async () => {
    vi.stubEnv("BL_API_KEY", undefined);
    await controlPlane({
      "/oauth/token": {
        warning: '299 - "Token refresh notice"',
        body: JSON.stringify({ access_token: ACCESS_TOKEN, token_type: "Bearer", expires_in: 3600 }),
      },
      "/agents": { body: "[]" },
    });
    const lines = captureConsoleWarn();
    const { initialize, listAgents } = await loadSdk();
    initialize({ workspace: "test-workspace", clientCredentials: { clientId: "id", clientSecret: "secret" } });

    await listAgents();

    expect(lines).toEqual(["Blaxel API warning: Token refresh notice"]);
  });

  it("reports a warning on an error response", async () => {
    await controlPlane({
      "/agents": { status: 500, warning: '299 - "Degraded service"', body: '{"error":"boom"}' },
    });
    const lines = captureConsoleWarn();
    const { listAgents } = await loadSdk();

    await listAgents();

    expect(lines).toEqual(["Blaxel API warning: Degraded service"]);
  });

  it("reports every 299 entry of a comma-joined header and of repeated headers", async () => {
    await controlPlane({
      "/agents": {
        warning: [
          '299 - "First, with a comma", 299 api.blaxel.ai "Second \\"quoted\\""',
          '299 - "Third" "Wed, 21 Oct 2026 07:28:00 GMT"',
        ],
        body: "[]",
      },
    });
    const lines = captureConsoleWarn();
    const { listAgents } = await loadSdk();

    await listAgents();

    expect(lines).toEqual([
      "Blaxel API warning: First, with a comma",
      'Blaxel API warning: Second "quoted"',
      "Blaxel API warning: Third",
    ]);
  });

  it("ignores other warn-codes and malformed entries", async () => {
    await controlPlane({
      "/agents": {
        warning: [
          '199 - "Miscellaneous warning"',
          '110 - "Response is stale"',
          "299 - unquoted text",
          '299 "missing agent"',
          '2999 - "four digit code"',
          '299 - ""',
          '299 - "Café is not ASCII"',
          '299 - "Kept"',
        ].join(", "),
        body: "[]",
      },
    });
    const lines = captureConsoleWarn();
    const { listAgents } = await loadSdk();

    await listAgents();

    expect(lines).toEqual(["Blaxel API warning: Kept"]);
  });

  it("goes to the app's logger instead of the console when one is set", async () => {
    await controlPlane({ "/agents": { warning: '299 - "Use the logger"', body: "[]" } });
    const lines = captureConsoleWarn();
    const { listAgents, logger } = await loadSdk();
    const warnings: string[] = [];
    logger.setLogger({ info: () => {}, debug: () => {}, error: () => {}, warn: (message) => warnings.push(message) });

    await listAgents();

    expect(warnings).toEqual(["Blaxel API warning: Use the logger"]);
    expect(lines).toEqual([]);
  });

  it("goes to the handler set with setServerWarningHandler", async () => {
    await controlPlane({ "/agents": { warning: '299 - "Redirected"', body: "[]" } });
    const lines = captureConsoleWarn();
    const { listAgents, setServerWarningHandler } = await loadSdk();
    const received: string[] = [];
    setServerWarningHandler((text) => received.push(text));

    await listAgents();

    expect(received).toEqual(["Redirected"]);
    expect(lines).toEqual([]);
  });

  it("does not fail the API call when the handler throws", async () => {
    await controlPlane({ "/agents": { warning: '299 - "Handler fails"', body: '[{"metadata":{"name":"a"}}]' } });
    const { listAgents, setServerWarningHandler } = await loadSdk();
    setServerWarningHandler(() => {
      throw new Error("handler failed");
    });

    const { data } = await listAgents();

    expect(data).toEqual([{ metadata: { name: "a" } }]);
  });

  it("reports nothing when BL_DISABLE_SERVER_WARNINGS=true", async () => {
    vi.stubEnv("BL_DISABLE_SERVER_WARNINGS", "true");
    await controlPlane({ "/agents": { warning: '299 - "Silenced"', body: "[]" } });
    const lines = captureConsoleWarn();
    const { listAgents, setServerWarningHandler } = await loadSdk();
    const received: string[] = [];
    setServerWarningHandler((text) => received.push(text));

    await listAgents();

    expect(lines).toEqual([]);
    expect(received).toEqual([]);
  });

  it("reports nothing for responses without a Warning header", async () => {
    await controlPlane({ "/agents": { body: "[]" } });
    const lines = captureConsoleWarn();
    const { listAgents } = await loadSdk();

    await listAgents();

    expect(lines).toEqual([]);
  });
});
