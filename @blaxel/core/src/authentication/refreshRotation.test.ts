import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CredentialsError } from "../common/errors.js";
import { DeviceMode } from "./deviceMode.js";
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
 * invalid_grant. Access tokens are handed out from `accessTokens` in order.
 */
async function startTokenServer(options: {
  rotate: boolean;
  accessTokens: string[];
  rejectAll?: boolean;
}): Promise<TokenServer> {
  const redeemed: string[] = [];
  const used = new Set<string>();
  let issued = 0;
  const server: Server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const grant = JSON.parse(body) as { refresh_token: string };
      redeemed.push(grant.refresh_token);
      // Hold the response so concurrent callers overlap.
      setTimeout(() => {
        response.setHeader("Content-Type", "application/json");
        if (options.rejectAll || used.has(grant.refresh_token)) {
          response.statusCode = 400;
          response.end(JSON.stringify({ error: "invalid_grant" }));
          return;
        }
        const access_token = options.accessTokens[issued++];
        if (!options.rotate) {
          response.end(JSON.stringify({ access_token, token_type: "Bearer", expires_in: 3600 }));
          return;
        }
        used.add(grant.refresh_token);
        const next = Number(grant.refresh_token.split("-").pop()) + 1;
        response.end(JSON.stringify({
          access_token,
          refresh_token: `refresh-${next}`,
          token_type: "Bearer",
          expires_in: 3600,
        }));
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

  it("keeps working against a server that never rotates and leaves the config untouched", async () => {
    const server = await useTokenServer({ rotate: false, accessTokens: [EXPIRED_1, FRESH_2] });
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
});

/** Redeem a token outside the SDK, as a client that never saved the result would. */
async function redeemElsewhere(server: TokenServer, refreshToken: string) {
  await fetch(`${server.url}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ grant_type: "refresh_token", refresh_token: refreshToken }),
  });
}
