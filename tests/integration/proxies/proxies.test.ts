import { getBlaxelErrorStatus, ProxyInstance } from "@blaxel/core"
import { afterAll, describe, expect, it } from "vitest"
import { defaultRegion, isSlowTestEnabled, uniqueName } from "../sandbox/helpers.js"

// Dedicated agent proxies are a preview feature that must be enabled for the
// workspace (contact Blaxel to enable it), so the whole file is opt-in.
// Proxies take no labels: every proxy made here is tracked by name and
// deleted in afterAll.

const DEPLOY_TIMEOUT_MS = 180_000

async function errorStatus(promise: Promise<unknown>): Promise<number | undefined> {
  try {
    await promise
  } catch (err) {
    return getBlaxelErrorStatus(err)
  }
  throw new Error("expected the call to be refused")
}

async function deleteQuietly(name: string): Promise<void> {
  // A delete is refused while a deploy is starting (409) and answers 503
  // while the proxy cannot be stopped yet: retry a few times.
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      await ProxyInstance.delete(name)
      return
    } catch (err) {
      const status = getBlaxelErrorStatus(err)
      if (status === 404) return
      if (status !== 409 && status !== 503) return
      await new Promise((resolve) => setTimeout(resolve, 3_000))
    }
  }
}

describe.runIf(isSlowTestEnabled("RUN_PROXY_RESOURCE_TESTS"))("ProxyInstance", () => {
  const created: string[] = []

  afterAll(async () => {
    if (process.env.SKIP_CLEANUP === "1") {
      console.log("SKIP_CLEANUP=1: skipping teardown. Proxies left alive:", created)
      return
    }
    await Promise.all(created.map(deleteQuietly))
  }, DEPLOY_TIMEOUT_MS)

  describe("CRUD", () => {
    const name = uniqueName("proxy")

    it("creates a proxy, not deployed yet", async () => {
      const proxy = await ProxyInstance.create({
        name,
        region: defaultRegion,
        leafCertificateLifetime: "12h",
      })
      created.push(name)

      expect(proxy.name).toBe(name)
      expect(proxy.vpcName).toBe("default")
      expect(proxy.region).toBe(defaultRegion)
      expect(proxy.spec.leafCertificateLifetime).toBe("12h")
      expect(proxy.status).toBe("DEACTIVATED")
      expect(proxy.deploymentId).toEqual(expect.any(String))
    })

    it("gets it by name", async () => {
      const proxy = await ProxyInstance.get(name)
      expect(proxy.name).toBe(name)
      expect(proxy.region).toBe(defaultRegion)
    })

    it("lists it in its VPC and across VPCs, with the region's default proxy", async () => {
      const inVpc = (await ProxyInstance.list("default")).map((p) => p.name)
      expect(inVpc).toContain(name)
      expect(inVpc).toContain(`default-${defaultRegion}`)

      const all = (await ProxyInstance.list()).map((p) => p.name)
      expect(all).toContain(name)
    })

    it("updates the certificate lifetime", async () => {
      const proxy = await ProxyInstance.update(name, { leafCertificateLifetime: "6h" })
      expect(proxy.spec.leafCertificateLifetime).toBe("6h")
    })

    it("returns the existing proxy from createIfNotExists", async () => {
      const before = await ProxyInstance.get(name)
      const proxy = await ProxyInstance.createIfNotExists({ name, region: defaultRegion })
      expect(proxy.deploymentId).toBe(before.deploymentId)
    })

    it("deploys it", async () => {
      const requested = await ProxyInstance.deploy(name)
      expect(["DEPLOYING", "DEPLOYED"]).toContain(requested.status)

      const proxy = await ProxyInstance.waitForStatus(name, ["DEPLOYED"], { timeoutMs: DEPLOY_TIMEOUT_MS })
      expect(proxy.status).toBe("DEPLOYED")
    }, DEPLOY_TIMEOUT_MS + 10_000)

    it("resets it to DEACTIVATED", async () => {
      const proxy = await ProxyInstance.reset(name)
      expect(proxy.status).toBe("DEACTIVATED")
      expect((await ProxyInstance.get(name)).status).toBe("DEACTIVATED")
    }, 60_000)

    it("deletes it", async () => {
      await ProxyInstance.delete(name)
      created.splice(created.indexOf(name), 1)

      // The delete may finish in the background: wait for the 404.
      for (let attempt = 0; attempt < 20; attempt++) {
        if ((await errorStatus(ProxyInstance.get(name)).catch(() => undefined)) === 404) return
        await new Promise((resolve) => setTimeout(resolve, 2_000))
      }
      throw new Error(`proxy ${name} still readable after delete`)
    }, 60_000)
  })

  describe("refusals", () => {
    it("refuses a duplicate name with 409", async () => {
      const name = uniqueName("proxy-dup")
      await ProxyInstance.create({ name, region: defaultRegion })
      created.push(name)

      expect(await errorStatus(ProxyInstance.create({ name, region: defaultRegion }))).toBe(409)
    })

    it("refuses an invalid name with 400", async () => {
      expect(await errorStatus(ProxyInstance.create({ name: "Invalid_Name", region: defaultRegion }))).toBe(400)
    })

    it("refuses a name in the default- namespace with 400", async () => {
      const name = `default-${uniqueName("x")}`
      created.push(name) // deleted in afterAll should the API accept it
      expect(await errorStatus(ProxyInstance.create({ name, region: defaultRegion }))).toBe(400)
    })

    it("refuses deleting the region's default proxy", async () => {
      const status = await errorStatus(ProxyInstance.delete(`default-${defaultRegion}`))
      expect(status).toBeGreaterThanOrEqual(400)
      expect(status).toBeLessThan(500)
    })

    it("refuses resetting a proxy never deployed with 409", async () => {
      const name = uniqueName("proxy-reset")
      await ProxyInstance.create({ name, region: defaultRegion })
      created.push(name)

      expect(await errorStatus(ProxyInstance.reset(name))).toBe(409)
    })

    it("answers 404 for a missing proxy", async () => {
      expect(await errorStatus(ProxyInstance.get(uniqueName("proxy-missing")))).toBe(404)
    })
  })

  // Needs an egress gateway already deployed in the default VPC, in the test
  // region, named by BL_TEST_EGRESS_GATEWAY.
  describe.runIf(isSlowTestEnabled("RUN_PROXY_EGRESS_GATEWAY_TESTS") && !!process.env.BL_TEST_EGRESS_GATEWAY)(
    "with an egress gateway",
    () => {
      const gateway = process.env.BL_TEST_EGRESS_GATEWAY ?? ""
      const name = uniqueName("proxy-egress")

      it("creates a proxy that leaves through the gateway", async () => {
        const proxy = await ProxyInstance.create({ name, region: defaultRegion, egressGateway: gateway })
        created.push(name)

        expect(proxy.egressGateway).toBe(gateway)
        expect((await ProxyInstance.get(name)).egressGateway).toBe(gateway)
      })

      it("deploys it", async () => {
        await ProxyInstance.deploy(name)
        const proxy = await ProxyInstance.waitForStatus(name, ["DEPLOYED"], { timeoutMs: DEPLOY_TIMEOUT_MS })
        expect(proxy.egressGateway).toBe(gateway)
      }, DEPLOY_TIMEOUT_MS + 10_000)

      it("refuses an unknown gateway", async () => {
        const other = uniqueName("proxy-nogw")
        created.push(other) // deleted in afterAll should the API accept it
        const status = await errorStatus(
          ProxyInstance.create({ name: other, region: defaultRegion, egressGateway: uniqueName("missing-gw") })
        )
        expect(status).toBeGreaterThanOrEqual(400)
        expect(status).toBeLessThan(500)
      })
    }
  )
})
