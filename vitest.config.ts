import { randomUUID } from 'node:crypto'
import dotenv from 'dotenv'
import { defineConfig } from 'vitest/config'

dotenv.config()

// Resolve once in the coordinator; every worker and teardown shares this identity.
const testRunId = process.env.BL_TEST_RUN_ID ?? randomUUID()
process.env.BL_TEST_RUN_ID = testRunId

export default defineConfig({
  test: {
    include: [
      'tests/**/*.test.ts',
    ],
    exclude: [
      'tests/e2e/**',
      'tests/load/**',
      'tests/runtime-environments/**',
      '**/node_modules/**',
      'tests/**/node_modules/**',
    ],
    testTimeout: 300000, // 5 minutes - API operations can be slow
    hookTimeout: 120000, // 2 minutes for setup/teardown
    globals: true,
    reporters: ['verbose'],
    fileParallelism: true,
    maxWorkers: 5,
    sequence: {
      concurrent: false,
    },
    globalSetup: ['tests/integration/sandbox/globalTeardown.ts', 'tests/benchmarks/sandbox/teardown.ts'],
    // Central registry of every integration test gated behind an env var, so
    // the full list (and why each is gated) is discoverable in one place.
    // Override any of them per-run, e.g. `IMAGE_BUILD=true npx vitest run ...`.
    //
    // Two kinds of gate:
    //   * Feature toggles -- boolean opt-ins, default "false" (the test is too
    //     slow/heavy for the default run). Read via isSlowTestEnabled() or a
    //     `=== "true"` check.
    //   * Credential gates -- default "" so the test stays skipped until a real
    //     secret is supplied (in CI or locally). The pass-through keeps any
    //     value already present in the environment.
    env: {
      BL_TEST_RUN_ID: testRunId,
      // Feature toggles (default off) -------------------------------------
      // schedules.test.ts: the whole scheduler suite (CRUD + firing).
      RUN_SCHEDULE_TESTS: process.env.RUN_SCHEDULE_TESTS ?? "false",
      // schedules.test.ts > "firing" (also needs RUN_SCHEDULE_TESTS): waits on
      // the scheduler tick + a backend cleanup pass (~45-65s), which can blow
      // the 1-minute per-test budget.
      RUN_SLOW_SCHEDULES: process.env.RUN_SLOW_SCHEDULES ?? "false",
      // archive.test.ts > "Sandbox archive/unarchive": exports the filesystem
      // to the archive store and restores it, minutes each way.
      RUN_SLOW_ARCHIVE: process.env.RUN_SLOW_ARCHIVE ?? "false",
      // snapshots.test.ts > "Sandbox snapshot restore": takes a snapshot, then
      // rebuilds the instance from it -- a full sandbox start each way.
      RUN_SLOW_RESTORE: process.env.RUN_SLOW_RESTORE ?? "false",
      // workspace-snapshots.test.ts > "creates a sandbox from a snapshot whose
      // source is gone": a fork is a full sandbox start on top of the snapshot
      // the rest of the file already takes.
      RUN_SLOW_SNAPSHOT_FORK: process.env.RUN_SLOW_SNAPSHOT_FORK ?? "false",
      // lifecycle.test.ts > TTL / ttl-max-age expiry and "clearing a short TTL
      // keeps the sandbox alive": the API's minimum TTL is 5m, so each test
      // waits 5-8 minutes for (or past) an expiration.
      RUN_SLOW_TTL: process.env.RUN_SLOW_TTL ?? "false",
      // private-registry.test.ts: imports a private registry image (also needs
      // PRIVATE_REGISTRY_IMAGE + PRIVATE_REGISTRY_DOCKER_CONFIG), up to minutes.
      RUN_SLOW_PRIVATE_REGISTRY: process.env.RUN_SLOW_PRIVATE_REGISTRY ?? "false",
      // image-build.test.ts > "Image Build Integration": builds AND deploys a
      // custom image -- heavy and slow, needs the image-build pipeline.
      IMAGE_BUILD: process.env.IMAGE_BUILD ?? "false",
      // image.test.ts > "with custom Docker images": needs prebuilt custom
      // Docker images to be available/pullable in the target workspace.
      ENABLE_CUSTOM_DOCKER_TESTS: process.env.ENABLE_CUSTOM_DOCKER_TESTS ?? "false",
      // custom-domains.test.ts > "Custom domain validation method": creates and
      // deletes real custom domains (dns/http certificate validation) in the
      // workspace, kept out of the default run.
      RUN_CUSTOM_DOMAIN_TESTS: process.env.RUN_CUSTOM_DOMAIN_TESTS ?? "false",
      // drives.test.ts, drive-acl.test.ts, mount-drives.test.ts: Agent Drive
      // tests, which need a drive-enabled region (BL_DRIVE_REGION).
      RUN_DRIVE_TESTS: process.env.RUN_DRIVE_TESTS ?? "false",
      // volumes.test.ts, region.test.ts > volume blocks, large-envs.test.ts >
      // volume persistence: volumes are not enabled on mk3.1 hosts yet.
      RUN_VOLUME_TESTS: process.env.RUN_VOLUME_TESTS ?? "false",
      // volume-behaviour.test.ts > live grow and standby blocks: each waits on
      // backend resize propagation or a real idle standby (~30-60s).
      RUN_SLOW_VOLUME_TESTS: process.env.RUN_SLOW_VOLUME_TESTS ?? "false",
      // volume-behaviour.test.ts > pnpm: installs ~50k files, ~3-5 minutes.
      RUN_SLOW_VOLUME_PNPM: process.env.RUN_SLOW_VOLUME_PNPM ?? "false",
      // volume-behaviour.test.ts > "a big, full volume on a fresh sandbox":
      // writes and reads back 200k files (~3.8 GiB), 10-30 minutes.
      RUN_SLOW_VOLUME_BIG: process.env.RUN_SLOW_VOLUME_BIG ?? "false",
      // proxy/firewall.test.ts > "no proxy bypass (firewall ruleset: proxy)":
      // firewall rulesets are not enabled on mk3.1 hosts yet (deployment fails
      // at the "lockdown" step).
      RUN_FIREWALL_RULESET_TESTS: process.env.RUN_FIREWALL_RULESET_TESTS ?? "false",
      // proxies/proxies.test.ts: dedicated agent proxies (create, deploy,
      // reset, delete). A preview feature that must be enabled for the
      // workspace; a deploy also takes a minute or more.
      RUN_PROXY_RESOURCE_TESTS: process.env.RUN_PROXY_RESOURCE_TESTS ?? "false",
      // proxies/proxies.test.ts > "with an egress gateway" (also needs
      // RUN_PROXY_RESOURCE_TESTS): needs an egress gateway already deployed in
      // the default VPC and test region, named by BL_TEST_EGRESS_GATEWAY.
      RUN_PROXY_EGRESS_GATEWAY_TESTS: process.env.RUN_PROXY_EGRESS_GATEWAY_TESTS ?? "false",

      // Credential gates (default "", i.e. skipped until provided) ---------
      // codegen.test.ts > "fastapply with Relace": third-party Relace API key.
      RELACE_API_KEY: process.env.RELACE_API_KEY ?? "",
      // codegen.test.ts > "fastapply with Morph": third-party Morph API key.
      MORPH_API_KEY: process.env.MORPH_API_KEY ?? "",
      // proxy/claude.test.ts > "proxy e2e with Claude Code agent": Anthropic
      // API key to drive a real Claude Code run through the egress proxy.
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? "",
      // proxy/connect-tunnel.test.ts > "gcsfuse with native HTTP/2": a real GCS
      // bucket plus a service-account key to mount it over the tunnel.
      BL_TEST_GCS_BUCKET: process.env.BL_TEST_GCS_BUCKET ?? "",
      GCSFUSE_SA_KEY_JSON: process.env.GCSFUSE_SA_KEY_JSON ?? "",
      // proxies/proxies.test.ts > "with an egress gateway": name of a deployed
      // egress gateway of the default VPC.
      BL_TEST_EGRESS_GATEWAY: process.env.BL_TEST_EGRESS_GATEWAY ?? "",
    },
    benchmark: {
      include: ['tests/benchmarks/**/*.bench.ts'],
      reporters: ['default'],
      outputJson: './tmp/bench-results.json',
    },
  },
})
