/**
 * Devbox snapshot POC, step 1 of 2: build (or rebuild) one snapshot per configuration.
 *
 * The problem: an agent (a Devin-like tool) that starts every task by creating
 * a sandbox and running `git clone` pays the full clone on every task.
 *
 * The idea, as drawn on the whiteboard:
 *
 *        Git
 *         ^  git clone (once, here)
 *         |
 *   [Eph]-[Sandbox 8 GB]          <- this script
 *         |
 *         v
 *     [Snapshot] ---> Fork        <- use-snapshot.ts, once per task:
 *                ---> Fork           each fork only runs `git pull`
 *                ---> Fork
 *
 * - The repos are cloned onto an EPHEMERAL VOLUME mounted at /workspace, not
 *   onto the sandbox's root filesystem. The volume is disk-backed, so the
 *   sandbox does not need memory sized for the repos.
 * - The snapshot captures the sandbox AND its ephemeral volume. Every fork of
 *   the snapshot gets its own ephemeral volume, restored with the repos on it.
 * - The script also writes /workspace/refresh.sh and /workspace/repos.txt. A fork
 *   only runs /workspace/refresh.sh: it reads the repo list from the volume, so
 *   whoever creates the fork never needs to know which repos the config holds.
 * - Run this script on a schedule (every X days, from a cron job). Each run
 *   builds a fresh snapshot, then deletes the older snapshots of the same config,
 *   so `git pull` in a fork only has a few days of commits to fetch.
 *
 * Snapshot registry: the IDs of the snapshots this script builds are kept in a
 * JSON file (`{ "<config>": ["<snapshot id>", ...] }`, oldest first). Both
 * scripts trust only the IDs in it, never a snapshot name: a name is unique only
 * among the snapshots of one sandbox, so anyone in the workspace can reuse it.
 * In production, keep these IDs in your own database instead of a local file.
 *
 * Requires: BL_WORKSPACE, BL_API_KEY (or a `bl login` config), and the mk3.1
 * generation on the workspace (snapshots and ephemeral volumes need it).
 *
 * Run:
 *   cd @blaxel/core && npm run build && cd ../..
 *   npx tsx tests/manual/devbox-snapshot/create-snapshot.ts
 *
 * Env vars:
 *   CONFIG     build only this configuration (default: all of them)
 *   GIT_TOKEN  token for private repos (optional). It is passed to the clone
 *              process only, and is never written into the snapshot.
 *   BL_REGION  region of the builder sandbox; snapshots and forks stay in it
 *   REGISTRY   path of the snapshot registry (default: ~/.blaxel/devbox-snapshots.json)
 */

// Disable H2 to work around PM-2160 (h2 stream unref -> event loop exits mid-await).
// Must be set BEFORE importing @blaxel/core.
process.env.BL_DISABLE_H2 = process.env.BL_DISABLE_H2 ?? "1"

import { SandboxInstance, Snapshot } from "@blaxel/core"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

// ---------------------------------------------------------------------------
// Configurations: each one is a set of repos that tasks need together, and
// becomes its own snapshot. The customer adds one entry per "kind of task".
// ---------------------------------------------------------------------------

type Repo = {
  url: string
  /** Branch to clone and later pull. */
  branch: string
  /** Folder under /workspace. */
  dir: string
}

type DevboxConfig = {
  /** Also the snapshot name, and the registry key use-snapshot.ts looks the snapshot ID up by. */
  name: string
  repos: Repo[]
  /** Size of the ephemeral volume holding the clones. Leave room for build outputs. */
  volumeSizeMb: number
  /**
   * Memory of the sandbox, in MB. A fork cannot change it: every sandbox
   * created from the snapshot runs with this amount. Size it for the agent's
   * work, not for the repos, which are on the volume.
   */
  memoryMb: number
}

// Large open-source repos, so the clone a task saves is a realistic one
// (full history, several GB on disk), not a few MB.
const CONFIGS: DevboxConfig[] = [
  {
    name: "devbox-kubernetes",
    repos: [
      { url: "https://github.com/kubernetes/kubernetes.git", branch: "master", dir: "kubernetes" },
      { url: "https://github.com/kubernetes/website.git", branch: "main", dir: "website" },
    ],
    volumeSizeMb: 10240,
    memoryMb: 8192,
  },
  {
    name: "devbox-frontend",
    repos: [
      { url: "https://github.com/microsoft/vscode.git", branch: "main", dir: "vscode" },
      { url: "https://github.com/facebook/react.git", branch: "main", dir: "react" },
    ],
    volumeSizeMb: 10240,
    memoryMb: 8192,
  },
]

