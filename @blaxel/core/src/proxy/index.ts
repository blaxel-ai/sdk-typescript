import {
  attachProxyKms,
  createProxy,
  deleteProxy,
  deployProxy,
  detachProxyKms,
  getProxy,
  listAllProxies,
  listProxies,
  resetProxy,
  updateProxy,
  upgradeProxy,
  type Proxy,
  type ProxyWritable,
  type Status,
} from "../client/index.js";
import { getBlaxelErrorStatus } from "../common/error-types.js";
import { settings } from "../common/settings.js";

/** VPC used when none is given. Every workspace has it. */
export const DEFAULT_PROXY_VPC = "default";

/**
 * Shorthand configuration of `ProxyInstance.create()`. Only `name` and
 * `region` are needed; every other field is optional.
 */
export type ProxyCreateConfiguration = {
  /**
   * Unique identifier for the proxy within the VPC. Must be lowercase
   * alphanumeric with hyphens, max 49 characters, and not start with
   * `default-`. Immutable after creation.
   */
  name: string;
  /** Human-readable name for display in the UI, max 63 characters. Defaults to the name. */
  displayName?: string;
  /** VPC the proxy belongs to. Defaults to `"default"`. */
  vpcName?: string;
  /**
   * Region where the proxy runs (e.g. `us-pdx-1`, `eu-lon-1`). Defaults to
   * the `BL_REGION` environment variable. Fixed at creation.
   */
  region?: string;
  /**
   * Name of an egress gateway of the proxy's VPC. The proxy's outbound
   * traffic then leaves through that gateway, from its dedicated IPs, so
   * destinations can allowlist them. Fixed at creation. A workspace or API
   * version without egress gateway support for proxies refuses a create that
   * sets it.
   */
  egressGateway?: string;
  /**
   * How long the certificates the proxy presents to sandboxes stay valid
   * before it issues new ones. A duration from 1h to 168h (7 days), such as
   * `12h`. Defaults to 24h. Changing it on a deployed proxy restarts the
   * proxy, and the sandboxes that use it have no network through it until it
   * is DEPLOYED again.
   */
  leafCertificateLifetime?: string;
  /**
   * When true, an update of a sandbox that uses this proxy cannot change the
   * destinations of one of its routing rules (`spec.network.proxy.routing`),
   * nor move a rule's secrets to a rule with other destinations: the update
   * is refused with 400, and the sandbox must be recreated instead. Adding or
   * removing a rule is still allowed. Defaults to false. Set at creation.
   */
  lockDestinations?: boolean;
  /**
   * Keys of sandbox labels to pass as AWS session tags when the proxy assumes
   * the IAM role of a customer-managed KMS key for a sandbox, so the key
   * policy can scope decrypts with `aws:PrincipalTag`. A sandbox that lacks
   * one of the labels gets no session. The role's trust policy must then also
   * allow `sts:TagSession`. At most 4 keys. Fixed at creation.
   */
  sessionTags?: string[];
};

/**
 * Fields `ProxyInstance.update()` can change. The API only lets
 * `leafCertificateLifetime` change; other spec fields are fixed at creation.
 */
export type ProxyUpdateConfiguration = {
  /** Human-readable name for display in the UI, max 63 characters. */
  displayName?: string;
  /**
   * New certificate lifetime, from 1h to 168h. On a DEPLOYED proxy this
   * restarts the proxy: the call returns with status DEPLOYING, and the
   * sandboxes that use it have no network through it until it is DEPLOYED.
   */
  leafCertificateLifetime?: string;
};

/** Options of `ProxyInstance.waitForStatus()`. */
export type ProxyWaitOptions = {
  /** How long to wait in total, in milliseconds. Defaults to 120000. */
  timeoutMs?: number;
  /** Delay between two reads, in milliseconds. Defaults to 2000. */
  intervalMs?: number;
};

function writableBody(proxy: Proxy): ProxyWritable {
  // Send only writable fields: kms, vpcName, workspace, deploymentId and
  // upgradeAvailable are read-only and set by the API.
  return {
    metadata: {
      name: proxy.metadata.name,
      displayName: proxy.metadata.displayName,
    },
    spec: {
      region: proxy.spec.region,
      egressGateway: proxy.spec.egressGateway,
      leafCertificateLifetime: proxy.spec.leafCertificateLifetime,
      lockDestinations: proxy.spec.lockDestinations,
      sessionTags: proxy.spec.sessionTags,
    },
  };
}

