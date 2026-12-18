
import yaml from 'yaml';
import { env } from "../common/env.js";
import { fs } from "../common/node.js";
import { ApiKey } from "./apikey.js";
import { ClientCredentials } from "./clientcredentials.js";
import { ConfigStore, defaultConfigPath } from "./configStore.js";
import { Credentials, MissingCredentials } from "./credentials.js";
import { DeviceMode } from "./deviceMode.js";
import { CredentialsType } from "./types.js";

type ResolvedCredentials = { credentials: CredentialsType; store: ConfigStore | null };

function getCredentials(): ResolvedCredentials | null {
  if (env.BL_API_KEY) {
    return {
      credentials: { apiKey: env.BL_API_KEY, workspace: env.BL_WORKSPACE },
      store: null,
    };
  }
  if (env.BL_CLIENT_CREDENTIALS) {
    return {
      credentials: { clientCredentials: env.BL_CLIENT_CREDENTIALS, workspace: env.BL_WORKSPACE },
      store: null,
    };
  }

  const configPath = defaultConfigPath();
  if (configPath === null || fs === null) {
    return null;
  }
  try {
    const config = fs.readFileSync(configPath, "utf8");
    type AuthWorkspace = {
      name: string;
      env?: string;
      credentials: CredentialsType;
    };
    type AuthConfig = {
      context: {
        workspace: string;
      };
      workspaces: AuthWorkspace[];
    };

    const configJson = yaml.parse(config) as AuthConfig;
    const workspaceName = env.BL_WORKSPACE || configJson.context.workspace;
    const workspace = configJson.workspaces.find(
      (wk: AuthWorkspace) => wk.name === workspaceName
    );

    // Set BL_ENV from config.yaml workspace if not already set via env vars
    if (!env.BL_ENV && workspace?.env) {
      process.env.BL_ENV = workspace.env;
    }

    if (!workspace?.credentials) {
      return null;
    }

    workspace.credentials.workspace = workspaceName;
    return {
      credentials: workspace.credentials,
      store: { path: configPath, workspace: workspaceName },
    };
  } catch {
    // If any error (e.g., running in browser), just return null
    return null;
  }
}

export function authentication() {
  const resolved = getCredentials();
  if (!resolved) {
    // Never silently fall back to empty headers: a marker that triggers a
    // clear CredentialsError when an authenticated request is attempted.
    return new MissingCredentials();
  }
  const { credentials, store } = resolved;

  if (credentials.apiKey) {
    return new ApiKey(credentials);
  }
  if (credentials.clientCredentials) {
    return new ClientCredentials(credentials);
  }
  if (credentials.device_code) {
    return new DeviceMode(credentials, store);
  }
  return new Credentials();
}
