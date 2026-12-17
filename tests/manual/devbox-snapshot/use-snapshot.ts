/**
 * Devbox snapshot POC, step 2 of 2: start a task sandbox from a snapshot.
 *
 * This is what the agent does at the start of every task, in place of
 * "create a sandbox + git clone":
 *
 *     [Snapshot] ---> Fork  ---> /workspace/refresh.sh (git pull) ---> agent works
 *
 * 1. Find the newest ready snapshot of the configuration (built by
 *    create-snapshot.ts, by name).
 * 2. Fork it into a new sandbox. The fork gets its own ephemeral volume,
 *    restored from the snapshot, so the repos are already on /workspace.
 *    It runs with the memory the snapshot was built with.
 * 3. Run /workspace/refresh.sh. It reads the repo list from the volume, so this
 *    script never needs it: it only names the configuration. The repos are a few
 *    days old at most, so `git pull` only fetches the latest commits.
 * 4. Hand the sandbox to the agent (here: print the state of each repo).
 * 5. Delete the sandbox. The snapshot stays for the next task.
 *
 * Requires: BL_WORKSPACE, BL_API_KEY (or a `bl login` config), and a snapshot
 * built by create-snapshot.ts.
 *
 * Run:
 *   cd @blaxel/core && npm run build && cd ../..
 *   npx tsx tests/manual/devbox-snapshot/use-snapshot.ts
 *
 * Env vars:
 *   CONFIG     configuration (= snapshot name) to start from (default: devbox-kubernetes)
 *   FORKS      how many task sandboxes to start in parallel (default: 1)
 *   GIT_TOKEN  token for private repos (optional). Passed to refresh.sh only.
 *   KEEP=1     keep the sandboxes instead of deleting them, to look around
 */

// Disable H2 to work around PM-2160 (h2 stream unref -> event loop exits mid-await).
// Must be set BEFORE importing @blaxel/core.
process.env.BL_DISABLE_H2 = process.env.BL_DISABLE_H2 ?? "1"

import { SandboxInstance, Snapshot } from "@blaxel/core"

const CONFIG = process.env.CONFIG || "devbox-kubernetes"
const FORKS = parseInt(process.env.FORKS || "1", 10)
if (!Number.isInteger(FORKS) || FORKS < 1) throw new Error(`FORKS must be a whole number >= 1, got "${process.env.FORKS}"`)
const KEEP = process.env.KEEP === "1"
const WORKSPACE = "/workspace"

function log(msg: string) {
  console.log(`[use-snapshot] ${msg}`)
}

function uniqueName(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

const seconds = (since: number) => `${((Date.now() - since) / 1000).toFixed(1)} s`

/**
 * Run a command in the sandbox and return its output. Started in the
 * background and polled, like in create-snapshot.ts: a pull from an old
 * snapshot can outlast one HTTP request through the edge gateway (504).
 */
async function run(sandbox: SandboxInstance, command: string, env?: Record<string, string>): Promise<string> {
  const name = uniqueName("cmd")
  await sandbox.process.exec({ name, command, env, waitForCompletion: false, timeout: 600 })
  const result = await sandbox.process.wait(name, { maxWait: 600 * 1000, interval: 500 })
  const logs = (await sandbox.process.logs(name)).trim()
  if (result.exitCode !== 0) {
    throw new Error(`"${command}" failed (exit ${result.exitCode}):\n${logs}`)
  }
  return logs
}

/** 1. The newest ready snapshot of the configuration. */
async function findSnapshot(config: string): Promise<Snapshot> {
  const all = await (await Snapshot.list({ limit: 200 })).autoPagingToArray({ limit: 1000 })
  const ready = all
    .filter((s) => s.name === config && s.status === "ready")
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
  if (ready.length === 0) {
    throw new Error(`no ready snapshot named ${config}: run create-snapshot.ts first`)
  }
  return ready[0]
}

/** 2 to 5 for one task. */
async function startTask(snapshot: Snapshot, index: number): Promise<void> {
  const name = uniqueName(`devbox-task-${index}`)
  const t0 = Date.now()

  // 2. Fork the snapshot into the task sandbox.
  await snapshot.fork(name)

  // From here on the sandbox exists: everything goes in the try, so it is
  // deleted whatever fails next.
  try {
    const sandbox = await SandboxInstance.get(name)
    log(`[${name}] forked from snapshot ${snapshot.id} in ${seconds(t0)}`)

    // The repos must already be on the fork's ephemeral volume: if this fails,
    // the volume was not restored and the fork would have to clone again.
    // It is also the fork's first command: timed apart, because it includes the
    // wait for the forked sandbox to answer.
    const firstStart = Date.now()
    await run(sandbox, `test -f ${WORKSPACE}/repos.txt && test -x ${WORKSPACE}/refresh.sh`)
    log(`[${name}] first command answered in ${seconds(firstStart)}`)

    // 3. git pull, through the script the snapshot carries.
    const pullStart = Date.now()
    const env = process.env.GIT_TOKEN ? { GIT_TOKEN: process.env.GIT_TOKEN } : undefined
    log(`[${name}] refreshing\n${await run(sandbox, `${WORKSPACE}/refresh.sh`, env)}`)
    log(`[${name}] git pull took ${seconds(pullStart)}`)
    log(`[${name}] READY in ${seconds(t0)} (fork + first command + pull), compare with the OLD PATH line of create-snapshot.ts`)

    // 4. The agent would start working here. Show what it gets.
    const state = await run(
      sandbox,
      `cd ${WORKSPACE} && while read -r url branch dir; do echo "$dir: $(git -C "$dir" log -1 --format='%h %cr %s')"; done < repos.txt`,
    )
    log(`[${name}] repos on ${WORKSPACE}:\n${state}`)
  } finally {
    // 5. The task is done: delete the sandbox, keep the snapshot.
    if (KEEP) {
      log(`[${name}] kept (KEEP=1). Delete it with: bl delete sandbox ${name}`)
    } else {
      await SandboxInstance.delete(name).catch((e) => log(`failed to delete ${name}: ${(e as Error).message}`))
      log(`[${name}] deleted`)
    }
  }
}

async function main() {
  const snapshot = await findSnapshot(CONFIG)
  log(`using snapshot ${snapshot.id} (${CONFIG}, created ${snapshot.createdAt})`)

  // One snapshot, many forks: each task gets its own sandbox and its own volume.
  await Promise.all(Array.from({ length: FORKS }, (_, i) => startTask(snapshot, i + 1)))
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