/**
 * A dedicated agent proxy: a proxy of one VPC, in one region, that injects
 * workspace secrets into the outbound requests of the sandboxes that use it.
 * A sandbox uses it by setting `network.proxy.name` to the proxy's name. Set
 * `egressGateway` at creation to send the proxy's outbound traffic through an
 * egress gateway and its dedicated IPs.
 *
 * Every region of the default VPC also has a default proxy, named
 * `default-<region>`, listed even before it is deployed.
 *
 * Dedicated agent proxies are a preview feature: contact Blaxel to enable it
 * for your workspace.
 *
 * @example
 * ```typescript
 * const proxy = await ProxyInstance.createIfNotExists({
 *   name: "my-proxy",
 *   region: "us-pdx-1",
 *   egressGateway: "my-gateway",
 * });
 * await proxy.deploy();
 * await ProxyInstance.waitForStatus(proxy.name, ["DEPLOYED"]);
 * const sandbox = await SandboxInstance.create({
 *   region: "us-pdx-1",
 *   network: { proxy: { name: proxy.name } },
 * });
 * ```
 */
export class ProxyInstance {
  constructor(private proxy: Proxy) {}

  /** Proxy metadata: name, displayName, vpcName, workspace, timestamps. */
  get metadata() {
    return this.proxy.metadata;
  }

  /** Proxy settings: region, egressGateway, kms, leafCertificateLifetime, lockDestinations, sessionTags. */
  get spec() {
    return this.proxy.spec;
  }

  /**
   * Status when this object was fetched: DEACTIVATED until a deploy is
   * requested and after a reset, DEPLOYING while it starts, DEPLOYED once it
   * runs, FAILED when it could not be started or stopped running (deploy it
   * again), DELETING while it is being deleted. Not refreshed; call
   * `ProxyInstance.get()` again.
   */
  get status() {
    return this.proxy.status;
  }

  /** Proxy name, set as `network.proxy.name` on a sandbox to use it. */
  get name() {
    return this.proxy.metadata.name;
  }

  /** Human-readable name. */
  get displayName() {
    return this.proxy.metadata.displayName;
  }

  /** Name of the VPC the proxy belongs to. */
  get vpcName() {
    return this.proxy.metadata.vpcName ?? DEFAULT_PROXY_VPC;
  }

  /** Region where the proxy runs. */
  get region() {
    return this.proxy.spec.region;
  }

  /** Egress gateway the proxy's outbound traffic leaves through, if any. */
  get egressGateway() {
    return this.proxy.spec.egressGateway;
  }

  /** Names of the KMS attached to the proxy, the only keys it may use to decrypt secrets. */
  get kms() {
    return this.proxy.spec.kms ?? [];
  }

  /** True when the proxy is DEPLOYED on an older version: call `upgrade()` to restart it on the current one. */
  get upgradeAvailable() {
    return this.proxy.upgradeAvailable ?? false;
  }

  /** Identifier of this proxy, new for each proxy even when a name is reused. */
  get deploymentId() {
    return this.proxy.deploymentId;
  }

  /**
   * Create a proxy. Use `createIfNotExists()` to reuse one with the same name.
   *
   * @param config - Shorthand `{ name, region?, vpcName?, egressGateway?, ... }`
   * (region defaults to `BL_REGION`, VPC to `"default"`), or a full `Proxy`
   * with `metadata` and `spec` (VPC from `metadata.vpcName`, else `"default"`).
   * @returns The new proxy, DEACTIVATED until deployed.
   * @throws When a proxy with the name already exists in the VPC (HTTP 409)
   * or the configuration is invalid (HTTP 400).
   */
  static async create(config: ProxyCreateConfiguration | Proxy): Promise<ProxyInstance> {
    let body: ProxyWritable;
    let vpcName: string;
    if ("metadata" in config && "spec" in config) {
      body = writableBody(config);
      vpcName = config.metadata.vpcName ?? DEFAULT_PROXY_VPC;
    } else {
      body = {
        metadata: {
          name: config.name,
          displayName: config.displayName ?? config.name,
        },
        spec: {
          region: config.region ?? settings.region ?? "",
          egressGateway: config.egressGateway,
          leafCertificateLifetime: config.leafCertificateLifetime,
          lockDestinations: config.lockDestinations,
          sessionTags: config.sessionTags,
        },
      };
      vpcName = config.vpcName ?? DEFAULT_PROXY_VPC;
    }
    if (!body.spec.region) {
      throw new Error(
        "ProxyInstance.create: 'region' is required. Set it in the configuration or set the BL_REGION environment variable."
      );
    }
    const { data } = await createProxy({
      path: { vpcName },
      body,
      throwOnError: true,
    });
    return new ProxyInstance(data);
  }

