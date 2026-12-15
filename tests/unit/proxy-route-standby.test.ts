import type { ProxyStandby, ProxyTarget, SandboxNetwork } from "../../@blaxel/core/src/index.js";
import { describe, expect, expectTypeOf, it } from "vitest";

// Type-level: checked by `tsc -p tests/tsconfig.json` (bun run lint), a no-op at runtime.
describe("proxy route standby", () => {
  it("types standby on a routing rule and exports ProxyStandby from the package", () => {
    expectTypeOf<ProxyTarget["standby"]>().toEqualTypeOf<ProxyStandby | undefined>();
    expectTypeOf<ProxyStandby>().toEqualTypeOf<{ afterSeconds?: number; enabled?: boolean }>();

    const network = {
      proxy: {
        routing: [{ destinations: ["api.anthropic.com"], standby: { enabled: true, afterSeconds: 1 } }],
      },
    } satisfies SandboxNetwork;

    expect(JSON.parse(JSON.stringify(network)).proxy.routing[0].standby).toEqual({ enabled: true, afterSeconds: 1 });
  });
});
