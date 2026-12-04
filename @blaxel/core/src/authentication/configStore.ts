import yaml from "yaml";
import { fs, os, path } from "../common/node.js";
import { CredentialsType } from "./types.js";

/**
 * The `~/.blaxel/config.yaml` entry a set of device-mode credentials came
 * from. The CLI, the MCP bridge and every SDK share the refresh token stored
 * there, so a rotated token must be written back for the others to keep
 * working. Only available in Node; browser and edge runtimes get `null`.
 */
export type ConfigStore = {
  path: string;
  workspace: string;
};

// Lock protocol shared with the CLI and the Go/Python SDKs: an O_EXCL lock
// file next to the config, removed on release, considered abandoned past STALE.
const LOCK_TIMEOUT_MS = 10_000;
const LOCK_STALE_MS = 30_000;
const LOCK_POLL_MS = 50;

export function defaultConfigPath(): string | null {
  if (fs === null || os === null || path === null) return null;
  return path.join(os.homedir(), ".blaxel", "config.yaml");
}

/** Credentials stored for `workspace`, or null if the file or entry is gone. */
export function readStoredCredentials(store: ConfigStore): CredentialsType | null {
  if (fs === null) return null;
  try {
    const parsed = yaml.parse(fs.readFileSync(store.path, "utf8")) as {
      workspaces?: { name: string; credentials?: CredentialsType }[];
    };
    const entry = parsed?.workspaces?.find((w) => w.name === store.workspace);
    return entry?.credentials ?? null;
  } catch {
    return null;
  }
}

/**
 * Replace the workspace's tokens in the config and leave every other field as
 * the CLI wrote it. Written to a temp file and renamed over the original, so
 * a concurrent reader sees either the old or the new file, never a torn one.
 */
export function writeStoredTokens(
  store: ConfigStore,
  tokens: { refresh_token: string; access_token: string }
): boolean {
  if (fs === null || path === null) return false;
  let tmp: string | null = null;
  try {
    const target = fs.realpathSync(store.path);
    const doc = yaml.parseDocument(fs.readFileSync(target, "utf8"));
    const workspaces = doc.get("workspaces");
    if (!yaml.isSeq(workspaces)) return false;
    const index = workspaces.items.findIndex(
      (item) => yaml.isMap(item) && item.get("name") === store.workspace
    );
    if (index < 0) return false;
    doc.setIn(["workspaces", index, "credentials", "refresh_token"], tokens.refresh_token);
    doc.setIn(["workspaces", index, "credentials", "access_token"], tokens.access_token);
    // Same layout as the CLI's gopkg.in/yaml.v2 output: unindented sequences, no folding.
    const content = doc.toString({ indentSeq: false, lineWidth: 0 });

    const mode = fs.statSync(target).mode & 0o777;
    tmp = `${target}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    fs.writeFileSync(tmp, content, { mode: mode || 0o600, flag: "wx" });
    fs.renameSync(tmp, target);
    tmp = null;
    return true;
  } catch {
    return false;
  } finally {
    if (tmp !== null) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // already gone
      }
    }
  }
}

/**
 * Run `fn` while holding `<config>.lock`. If the lock cannot be taken in time
 * (or at all, e.g. a read-only directory), `fn` still runs: the caller re-reads
 * the config first and the server's grace window covers a concurrent redemption.
 */
export async function withConfigLock<T>(store: ConfigStore, fn: () => Promise<T>): Promise<T> {
  const lockPath = `${store.path}.lock`;
  const owner = await acquireLock(lockPath);
  try {
    return await fn();
  } finally {
    if (owner !== null) releaseLock(lockPath, owner);
  }
}

async function acquireLock(lockPath: string): Promise<string | null> {
  if (fs === null) return null;
  const owner = `${process.pid} ${Date.now()} ${Math.random().toString(36).slice(2)}\n`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      fs.writeFileSync(lockPath, owner, { flag: "wx", mode: 0o600 });
      return owner;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return null;
    }
    try {
      if (Date.now() - fs.statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
        fs.unlinkSync(lockPath);
        continue;
      }
    } catch {
      continue; // released between our attempts
    }
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
  }
}

function releaseLock(lockPath: string, owner: string) {
  if (fs === null) return;
  try {
    // A holder that outlived STALE may have lost the lock to another process.
    if (fs.readFileSync(lockPath, "utf8") === owner) fs.unlinkSync(lockPath);
  } catch {
    // already removed
  }
}