  /**
   * Create a proxy, or return the existing one with the same name in the
   * VPC. The existing proxy is returned as it is: different settings in
   * `config` are not applied.
   */
  static async createIfNotExists(config: ProxyCreateConfiguration | Proxy): Promise<ProxyInstance> {
    try {
      return await ProxyInstance.create(config);
    } catch (e) {
      if (getBlaxelErrorStatus(e) !== 409) throw e;
      const isFull = "metadata" in config && "spec" in config;
      const name = isFull ? config.metadata.name : config.name;
      const vpcName = (isFull ? config.metadata.vpcName : config.vpcName) ?? DEFAULT_PROXY_VPC;
      return await ProxyInstance.get(name, vpcName);
    }
  }

  /**
   * Get a proxy by name.
   *
   * @throws When the VPC has no proxy with this name (HTTP 404).
   */
  static async get(proxyName: string, vpcName: string = DEFAULT_PROXY_VPC): Promise<ProxyInstance> {
    const { data } = await getProxy({
      path: { vpcName, proxyName },
      throwOnError: true,
    });
    return new ProxyInstance(data);
  }

  /**
   * List proxies. With a VPC, lists the proxies of that VPC; without one,
   * the proxies of every VPC of the workspace. The default VPC always lists
   * one default proxy per region, even before it is deployed.
   */
  static async list(vpcName?: string): Promise<ProxyInstance[]> {
    if (vpcName === undefined) {
      const { data } = await listAllProxies({ throwOnError: true });
      return (data ?? []).map((proxy) => new ProxyInstance(proxy));
    }
    const { data } = await listProxies({
      path: { vpcName },
      throwOnError: true,
    });
    return (data ?? []).map((proxy) => new ProxyInstance(proxy));
  }

  /**
   * Update a proxy: reads it, applies the given fields, and writes it back.
   * Only `leafCertificateLifetime` (and the display name) can change. A
   * DEPLOYED proxy restarts and comes back with status DEPLOYING; one
   * deploying or being deleted is refused with HTTP 409.
   */
  static async update(
    proxyName: string,
    updates: ProxyUpdateConfiguration,
    vpcName: string = DEFAULT_PROXY_VPC
  ): Promise<ProxyInstance> {
    const current = await ProxyInstance.get(proxyName, vpcName);
    const body = writableBody(current.proxy);
    if (updates.displayName !== undefined) body.metadata.displayName = updates.displayName;
    if (updates.leafCertificateLifetime !== undefined) {
      body.spec.leafCertificateLifetime = updates.leafCertificateLifetime;
    }
    const { data } = await updateProxy({
      path: { vpcName, proxyName },
      body,
      throwOnError: true,
    });
    return new ProxyInstance(data);
  }

  /**
   * Delete a proxy and stop it. Refused for a default proxy, while a sandbox
   * uses the proxy, and while its deploy is starting (HTTP 409, retry in a
   * few seconds). When it cannot be stopped yet the API answers 503 and keeps
   * it DELETING: send the delete again.
   *
   * @returns The deleted proxy.
   */
  static async delete(proxyName: string, vpcName: string = DEFAULT_PROXY_VPC): Promise<Proxy> {
    const { data } = await deleteProxy({
      path: { vpcName, proxyName },
      throwOnError: true,
    });
    return data;
  }

  /**
   * Deploy a proxy ahead of its first use (otherwise the first sandbox that
   * uses it deploys it). Returns once the deploy is requested, with status
   * DEPLOYING: use `waitForStatus()` to wait for DEPLOYED or FAILED.
   * Deploying a proxy already deploying or deployed changes nothing;
   * deploying a FAILED one deploys it again.
   */
  static async deploy(proxyName: string, vpcName: string = DEFAULT_PROXY_VPC): Promise<ProxyInstance> {
    const { data } = await deployProxy({
      path: { vpcName, proxyName },
      throwOnError: true,
    });
    return new ProxyInstance(data);
  }

  /**
   * Stop a proxy now. Its workload is removed, which drops everything it
   * holds in memory (decrypted secret values, cached credentials, open
   * connections), and the proxy is kept DEACTIVATED with its settings until
   * it is deployed again with `deploy()`. Requests of the sandboxes that use
   * it fail until then. A proxy never deployed, or being deleted, is refused
   * with HTTP 409, as is one that could not be stopped yet (send it again).
   */
  static async reset(proxyName: string, vpcName: string = DEFAULT_PROXY_VPC): Promise<ProxyInstance> {
    const { data } = await resetProxy({
      path: { vpcName, proxyName },
      throwOnError: true,
    });
    return new ProxyInstance(data);
  }