const IMAGE = "blaxel/base-image:latest"
const WORKSPACE = "/workspace"
const LABELS = { env: "manual-test", "created-by": "devbox-snapshot" }
const REGISTRY = process.env.REGISTRY || join(homedir(), ".blaxel", "devbox-snapshots.json")

type Registry = Record<string, string[]>

function readRegistry(): Registry {
  return existsSync(REGISTRY) ? (JSON.parse(readFileSync(REGISTRY, "utf8")) as Registry) : {}
}

/**
 * Apply a change to one configuration's list of IDs. The file is read again
 * just before the write, so two configurations built in parallel keep each
 * other's entries. (Two runs of the SAME configuration at once would still
 * race: run one scheduler per configuration, or use a database.)
 */
function updateRegistry(config: string, change: (ids: string[]) => string[]) {
  const registry = readRegistry()
  registry[config] = change(registry[config] ?? [])
  mkdirSync(dirname(REGISTRY), { recursive: true })
  writeFileSync(REGISTRY, JSON.stringify(registry, null, 2) + "\n")
}

// ---------------------------------------------------------------------------
// refresh.sh: the one script that both clones (here) and pulls (in the forks).
// It is written onto the ephemeral volume, so it travels inside the snapshot.
// ---------------------------------------------------------------------------

const REFRESH_SH = `#!/bin/sh
# Bring every repo listed in repos.txt up to date:
# - missing folder  -> git clone (first build of the snapshot)
# - existing folder -> fetch + reset to the remote branch (in a fresh fork)
# A fork starts with no local changes, so resetting to the remote is safe.
set -eu
WORKSPACE="$(cd "$(dirname "$0")" && pwd)"

# Private repos: GIT_TOKEN comes from the environment of this one process.
# Git reads the credential helper from env vars, so nothing is written to disk
# (and nothing ends up in the snapshot).
if [ -n "\${GIT_TOKEN:-}" ]; then
  export GIT_CONFIG_COUNT=1
  export GIT_CONFIG_KEY_0=credential.helper
  export GIT_CONFIG_VALUE_0='!f() { echo username=x-access-token; echo "password=$GIT_TOKEN"; }; f'
fi

# One repo per line: <url> <branch> <dir>
while read -r url branch dir; do
  [ -z "$url" ] && continue
  target="$WORKSPACE/$dir"
  if [ -d "$target/.git" ]; then
    echo "pull  $dir ($branch)"
    git -C "$target" fetch --quiet origin "$branch"
    git -C "$target" reset --quiet --hard FETCH_HEAD
  else
    echo "clone $dir ($branch)"
    git clone --quiet --branch "$branch" "$url" "$target"
  fi
done < "$WORKSPACE/repos.txt"
`

// ---------------------------------------------------------------------------

function log(msg: string) {
  console.log(`[create-snapshot] ${msg}`)
}

