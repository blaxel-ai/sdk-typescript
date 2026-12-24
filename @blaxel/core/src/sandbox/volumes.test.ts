import { describe, expect, it } from "vitest";
import { normalizeVolumes } from "./types.js";

describe("normalizeVolumes", () => {
  it("passes an ephemeral volume's template on", () => {
    expect(
      normalizeVolumes([{ name: "deps", mountPath: "/data", type: "ephemeral", sizeMb: 4096, template: "node-modules" }])
    ).toEqual([{ name: "deps", mountPath: "/data", readOnly: false, type: "ephemeral", sizeMb: 4096, template: "node-modules" }]);
  });

  it("leaves the template out when none is given", () => {
    expect(normalizeVolumes([{ name: "scratch", mountPath: "/tmp/s", type: "ephemeral", sizeMb: 1024 }])).toEqual([
      { name: "scratch", mountPath: "/tmp/s", readOnly: false, type: "ephemeral", sizeMb: 1024 },
    ]);
  });

  it("refuses a template on a persistent volume", () => {
    expect(() => normalizeVolumes([{ name: "data", mountPath: "/data", template: "node-modules" }])).toThrow(/only an ephemeral volume/);
  });
});
