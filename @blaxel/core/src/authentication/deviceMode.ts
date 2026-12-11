import { jwtDecode } from "jwt-decode";
import { oauthToken } from "../client/authentication.js";
import { env } from "../common/env.js";
import { CredentialsError } from "../common/errors.js";
import { ConfigStore, readStoredCredentials, withConfigLock, writeStoredTokens } from "./configStore.js";
import { CredentialsType } from "./types.js";

/**
 * Token request limits. A request must end well before another process treats
 * the config lock as stale (30s), even with its one retry. Tests shorten these.
 */
export const deviceModeTiming = {
  requestTimeoutMs: 10_000,
  retryDelayMs: 250,
};

function timeoutSignal(ms: number): AbortSignal | undefined {
  // AbortSignal.timeout is missing on old runtimes (Node < 16.14); go without a timeout there.
  if (typeof AbortSignal === "undefined" || typeof AbortSignal.timeout !== "function") return undefined;
  return AbortSignal.timeout(ms);
}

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
      // Throws if the file stays unreadable: never fall back to an older token.
      const saved = await readStoredCredentials(store);
      const fileToken = saved?.refresh_token || "";
      if (fileToken && fileToken !== this.storedRefreshToken) {
        this.refreshToken = fileToken;
        this.storedRefreshToken = fileToken;
        if (saved?.access_token && !tokenNeedsRefresh(saved.access_token)) {
          this.accessToken = saved.access_token;
          return;
        }
      }
      const sent = this.refreshToken;
      await this.redeem();
      if (saved && this.refreshToken !== sent) {
        const tokens = { refresh_token: this.refreshToken, access_token: this.accessToken };
        if (writeStoredTokens(store, fileToken, tokens)) this.storedRefreshToken = this.refreshToken;
      }
    });
  }

  private async redeem() {
    if (!this.refreshToken || this.refreshToken === this.rejectedRefreshToken) {
      throw this.sessionExpired();
    }
    const response = await this.requestToken();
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

  /**
   * One retry, with the same token, after a network error, timeout or 5xx: the
   * server may have consumed the token, and within its grace window it returns
   * the same successor. Without the retry, the next refresh would reuse a
   * spent token after the window, and the server would revoke the session.
   */
  private async requestToken() {
    const send = () =>
      oauthToken({
        body: {
          grant_type: "refresh_token",
          device_code: this.deviceCode,
          refresh_token: this.refreshToken,
        },
        signal: timeoutSignal(deviceModeTiming.requestTimeoutMs),
      });
    try {
      const response = await send();
      if ((response.response?.status ?? 0) < 500) return response;
    } catch {
      // network error or timeout: retried below
    }
    await new Promise((resolve) => setTimeout(resolve, deviceModeTiming.retryDelayMs));
    return send();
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
