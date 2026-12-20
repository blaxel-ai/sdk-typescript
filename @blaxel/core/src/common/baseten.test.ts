import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { authentication } from "../authentication/index.js";
import { getWorkspace } from "../client/sdk.gen.js";
import { initialize } from "./autoload.js";
import { settings } from "./settings.js";

const jwt = (iat: number, exp: number) =>
  "e30." + Buffer.from(JSON.stringify({ iat, exp })).toString("base64url") + ".sig";

// The Baseten token stored by `bl login` reaches the Blaxel API over HTTP only
// with the user's own login, and survives a refresh of the bl access token.
describe("Baseten access token", () => {
  const ENV = ["HOME", "BL_API_URL", "BL_API_KEY", "BL_CLIENT_CREDENTIALS", "BL_WORKSPACE", "BL_ENV", "BL_BASETEN_ACCESS_TOKEN"];
  let saved: Record<string, string | undefined>;
  let server: Server;
  let apiURL: string;
  let home: string | undefined;
  const requests: { path: string; headers: IncomingHttpHeaders }[] = [];
  const previousConfig = { ...settings.config };
  const previousCredentials = settings.credentials;

  beforeEach(async () => {
    saved = Object.fromEntries(ENV.map((key) => [key, process.env[key]]));
    for (const key of ENV) delete process.env[key];
    requests.length = 0;
    server = createServer((request, response) => {
      requests.push({ path: request.url!, headers: request.headers });
      const now = Math.floor(Date.now() / 1000);
      const body = request.url === "/oauth/token"
        ? { access_token: jwt(now, now + 3600), expires_in: 3600, token_type: "Bearer" }
        : { name: "main" };
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify(body));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP server");
    apiURL = `http://127.0.0.1:${address.port}`;
    process.env.BL_API_URL = apiURL;
    initialize({ disableH2: true });
    const { client } = await import("../client/client.gen.js");
    client.setConfig({ baseUrl: apiURL, fetch });
  });

  afterEach(async () => {
    for (const key of ENV) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    settings.config = previousConfig;
    settings.credentials = previousCredentials;
    if (home) rmSync(home, { recursive: true, force: true });
    home = undefined;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });

  // Writes a bl login to ~/.blaxel/config.yaml in a temporary home and loads it.
  function login(credentials: string) {
    home = mkdtempSync(join(tmpdir(), "blaxel-home-"));
    mkdirSync(join(home, ".blaxel"));
    writeFileSync(
      join(home, ".blaxel", "config.yaml"),
      `context:\n  workspace: main\nworkspaces:\n- name: main\n  credentials:\n${credentials}`
    );
    process.env.HOME = home;
    settings.credentials = authentication();
  }

  const userLogin = (accessToken: string) =>
    `    access_token: ${accessToken}\n    refresh_token: refresh\n    device_code: device\n    baseten_access_token: baseten-1\n`;
  const now = () => Math.floor(Date.now() / 1000);

  it("sends the stored token to the Blaxel API only", async () => {
    login(userLogin(jwt(now(), now() + 3600)));
    await getWorkspace({ path: { workspaceName: "main" } });
    await getWorkspace({ path: { workspaceName: "main" }, baseUrl: apiURL.replace("127.0.0.1", "localhost") });
    expect(requests.map((r) => [r.path, r.headers["x-baseten-authorization"]])).toEqual([
      ["/workspaces/main", "Bearer baseten-1"],
      ["/workspaces/main", undefined],
    ]);
  });

  it("keeps the token after refreshing the bl access token", async () => {
    login(userLogin(jwt(now() - 3500, now() + 100)));
    await getWorkspace({ path: { workspaceName: "main" } });
    expect(requests.map((r) => r.path)).toEqual(["/oauth/token", "/workspaces/main"]);
    expect(requests[1].headers["x-baseten-authorization"]).toBe("Bearer baseten-1");
  });

  it("lets BL_BASETEN_ACCESS_TOKEN override the stored token", async () => {
    login(userLogin(jwt(now(), now() + 3600)));
    process.env.BL_BASETEN_ACCESS_TOKEN = "baseten-env";
    await getWorkspace({ path: { workspaceName: "main" } });
    expect(requests[0].headers["x-baseten-authorization"]).toBe("Bearer baseten-env");
  });

  it("never sends it with an API key", async () => {
    login(`    apiKey: bl_key\n    baseten_access_token: baseten-1\n`);
    process.env.BL_BASETEN_ACCESS_TOKEN = "baseten-env";
    await getWorkspace({ path: { workspaceName: "main" } });
    expect(requests[0].headers["authorization"]).toBe("Bearer bl_key");
    expect(requests[0].headers["x-baseten-authorization"]).toBeUndefined();
  });
});
