# Blaxel TypeScript SDK

<!-- org-standards:begin (managed by blaxel-ai/devstack, edits inside this block are overwritten) -->

## Company guardrails

These rules apply to every agent and every human working in a blaxel-ai repository. They win over anything else in this repo's AGENTS.md. If a task needs to break one, stop and ask a human first.

### Network

- Never bind a server to `0.0.0.0` or `::` by default. Default to `127.0.0.1`, and make a wider bind an explicit, documented setting.
- Never expose an API, admin page, debug endpoint, metrics endpoint or dev server without authentication by default. Open access must be an explicit opt-in, reviewed in the PR.
- Never disable TLS verification, CORS checks or auth middleware to make something work.

### Secrets and data

- Never commit secrets, tokens, keys or `.env` files. Read secrets from the environment or the secret manager.
- Never print secrets or customer data (emails, workspace or sandbox names, hostnames, headers, tokens) in logs, errors, PRs or chat. Log opaque IDs, and strip newlines from user input before logging it.
- Never forward platform credentials (Blaxel API keys, JWTs, proxy tokens, webhook secrets) to customer workloads, other tenants or API responses. Strip them at the boundary, verify the TLS peer before sending a token, and keep secrets out of `repr`/`str`.
- Never read `.env` or `.env.*` files unless a human asks for that exact file.

### Dev environment

- To test a PR on dev in a repo with `.github/workflows/deploy-to-dev.yml`, add the `deploy-to-dev` label instead of merging into `develop` by hand. How it works and when it can't: `.org-standards/deploy-to-dev.md`.

### Changes

- Never push to `main` or `master` directly. Work on a branch and open a PR.
- Never force-push a shared branch or rewrite its history.
- Never run destructive commands (dropping data, deleting cloud resources, `git reset --hard` on shared work) without a human's explicit go-ahead.
- Never add a dependency without checking it is maintained and needed.
- Every fix ships a regression test that CI actually runs: add new packages to the test list, give Linux-only tests a build tag, and do not stub the code under test.
- Docs and README examples run as written: handle the error path, state version requirements, use the real API names.
- A version bump updates `CHANGELOG` (every released version, with upgrade notes) and the lockfile in the same PR.
- `AGENTS.md` is the only place for agent rules: `CLAUDE.md` is a real file that imports it with `@AGENTS.md` (not a symlink), there are no Cursor- or Claude-only rule files, and `AGENTS.md` stays under 32 KiB so Codex reads all of it.
- When a repo has `.github/workflows/actions.lock` and you add a workflow or change a `uses:` line, run `gh actions-lock` (install: `gh extension install github/gh-actions-lock`) and commit the lockfile.

<!-- org-standards:end -->

Monorepo for the Blaxel TypeScript SDK. The main package is `@blaxel/core`, with framework integrations in `@blaxel/eve-sandbox`, `@blaxel/langgraph`, `@blaxel/llamaindex`, `@blaxel/mastra`, `@blaxel/vercel`, and `@blaxel/telemetry`.

## Repository structure

```
@blaxel/core/              Main SDK package
  src/
    client/                Auto-generated controlplane API client (types.gen.ts, sdk.gen.ts)
    sandbox/
      client/              Auto-generated sandbox API client (types.gen.ts, sdk.gen.ts)
      drive/               Drive mount/unmount operations
      filesystem/          File read/write/search operations
      network/             Port proxying (fetch)
      process/             Process exec/logs/streaming
      codegen/             Code editing (fastapply, reranking)
      preview.ts           Preview management (control plane)
      session.ts           Session management (control plane)
      sandbox.ts           SandboxInstance - main entry point
      interpreter.ts       CodeInterpreter (Jupyter)
      system.ts            System upgrade
      types.ts             Shared types (SandboxConfiguration, SessionWithToken, etc.)
    common/                Settings, logger, auth, H2 pooling
    drive/                 DriveInstance (control plane CRUD)
    volume/                VolumeInstance (control plane CRUD)
    image/                 ImageInstance (image builds)
    agents/                Agent helpers
    models/                Model gateway integrations
    tools/                 MCP tool helpers
tests/
  integration/sandbox/     Integration tests (requires BL_WORKSPACE + BL_API_KEY)
  benchmarks/              Performance benchmarks
  e2e/                     End-to-end tests
  runtime-environments/    Cross-runtime compatibility (Node, Bun, Deno, browser, etc.)
```

## Code conventions

