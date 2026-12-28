import { beforeEach, describe, expect, it, vi } from "vitest";

const client = vi.hoisted(() => ({
  createProxy: vi.fn(),
  getProxy: vi.fn(),
  listProxies: vi.fn(),
  listAllProxies: vi.fn(),
  updateProxy: vi.fn(),
  deleteProxy: vi.fn(),
  deployProxy: vi.fn(),
  resetProxy: vi.fn(),
  upgradeProxy: vi.fn(),
  attachProxyKms: vi.fn(),
  detachProxyKms: vi.fn(),
}));
const mockSettings = vi.hoisted(() => ({ region: undefined as string | undefined }));

vi.mock("../client/index.js", () => client);
vi.mock("../common/settings.js", () => ({ settings: mockSettings }));

import { ProxyInstance } from "./index.js";

const stored = {
  deploymentId: "dep-1",
  upgradeAvailable: false,
  metadata: { name: "egress", displayName: "egress", vpcName: "default", workspace: "ws" },
  spec: {
    region: "us-was-1",
    egressGateway: "gw",
    kms: ["default"],
    leafCertificateLifetime: "24h",
    lockDestinations: true,
    sessionTags: ["team"],
  },
  status: "DEACTIVATED",
};

beforeEach(() => {
  for (const fn of Object.values(client)) fn.mockReset();
  mockSettings.region = undefined;
});

describe("ProxyInstance", () => {
  it("creates a proxy in the default VPC with the egress gateway", async () => {
    client.createProxy.mockResolvedValue({ data: stored });

    const proxy = await ProxyInstance.create({ name: "egress", region: "us-was-1", egressGateway: "gw" });

    expect(client.createProxy).toHaveBeenCalledWith({
      path: { vpcName: "default" },
      body: {
        metadata: { name: "egress", displayName: "egress" },
        spec: {
          region: "us-was-1",
          egressGateway: "gw",
          leafCertificateLifetime: undefined,
          lockDestinations: undefined,
          sessionTags: undefined,
        },
      },
      throwOnError: true,
    });
    expect(proxy.egressGateway).toBe("gw");
    expect(proxy.kms).toEqual(["default"]);
  });

  it("takes the region from BL_REGION and refuses a create without one", async () => {
    client.createProxy.mockResolvedValue({ data: stored });
    await expect(ProxyInstance.create({ name: "egress" })).rejects.toThrow(/region/);
    expect(client.createProxy).not.toHaveBeenCalled();

    mockSettings.region = "eu-lon-1";
    await ProxyInstance.create({ name: "egress", vpcName: "other" });
    expect(client.createProxy.mock.calls[0][0]).toMatchObject({
      path: { vpcName: "other" },
      body: { spec: { region: "eu-lon-1" } },
    });
  });

  it("sends only writable fields on update", async () => {
    client.getProxy.mockResolvedValue({ data: stored });
    client.updateProxy.mockResolvedValue({ data: { ...stored, status: "DEPLOYING" } });

    await ProxyInstance.update("egress", { leafCertificateLifetime: "12h" });

    expect(client.updateProxy).toHaveBeenCalledWith(expect.objectContaining({ body: {
      metadata: { name: "egress", displayName: "egress" },
      spec: {
        region: "us-was-1",
        egressGateway: "gw",
        leafCertificateLifetime: "12h",
        lockDestinations: true,
        sessionTags: ["team"],
      },
    } }));
  });

  it("returns the existing proxy on a 409 from createIfNotExists", async () => {
    client.createProxy.mockRejectedValue({ code: 409, error_code: "RESOURCE_ALREADY_EXISTS" });
    client.getProxy.mockResolvedValue({ data: stored });

    const proxy = await ProxyInstance.createIfNotExists({ name: "egress", region: "us-was-1" });

    expect(client.getProxy).toHaveBeenCalledWith({
      path: { vpcName: "default", proxyName: "egress" },
      throwOnError: true,
    });
    expect(proxy.name).toBe("egress");
  });

  it("rethrows other errors from createIfNotExists", async () => {
    client.createProxy.mockRejectedValue({ code: 400, error_code: "INVALID_REQUEST" });
    await expect(ProxyInstance.createIfNotExists({ name: "Bad_Name", region: "us-was-1" })).rejects.toMatchObject({
      code: 400,
    });
    expect(client.getProxy).not.toHaveBeenCalled();
  });

  it("lists every VPC without a VPC and one VPC with it", async () => {
    client.listAllProxies.mockResolvedValue({ data: [stored] });
    client.listProxies.mockResolvedValue({ data: [] });

    expect((await ProxyInstance.list()).map((p) => p.name)).toEqual(["egress"]);
    expect(await ProxyInstance.list("default")).toEqual([]);
    expect(client.listProxies).toHaveBeenCalledWith({ path: { vpcName: "default" }, throwOnError: true });
  });

  it("scopes instance actions to the proxy's VPC", async () => {
    const proxy = new ProxyInstance({ ...stored, metadata: { ...stored.metadata, vpcName: "other" } } as never);
    client.deployProxy.mockResolvedValue({ data: stored });
    client.resetProxy.mockResolvedValue({ data: stored });
    client.attachProxyKms.mockResolvedValue({ data: stored });

    await proxy.deploy();
    await proxy.reset();
    await proxy.attachKms("my-kms");

    const path = { vpcName: "other", proxyName: "egress" };
    expect(client.deployProxy).toHaveBeenCalledWith({ path, throwOnError: true });
    expect(client.resetProxy).toHaveBeenCalledWith({ path, throwOnError: true });
    expect(client.attachProxyKms).toHaveBeenCalledWith({ path: { ...path, kmsName: "my-kms" }, throwOnError: true });
  });

  it("waits for a status and stops on FAILED", async () => {
    client.getProxy
      .mockResolvedValueOnce({ data: { ...stored, status: "DEPLOYING" } })
      .mockResolvedValueOnce({ data: { ...stored, status: "DEPLOYED" } });
    const proxy = await ProxyInstance.waitForStatus("egress", ["DEPLOYED"], { intervalMs: 1 });
    expect(proxy.status).toBe("DEPLOYED");

    client.getProxy.mockResolvedValue({ data: { ...stored, status: "FAILED" } });
    await expect(ProxyInstance.waitForStatus("egress", ["DEPLOYED"], { intervalMs: 1 })).rejects.toThrow(/FAILED/);
  });
});
