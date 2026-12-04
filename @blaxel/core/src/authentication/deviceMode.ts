import { jwtDecode } from "jwt-decode";
import { oauthToken } from "../client/authentication.js";
import { env } from "../common/env.js";
import { CredentialsError } from "../common/errors.js";
import { ConfigStore, readStoredCredentials, withConfigLock, writeStoredTokens } from "./configStore.js";
import { CredentialsType } from "./types.js";

function tokenNeedsRefresh(accessToken: string): boolean {
  if (!accessToken) return true;
  try {
    const { exp, iat } = jwtDecode(accessToken);
    if (!exp || !iat) return true;
    const diff = exp * 1000 - Date.now();
    const lifetime = (exp - iat) * 1000;
    return diff / lifetime < 0.5;
  } catch {
    return true;
  }
}

export class DeviceMode {
  private refreshToken: string;
  private deviceCode: string;
  private accessToken: string;
  private credentials: CredentialsType;
  private currentPromise: Promise<void> | null;
  private store: ConfigStore | null;
  // The refresh token the server refused; never sent again.
  private rejectedRefreshToken: string | null = null;
  // The refresh token last seen in the config file. A different value there
  // means another process rotated it; the same value may be older than ours.
  private storedRefreshToken: string;

  /**
   * `store` is the config file entry the credentials were read from. With it,
   * a rotated refresh token is shared with the CLI and other SDK processes;
   * without it (credentials passed in memory) the rotation stays in memory.
   */
  constructor(credentials: CredentialsType, store: ConfigStore | null = null) {
    this.refreshToken = credentials.refresh_token || "";
    this.deviceCode = credentials.device_code || "";
    this.accessToken = credentials.access_token || "";
    this.credentials = credentials;
    this.currentPromise = null;
    this.store = store;
    this.storedRefreshToken = this.refreshToken;
  }

  get workspace() {
    return this.credentials.workspace || env.BL_WORKSPACE || "";
  }

  needRefresh() {
    if (this.currentPromise) return false;
    return tokenNeedsRefresh(this.accessToken);
  }

  /**
   * Device mode is a developer's `bl login` session, not a workload, so it is
   * never suspended with a stale clock. Kept a no-op: resetting currentPromise
   * here could redeem the refresh token twice.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  invalidate(_rejectedToken?: string): void {}

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  accepted(_acceptedToken?: string): void {}

  async authenticate() {
    if (this.currentPromise) return this.currentPromise;
    if (!this.needRefresh()) return Promise.resolve();
    this.currentPromise = this.process().finally(() => {
      this.currentPromise = null;
    });
    return this.currentPromise;
  }

  async process() {
    const store = this.store;
    if (!store) {
      await this.redeem();
      return;
    }
    // Another process (the CLI, the MCP bridge, another SDK) may have rotated
    // the shared token already: take its result instead of redeeming ours.
    await withConfigLock(store, async () => {
      const saved = readStoredCredentials(store);
      if (saved?.refresh_token && saved.refresh_token !== this.storedRefreshToken) {
        this.refreshToken = saved.refresh_token;
        this.storedRefreshToken = saved.refresh_token;
        if (saved.access_token && !tokenNeedsRefresh(saved.access_token)) {
          this.accessToken = saved.access_token;
          return;
        }
      }
      const sent = this.refreshToken;
      await this.redeem();
      if (this.refreshToken !== sent) {
        const tokens = { refresh_token: this.refreshToken, access_token: this.accessToken };
        if (writeStoredTokens(store, tokens)) this.storedRefreshToken = this.refreshToken;
      }
    });
  }

  private async redeem() {
    if (!this.refreshToken || this.refreshToken === this.rejectedRefreshToken) {
      throw this.sessionExpired();
    }
    const response = await oauthToken({
      body: {
        grant_type: "refresh_token",
        device_code: this.deviceCode,
        refresh_token: this.refreshToken,
      },
    });
    if (response.error) {
      const code = response.error.error;
      if (response.response?.status === 400 || code === "invalid_grant") {
        this.rejectedRefreshToken = this.refreshToken;
        throw this.sessionExpired();
      }
      throw new Error(code || `token refresh failed with HTTP ${response.response?.status}`);
    }
    this.accessToken = response.data?.access_token || "";
    // Servers that rotate return a new refresh token; older ones return none.
    const rotated = response.data?.refresh_token;
    if (rotated && rotated !== this.refreshToken) {
      this.refreshToken = rotated;
    }
  }

  private sessionExpired() {
    return new CredentialsError(
      "Blaxel session expired or was revoked. Run `bl login` to authenticate again."
    );
  }

  get authorization() {
    return `Bearer ${this.accessToken}`;
  }

  get token() {
    return this.accessToken;
  }
}