### TypeScript
- ESM modules (`"type": "module"` in package.json)
- Target: ES2022, Module: NodeNext
- Use `import type` for type-only imports
- Use `type` over `interface` for type definitions
- No `console.log` in library code

### Auto-generated code
- Files ending in `.gen.ts` are auto-generated by `@hey-api/openapi-ts@0.66.0`
- **Never edit `.gen.ts` files manually** -- they are overwritten on regeneration
- Regenerate with `make sdk-sandbox` or `make sdk-controlplane` (see `/regenerate-sdk` skill)
- Wrapper code (e.g. `drive.ts`) should import and call functions from `sdk.gen.ts`, not make raw HTTP calls

### Sandbox subsystem pattern
Every sandbox subsystem follows this pattern:
```typescript
import { SandboxAction } from "../action.js";
import { someGeneratedFunction, type SomeType } from "../client/index.js";

export class SandboxFoo extends SandboxAction {
  async doSomething(): Promise<SomeResponse> {
    const { response, data, error } = await someGeneratedFunction({
      baseUrl: this.url,
      client: this.client,
      // ... params
    });
    this.handleResponseError(response, data, error);
    return data as SomeResponse;
  }
}
```

Key points:
- Extend `SandboxAction` for access to `this.url`, `this.client`, `this.handleResponseError()`
- `this.url` respects `forceUrl` (for local dev / session-based access)
- `this.client` handles auth, H2 session reuse, and interceptors
- Do NOT use `h2Fetch` directly or construct headers manually with `settings.headers`

### Exports
- All public types and classes must be re-exported through `src/sandbox/index.ts` and `src/index.ts`
- Watch for name conflicts between `client/types.gen.ts` (API types) and SDK classes (e.g. `SandboxNetwork` type vs `SandboxNetwork` class) -- use named exports to resolve

### Testing
- Every feature ships with an integration test that exercises it end to end against the real API
- An integration test must run in **under 1 minute**. If it inherently takes longer (e.g. waiting on a recurring scheduler tick), make the slow part opt-in: register a flag in `vitest.config.ts` (`test.env`, defaulted to `"false"`) and gate the block with `describe.runIf(isSlowTestEnabled("FLAG"))` from `tests/integration/sandbox/helpers.ts`. The default run stays fast; all slow flags are discoverable in one place in the vite config
- Integration tests require `BL_WORKSPACE` and `BL_API_KEY` environment variables
- Use helpers from `tests/integration/sandbox/helpers.ts` (uniqueName, defaultLabels, defaultImage, etc.)
- Always label test resources with `defaultLabels` for automatic cleanup
- Always clean up sandboxes in `afterAll`
- Run with: `npx vitest run tests/integration/sandbox/<file>.test.ts --reporter=verbose`
- Rebuild before testing: `cd @blaxel/core && npm run build`

### Building
```bash
cd @blaxel/core && npm run build    # builds CJS + ESM + browser variants
```

The build outputs to `dist/cjs/`, `dist/esm/`, `dist/cjs-browser/`, `dist/esm-browser/`. Tests and other packages import from the compiled output, not from source.

## Cursor Cloud specific instructions

### Environment

- **Package manager**: Bun v1.3.4 (installed at `~/.bun/bin/bun`). Ensure `PATH` includes `$HOME/.bun/bin`.
- **Node.js**: v22 via nvm (pre-installed).
- **No Docker** or external services required for SDK development.

### Key commands

| Task | Command |
|------|---------|
| Install deps | `bun install` |
| Build all | `bun run build` |
| Lint | `bun run lint` |
| Unit tests | `npx vitest run tests/unit --reporter=verbose` |
| H2 fetch tests | `npx vitest run tests/integration/common/h2fetch.test.ts --reporter=verbose` |
| Integration tests | `bun run test:integration` (requires `BL_WORKSPACE` + `BL_API_KEY`) |
| Dev watch mode | `bun run dev` |

### Gotchas

- You must rebuild (`bun run build`) before running integration tests; tests import from `dist/`, not source.
- The lint command reports pre-existing errors in `@blaxel/core/src/image/image.ts` (unnecessary type assertions). These are not regressions.
- Unit tests (`tests/unit/`) and `tests/integration/common/h2fetch.test.ts` run without any API credentials. All other integration tests require `BL_WORKSPACE` and `BL_API_KEY`.
- The global test cleanup hook always runs and logs warnings about listing sandboxes/volumes when credentials are absent — this is safe to ignore.