function uniqueName(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Run a command in the sandbox and return its output.
 *
 * A clone of a large repo takes minutes: longer than one HTTP request may stay
 * open through the edge gateway (it answers 504). So the command is started in
 * the background, and the script polls until it ends.
 */
async function run(sandbox: SandboxInstance, command: string, env?: Record<string, string>): Promise<string> {
  const name = uniqueName("cmd")
  await sandbox.process.exec({ name, command, env, waitForCompletion: false, timeout: 1800 })
  const result = await sandbox.process.wait(name, { maxWait: 1800 * 1000, interval: 2000 })
  const logs = (await sandbox.process.logs(name)).trim()
  if (result.exitCode !== 0) {
    throw new Error(`"${command}" failed (exit ${result.exitCode}):\n${logs}`)
  }
  return logs
}

async function buildSnapshot(config: DevboxConfig): Promise<void> {
  const builderName = uniqueName("devbox-builder")
  log(`[${config.name}] creating the builder sandbox (${config.memoryMb} MB RAM, ${config.volumeSizeMb} MB ephemeral volume)`)

  // 1. The builder sandbox, with the ephemeral volume the repos are cloned onto.
  const createStart = Date.now()
  const builder = await SandboxInstance.create({
    name: builderName,
    image: IMAGE,
    memory: config.memoryMb,
    labels: LABELS,
    volumes: [{ name: "workspace", mountPath: WORKSPACE, type: "ephemeral", sizeMb: config.volumeSizeMb }],
  })
  const createSeconds = (Date.now() - createStart) / 1000

  try {
    // 2. Tools the forks need. They live on the root filesystem, which the
    //    snapshot captures too, so the forks get git without installing it.
    await run(builder, "apk add --no-cache git >/dev/null")

    // 3. The repo list and refresh.sh, on the volume.
    const reposTxt = config.repos.map((r) => `${r.url} ${r.branch} ${r.dir}`).join("\n") + "\n"
    await builder.fs.write(`${WORKSPACE}/repos.txt`, reposTxt)
    await builder.fs.write(`${WORKSPACE}/refresh.sh`, REFRESH_SH)
    await run(builder, `chmod +x ${WORKSPACE}/refresh.sh`)

    // 4. The cold clone. Sandbox creation + this clone is what every task pays
    //    today (the old path), measured to compare with the fork + pull of
    //    use-snapshot.ts. The git install above is left out: a real image would
    //    ship git.
    const cloneStart = Date.now()
    const env = process.env.GIT_TOKEN ? { GIT_TOKEN: process.env.GIT_TOKEN } : undefined
    log(`[${config.name}] cloning ${config.repos.length} repo(s)\n${await run(builder, `${WORKSPACE}/refresh.sh`, env)}`)
    const cloneSeconds = (Date.now() - cloneStart) / 1000
    log(`[${config.name}] OLD PATH: sandbox create ${createSeconds.toFixed(1)} s + git clone ${cloneSeconds.toFixed(1)} s = ${(createSeconds + cloneSeconds).toFixed(1)} s`)
    log(`[${config.name}] volume usage: ${await run(builder, `du -sh ${WORKSPACE} | cut -f1`)}`)

    // 5. Snapshot the sandbox and its volume, and wait until it is ready:
    //    only a ready snapshot can be forked.
    const snapshotStart = Date.now()
    const created = await builder.snapshots.create(config.name)
    const snapshotId = created.id
    log(`[${config.name}] snapshot ${snapshotId} created, waiting for it to be ready`)
    for (let i = 0; ; i++) {
      const snapshot = await Snapshot.get(snapshotId)
      if (snapshot.status === "ready") break
      if (snapshot.status === "failed") throw new Error(`snapshot ${snapshotId} failed`)
      if (i > 2400) throw new Error(`snapshot ${snapshotId} still ${snapshot.status} after 20 min`)
      await sleep(500)
    }
    log(`[${config.name}] snapshot ${snapshotId} is ready (took ${((Date.now() - snapshotStart) / 1000).toFixed(1)} s)`)

    // 6. Publish: add the new ID to the registry. use-snapshot.ts forks the
    //    last ID of the list.
    updateRegistry(config.name, (ids) => [...ids, snapshotId])

    // 7. Rotate: delete the snapshots this script registered for the config
    //    before this one. Snapshots it did not build are never touched.
    //    Sandboxes already forked from them keep running: a fork does not
    //    depend on its snapshot. An ID whose delete fails stays registered, so
    //    the next run tries again.
    const registered = readRegistry()[config.name] ?? []
    const older = registered.slice(0, registered.indexOf(snapshotId))
    const deleted = new Set<string>()
    for (const id of older) {
      try {
        await Snapshot.delete(id)
        deleted.add(id)
        log(`[${config.name}] deleted older snapshot ${id}`)
      } catch (e) {
        log(`[${config.name}] could not delete older snapshot ${id}, will retry next run: ${(e as Error).message}`)
      }
    }
    updateRegistry(config.name, (ids) => ids.filter((id) => !deleted.has(id)))
  } finally {
    // 8. The builder is not needed any more: the snapshot outlives it.
    try {
      await SandboxInstance.delete(builderName)
      log(`[${config.name}] deleted the builder sandbox`)
    } catch (e) {
      log(`[${config.name}] failed to delete the builder sandbox (label created-by=devbox-snapshot): ${(e as Error).message}`)
    }
  }
}

async function main() {
  const only = process.env.CONFIG
  const configs = only ? CONFIGS.filter((c) => c.name === only) : CONFIGS
  // JSON.stringify quotes the value and escapes any line break in it.
  if (configs.length === 0) throw new Error(`no configuration named ${JSON.stringify(only)}; known: ${CONFIGS.map((c) => c.name).join(", ")}`)

  // Configurations are independent: build them in parallel. allSettled, not
  // all: when one build fails, the others still run to the end, cleanup
  // included, before the script exits.
  const results = await Promise.allSettled(configs.map(buildSnapshot))
  const failed = results.flatMap((r, i) => (r.status === "rejected" ? [{ config: configs[i].name, error: r.reason as unknown }] : []))
  for (const f of failed) console.error(`[create-snapshot] [${f.config}] failed:`, f.error)
  if (failed.length > 0) process.exit(1)
  log(`done, registry: ${REGISTRY}. Start a task sandbox with: npx tsx tests/manual/devbox-snapshot/use-snapshot.ts`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
