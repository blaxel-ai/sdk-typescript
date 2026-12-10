import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CredentialsError } from "../common/errors.js";
import { DeviceMode, deviceModeTiming } from "./deviceMode.js";
import { authentication } from "./index.js";

// ENG-35116: the control plane rotates device-mode refresh tokens. These tests
// run DeviceMode against a local token server that rotates strictly (no grace
// window), so any second redemption of a used refresh token fails the test.

// Unsigned JWTs: FRESH_* expire in 2100, EXPIRED_* expired in 2020.
const FRESH_1 = "eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJqdGkiOiJhY2Nlc3MtMSIsImlhdCI6MTcwMDAwMDAwMCwiZXhwIjo0MTAyNDQ0ODAwfQ.sig";
const FRESH_2 = "eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJqdGkiOiJhY2Nlc3MtMiIsImlhdCI6MTcwMDAwMDAwMCwiZXhwIjo0MTAyNDQ0ODAwfQ.sig";
const EXPIRED_0 = "eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJqdGkiOiJhY2Nlc3MtMCIsImlhdCI6MTYwMDAwMDAwMCwiZXhwIjoxNjAwMDAzNjAwfQ.sig";
const EXPIRED_1 = "eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJqdGkiOiJhY2Nlc3MtMSIsImlhdCI6MTYwMDAwMDAwMCwiZXhwIjoxNjAwMDAzNjAwfQ.sig";
const EXPIRED_2 = "eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJqdGkiOiJhY2Nlc3MtMiIsImlhdCI6MTYwMDAwMDAwMCwiZXhwIjoxNjAwMDAzNjAwfQ.sig";

// The layout gopkg.in/yaml.v2 gives the CLI's config.
const CLI_CONFIG = `context:
  workspace: main
workspaces:
- name: other
  credentials:
    apiKey: ""
    access_token: ""
    refresh_token: other-refresh
    expires_in: 0
    device_code: other-device
    client_credentials: ""
  env: prod
- name: main
  credentials:
    apiKey: ""
    access_token: ${EXPIRED_0}
    refresh_token: refresh-0
    expires_in: 3600
    device_code: device-main
    client_credentials: ""
  env: prod
`;

type TokenServer = {
  /** refresh_token values in the order the server received them. */
  redeemed: string[];
  url: string;
  close: () => Promise<void>;
};

/**
 * A /oauth/token endpoint. With `rotate`, each redemption returns
 * `refresh-<n+1>` and any later use of a redeemed token is a 400
 * invalid_grant, unless it comes within `graceMs`: then the same successor is
 * returned, as the control plane does. Access tokens are handed out from
 * `accessTokens` in order. `failFirst` consumes the first token sent and then
 * answers 502, or never answers ("hang"). `failAll` answers 502 to everything.
 */