  /**
   * Restart a DEPLOYED proxy on the current version when `upgradeAvailable`
   * is true. Returns with status DEPLOYING. A proxy that is not DEPLOYED is
   * refused with HTTP 409.
   */
  static async upgrade(proxyName: string, vpcName: string = DEFAULT_PROXY_VPC): Promise<ProxyInstance> {
    const { data } = await upgradeProxy({
      path: { vpcName, proxyName },
      throwOnError: true,
    });
    return new ProxyInstance(data);
  }

  /**
   * Attach a KMS of the workspace to the proxy, which can then decrypt the
   * secrets stored with it. Attaching one already attached changes nothing.
   * A proxy has at most 5 KMS.
   */
  static async attachKms(
    proxyName: string,
    kmsName: string,
    vpcName: string = DEFAULT_PROXY_VPC
  ): Promise<ProxyInstance> {
    const { data } = await attachProxyKms({
      path: { vpcName, proxyName, kmsName },
      throwOnError: true,
    });
    return new ProxyInstance(data);
  }

  /**
   * Detach a KMS from the proxy, which can then no longer decrypt the
   * secrets stored with it. Detaching one that is not attached changes
   * nothing.
   */
  static async detachKms(
    proxyName: string,
    kmsName: string,
    vpcName: string = DEFAULT_PROXY_VPC
  ): Promise<ProxyInstance> {
    const { data } = await detachProxyKms({
      path: { vpcName, proxyName, kmsName },
      throwOnError: true,
    });
    return new ProxyInstance(data);
  }

  /**
   * Read a proxy until its status is one of `statuses` (default DEPLOYED),
   * and return it. Throws when it reaches FAILED without FAILED being
   * awaited, or when `timeoutMs` passes.
   */
  static async waitForStatus(
    proxyName: string,
    statuses: Status[] = ["DEPLOYED"],
    options: ProxyWaitOptions & { vpcName?: string } = {}
  ): Promise<ProxyInstance> {
    const timeoutMs = options.timeoutMs ?? 120_000;
    const intervalMs = options.intervalMs ?? 2_000;
    const vpcName = options.vpcName ?? DEFAULT_PROXY_VPC;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const proxy = await ProxyInstance.get(proxyName, vpcName);
      const status = proxy.status ?? "";
      if (proxy.status && statuses.includes(proxy.status)) return proxy;
      if (status === "FAILED") {
        throw new Error(`Proxy ${proxyName} is FAILED, expected ${statuses.join(" or ")}`);
      }
      if (Date.now() + intervalMs > deadline) {
        throw new Error(
          `Proxy ${proxyName} is ${status || "without status"} after ${timeoutMs}ms, expected ${statuses.join(" or ")}`
        );
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }

  /** Update this proxy. See the static `ProxyInstance.update()`. */
  async update(updates: ProxyUpdateConfiguration): Promise<ProxyInstance> {
    return ProxyInstance.update(this.name, updates, this.vpcName);
  }

  /** Delete this proxy. See the static `ProxyInstance.delete()`. */
  async delete(): Promise<Proxy> {
    return ProxyInstance.delete(this.name, this.vpcName);
  }

  /** Deploy this proxy. See the static `ProxyInstance.deploy()`. */
  async deploy(): Promise<ProxyInstance> {
    return ProxyInstance.deploy(this.name, this.vpcName);
  }

  /** Stop this proxy. See the static `ProxyInstance.reset()`. */
  async reset(): Promise<ProxyInstance> {
    return ProxyInstance.reset(this.name, this.vpcName);
  }

  /** Upgrade this proxy. See the static `ProxyInstance.upgrade()`. */
  async upgrade(): Promise<ProxyInstance> {
    return ProxyInstance.upgrade(this.name, this.vpcName);
  }

  /** Attach a KMS to this proxy. See the static `ProxyInstance.attachKms()`. */
  async attachKms(kmsName: string): Promise<ProxyInstance> {
    return ProxyInstance.attachKms(this.name, kmsName, this.vpcName);
  }

  /** Detach a KMS from this proxy. See the static `ProxyInstance.detachKms()`. */
  async detachKms(kmsName: string): Promise<ProxyInstance> {
    return ProxyInstance.detachKms(this.name, kmsName, this.vpcName);
  }

  /** Wait for this proxy to reach a status. See the static `ProxyInstance.waitForStatus()`. */
  async waitForStatus(statuses: Status[] = ["DEPLOYED"], options: ProxyWaitOptions = {}): Promise<ProxyInstance> {
    return ProxyInstance.waitForStatus(this.name, statuses, { ...options, vpcName: this.vpcName });
  }
}