async function startTokenServer(options: {
  rotate: boolean;
  accessTokens: string[];
  /** Without `rotate`: send the redeemed refresh token back unchanged, instead of no refresh token. */
  echoRefreshToken?: boolean;
  rejectAll?: boolean;
  graceMs?: number;
  failFirst?: "hang" | 502;
  failAll?: boolean;
  onRedeem?: () => void;
}): Promise<TokenServer> {
  const redeemed: string[] = [];
  const consumed = new Map<string, { at: number; answer: string }>();
  let issued = 0;
  const server: Server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const grant = JSON.parse(body) as { refresh_token: string };
      redeemed.push(grant.refresh_token);
      options.onRedeem?.();
      // Hold the response so concurrent callers overlap.
      setTimeout(() => {
        response.setHeader("Content-Type", "application/json");
        if (options.failAll) {
          response.statusCode = 502;
          response.end("{}");
          return;
        }
        const earlier = consumed.get(grant.refresh_token);
        if (earlier && Date.now() - earlier.at < (options.graceMs ?? 0)) {
          response.end(earlier.answer);
          return;
        }
        if (options.rejectAll || earlier) {
          response.statusCode = 400;
          response.end(JSON.stringify({ error: "invalid_grant" }));
          return;
        }
        const access_token = options.accessTokens[issued++];
        if (!options.rotate) {
          const refresh_token = options.echoRefreshToken ? grant.refresh_token : undefined;
          response.end(JSON.stringify({ access_token, refresh_token, token_type: "Bearer", expires_in: 3600 }));
          return;
        }
        const next = Number(grant.refresh_token.split("-").pop()) + 1;
        const answer = JSON.stringify({
          access_token,
          refresh_token: `refresh-${next}`,
          token_type: "Bearer",
          expires_in: 3600,
        });
        consumed.set(grant.refresh_token, { at: Date.now(), answer });
        if (redeemed.length === 1 && options.failFirst === "hang") return;
        if (redeemed.length === 1 && options.failFirst === 502) {
          response.statusCode = 502;
          response.end("{}");
          return;
        }
        response.end(answer);
      }, 100);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP server");
  return {
    redeemed,
    url: `http://127.0.0.1:${address.port}`,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("device-mode refresh token rotation", () => {
  const SAVED_ENV = ["HOME", "BL_API_KEY", "BL_CLIENT_CREDENTIALS", "BL_WORKSPACE", "BL_ENV"] as const;
  let savedEnv: Record<string, string | undefined>;
  let home: string;
  let configPath: string;
  let tokenServer: TokenServer | null = null;

  async function useTokenServer(options: Parameters<typeof startTokenServer>[0]) {
    tokenServer = await startTokenServer(options);
    const { client } = await import("../client/client.gen.js");
    client.setConfig({ baseUrl: tokenServer.url, fetch });
    return tokenServer;
  }

  function readConfig() {
    return readFileSync(configPath, "utf8");
  }

  beforeEach(() => {
    savedEnv = {};
    for (const key of SAVED_ENV) savedEnv[key] = process.env[key];
    for (const key of SAVED_ENV) delete process.env[key];
    home = mkdtempSync(join(tmpdir(), "bl-rotation-"));
    process.env.HOME = home;
    process.env.BL_ENV = "prod";
    mkdirSync(join(home, ".blaxel"));
    configPath = join(home, ".blaxel", "config.yaml");
    writeConfig(CLI_CONFIG);
  });

  function writeConfig(content: string) {
    writeFileSync(configPath, content, { mode: 0o600 });
  }

  afterEach(async () => {
    deviceModeTiming.requestTimeoutMs = 10_000;
    chmodSync(join(home, ".blaxel"), 0o700);
    await tokenServer?.close();
    tokenServer = null;
    for (const key of SAVED_ENV) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    rmSync(home, { recursive: true, force: true });
  });

  it("two clients refreshing at once redeem the stored token once and share the rotated session", async () => {
    const server = await useTokenServer({ rotate: true, accessTokens: [FRESH_1, FRESH_2] });
    const first = authentication() as DeviceMode;
    const second = authentication() as DeviceMode;

    await Promise.all([first.authenticate(), second.authenticate()]);

    expect(server.redeemed).toEqual(["refresh-0"]);
    expect(first.token).toBe(FRESH_1);
    expect(second.token).toBe(FRESH_1);
    expect(readConfig()).toContain("refresh_token: refresh-1\n");
  });

  it("concurrent calls on one client share a single refresh", async () => {
    const server = await useTokenServer({ rotate: true, accessTokens: [FRESH_1, FRESH_2] });
    const client = authentication() as DeviceMode;

    await Promise.all([client.authenticate(), client.authenticate(), client.authenticate()]);

    expect(server.redeemed).toEqual(["refresh-0"]);
    expect(client.token).toBe(FRESH_1);
  });

  it("a second refresh sends the rotated token, not the original", async () => {
    const server = await useTokenServer({ rotate: true, accessTokens: [EXPIRED_1, EXPIRED_2] });
    const client = authentication() as DeviceMode;

    await client.authenticate();
    await client.authenticate();

    expect(server.redeemed).toEqual(["refresh-0", "refresh-1"]);
    expect(client.token).toBe(EXPIRED_2);
    expect(readConfig()).toContain("refresh_token: refresh-2\n");
  });

  it("writes back only the workspace's tokens, in the CLI's layout", async () => {
    await useTokenServer({ rotate: true, accessTokens: [FRESH_1] });
    const client = authentication() as DeviceMode;

    await client.authenticate();

    expect(readConfig()).toBe(`context:
  workspace: main
workspaces:
- name: other
  credentials:
    apiKey: ""
    access_token: ""
    refresh_token: other-refresh
    expires_in: 0
    device_code: other-device
    client_credentials: ""
  env: prod
- name: main
  credentials:
    apiKey: ""
    access_token: ${FRESH_1}
    refresh_token: refresh-1
    expires_in: 3600
    device_code: device-main
    client_credentials: ""
  env: prod
`);
  });

  it("a client loaded before another process rotated adopts the saved session without redeeming", async () => {
    const server = await useTokenServer({ rotate: true, accessTokens: [FRESH_1, FRESH_2] });
    const early = authentication() as DeviceMode;
    const other = authentication() as DeviceMode;
    await other.authenticate();

    await early.authenticate();

    expect(server.redeemed).toEqual(["refresh-0"]);
    expect(early.token).toBe(FRESH_1);
  });

  it("waits for a lock held by another process and uses the token it saved", async () => {
    const server = await useTokenServer({ rotate: true, accessTokens: [FRESH_2] });
    const client = authentication() as DeviceMode;
    writeFileSync(`${configPath}.lock`, "4242 0 cli\n", { flag: "wx" });

    const refreshing = client.authenticate();
    await new Promise((resolve) => setTimeout(resolve, 300));
    writeConfig(CLI_CONFIG.replace(EXPIRED_0, FRESH_1).replace("refresh-0", "refresh-1"));
    rmSync(`${configPath}.lock`);
    await refreshing;

    expect(server.redeemed).toEqual([]);
    expect(client.token).toBe(FRESH_1);
  });

  it("breaks a lock abandoned for more than 30 seconds", async () => {
    const server = await useTokenServer({ rotate: true, accessTokens: [FRESH_1] });
    const client = authentication() as DeviceMode;
    writeFileSync(`${configPath}.lock`, "4242 0 crashed\n", { flag: "wx" });
    const minuteAgo = new Date(Date.now() - 60_000);
    utimesSync(`${configPath}.lock`, minuteAgo, minuteAgo);

    await client.authenticate();

    expect(server.redeemed).toEqual(["refresh-0"]);
    expect(existsSync(`${configPath}.lock`)).toBe(false);
  });

  it.each([
    { response: "no refresh_token", echoRefreshToken: false },
    { response: "the same refresh_token", echoRefreshToken: true },
  ])("a server that does not rotate ($response): later refreshes resend the original token and the config is untouched", async ({ echoRefreshToken }) => {
    const server = await useTokenServer({ rotate: false, echoRefreshToken, accessTokens: [EXPIRED_1, FRESH_2] });
    const client = authentication() as DeviceMode;

    await client.authenticate();
    await client.authenticate();

    expect(server.redeemed).toEqual(["refresh-0", "refresh-0"]);
    expect(client.token).toBe(FRESH_2);
    expect(readConfig()).toBe(CLI_CONFIG);
  });

  it("a rejected refresh token raises CredentialsError once and is not sent again", async () => {
    const server = await useTokenServer({ rotate: true, accessTokens: [], rejectAll: true });
    const client = authentication() as DeviceMode;

    await expect(client.authenticate()).rejects.toThrow(CredentialsError);
    await expect(client.authenticate()).rejects.toThrow(/bl login/);

    expect(server.redeemed).toEqual(["refresh-0"]);
  });

  it("recovers from a rejected token once `bl login` saves a new one", async () => {
    const server = await useTokenServer({ rotate: true, accessTokens: [FRESH_2, FRESH_1] });
    const client = authentication() as DeviceMode;
    await redeemElsewhere(server, "refresh-0");
    await expect(client.authenticate()).rejects.toThrow(CredentialsError);

    writeConfig(CLI_CONFIG.replace("refresh-0", "refresh-7"));
    await client.authenticate();

    expect(server.redeemed).toEqual(["refresh-0", "refresh-0", "refresh-7"]);
    expect(client.token).toBe(FRESH_1);
    expect(readConfig()).toContain("refresh_token: refresh-8\n");
  });

  it("credentials passed in memory rotate without writing the config", async () => {
    const server = await useTokenServer({ rotate: true, accessTokens: [EXPIRED_1, EXPIRED_2] });
    const client = new DeviceMode({ refresh_token: "refresh-0", device_code: "device-main", workspace: "main" });

    await client.authenticate();
    await client.authenticate();

    expect(server.redeemed).toEqual(["refresh-0", "refresh-1"]);
    expect(readConfig()).toBe(CLI_CONFIG);
  });

  it("abandons a token request that stalls and retries it once with the same token", async () => {
    deviceModeTiming.requestTimeoutMs = 400;
    const server = await useTokenServer({ rotate: true, accessTokens: [FRESH_1], graceMs: 30_000, failFirst: "hang" });
    const client = authentication() as DeviceMode;

    await client.authenticate();

    expect(server.redeemed).toEqual(["refresh-0", "refresh-0"]);
    expect(client.token).toBe(FRESH_1);
    expect(readConfig()).toContain("refresh_token: refresh-1\n");
  });

  it("retries once after a 5xx from a server that consumed the token, and saves the successor", async () => {
    const server = await useTokenServer({ rotate: true, accessTokens: [FRESH_1], graceMs: 30_000, failFirst: 502 });
    const client = authentication() as DeviceMode;

    await client.authenticate();

    expect(server.redeemed).toEqual(["refresh-0", "refresh-0"]);
    expect(client.token).toBe(FRESH_1);
    expect(readConfig()).toContain("refresh_token: refresh-1\n");
  });

  it("gives up after a second 5xx instead of retrying in a loop", async () => {
    const server = await useTokenServer({ rotate: true, accessTokens: [], failAll: true });
    const client = authentication() as DeviceMode;

    const error = await client.authenticate().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(CredentialsError);
    expect(server.redeemed).toEqual(["refresh-0", "refresh-0"]);
    expect(readConfig()).toBe(CLI_CONFIG);
  });

  it("reads an empty config again until the writer finishes, then uses what it saved", async () => {
    const server = await useTokenServer({ rotate: true, accessTokens: [FRESH_2] });
    const client = authentication() as DeviceMode;
    writeConfig("");
    const path = configPath;
    const finished = new Promise<void>((resolve) => setTimeout(() => {
      writeFileSync(path, CLI_CONFIG.replace(EXPIRED_0, FRESH_1).replace("refresh-0", "refresh-1"));
      resolve();
    }, 150));

    await client.authenticate();
    await finished;

    expect(server.redeemed).toEqual([]);
    expect(client.token).toBe(FRESH_1);
  });

  it("fails without redeeming when the config stays unparsable", async () => {
    const server = await useTokenServer({ rotate: true, accessTokens: [FRESH_1] });
    const client = authentication() as DeviceMode;
    const torn = "workspaces:\n- name: main\n  credentials: {refresh_token: refr";
    writeConfig(torn);

    await expect(client.authenticate()).rejects.toThrow(/Cannot read the Blaxel config file/);

    expect(server.redeemed).toEqual([]);
    expect(readConfig()).toBe(torn);
  });

  it("does not overwrite a login saved while its token request was in flight, and adopts it next", async () => {
    let loggedIn = false;
    const server = await useTokenServer({
      rotate: true,
      accessTokens: [EXPIRED_1, EXPIRED_2],
      onRedeem: () => {
        if (loggedIn) return;
        loggedIn = true;
        // A writer that skips the lock, such as an older CLI running `bl login`.
        writeConfig(CLI_CONFIG.replace("refresh-0", "refresh-7"));
      },
    });
    const client = authentication() as DeviceMode;

    await client.authenticate();
    const afterFirst = readConfig();
    await client.authenticate();

    expect(afterFirst).toBe(CLI_CONFIG.replace("refresh-0", "refresh-7"));
    expect(server.redeemed).toEqual(["refresh-0", "refresh-7"]);
    expect(readConfig()).toContain("refresh_token: refresh-8\n");
  });

  it.skipIf(process.getuid?.() === 0)("refreshes in memory when the config directory is read-only", async () => {
    const server = await useTokenServer({ rotate: true, accessTokens: [EXPIRED_1, EXPIRED_2] });
    const client = authentication() as DeviceMode;
    chmodSync(join(home, ".blaxel"), 0o500);

    await client.authenticate();
    await client.authenticate();

    expect(server.redeemed).toEqual(["refresh-0", "refresh-1"]);
    expect(client.token).toBe(EXPIRED_2);
    expect(readConfig()).toBe(CLI_CONFIG);
  });
});

/** Redeem a token outside the SDK, as a client that never saved the result would. */
async function redeemElsewhere(server: TokenServer, refreshToken: string) {
  await fetch(`${server.url}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ grant_type: "refresh_token", refresh_token: refreshToken }),
  });
}
