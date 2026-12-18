import {
  createVolumeTemplate,
  deleteVolumeTemplate,
  getVolumeTemplate,
  listVolumeTemplates,
  updateVolumeTemplate,
  type VolumeTemplate,
  type VolumeTemplateSource,
  type VolumeTemplateSourceFile,
} from "../client/index.js";

export type { VolumeTemplateSource, VolumeTemplateSourceFile };

/** Shorthand configuration of `VolumeTemplateInstance.create()`. */
export type VolumeTemplateCreateConfiguration = {
  /** Template name, unique in the workspace. Immutable. */
  name: string;
  /** Human-readable name. Defaults to the name. */
  displayName?: string;
  /** Labels. Keys and values must be valid Kubernetes labels. */
  labels?: Record<string, string>;
  /** Description of the template. */
  description?: string;
  /**
   * What the hosts build the template from: archives to unpack (`files`),
   * then a `command` run in a build VM of `image`, on a filesystem of `size`
   * MB. Each distinct source is a version of the template.
   */
  source: VolumeTemplateSource;
};

/**
 * A volume template built from a source: archives the hosts download and
 * unpack, then a command run in a build VM. A host builds a template the first
 * time a sandbox on it uses it, and keeps it for the next ones; nothing is
 * built when the template is created.
 *
 * Use it for an ephemeral volume of a sandbox: `volumes: [{ name, mountPath,
 * type: "ephemeral", sizeMb, template: "name" }]`, where `sizeMb` is how much
 * the sandbox can write on top of the template's data.
 *
 * The size of every version of every template counts against the account's
 * `volume_template_total_max_size` quota.
 *
 * @example
 * ```typescript
 * const template = await VolumeTemplateInstance.createIfNotExists({
 *   name: "starter-files",
 *   source: {
 *     image: "blaxel/base-image:latest",
 *     // Writes the content itself; add `files` (https url, exact byte size,
 *     // name, extract) to unpack archives of your own first.
 *     command: ["sh", "-c", "mkdir -p /data/app && echo 'built by the template' > /data/app/README.txt"],
 *     size: 1024,
 *   },
 * });
 * const sandbox = await SandboxInstance.create({
 *   region: "us-pdx-1",
 *   volumes: [{ name: "starter", mountPath: "/data", type: "ephemeral", sizeMb: 4096, template: template.name }],
 * });
 * ```
 */
export class VolumeTemplateInstance {
  constructor(private template: VolumeTemplate) {}

  /** Template metadata: name, displayName, labels, timestamps. */
  get metadata() {
    return this.template.metadata;
  }

  /** Template settings: `source`, `description`, `defaultSize`. */
  get spec() {
    return this.template.spec;
  }

  /** State when this object was fetched: `latestVersion`, `versionCount`, `status`. */
  get state() {
    return this.template.state;
  }

  /** Versions of the template, when the API returned them. */
  get versions() {
    return this.template.versions ?? [];
  }

  /** Template name, as used in a volume's `template`. */
  get name() {
    return this.template.metadata.name;
  }

  /** Source of the template's current version. */
  get source() {
    return this.template.spec.source;
  }

  /** Name of the current version: `template: "<name>:<latestVersion>"` pins it. */
  get latestVersion() {
    return this.template.state?.latestVersion;
  }

  private static toTemplate(config: VolumeTemplateCreateConfiguration | VolumeTemplate): VolumeTemplate {
    if ("metadata" in config && "spec" in config) {
      return config;
    }
    return {
      metadata: {
        name: config.name,
        displayName: config.displayName || config.name,
        labels: config.labels,
      },
      spec: {
        description: config.description,
        source: config.source,
      },
    };
  }

  /**
   * Create a template from a source. Use `createIfNotExists()` to reuse one
   * with the same name.
   *
   * @param config - `{ name, source, displayName?, labels?, description? }`, or a full `VolumeTemplate`.
   * @returns The new template.
   * @throws When a template with the name exists (HTTP 409), the source is invalid (HTTP 400),
   * or the account's template quotas are full (HTTP 429).
   */
  static async create(config: VolumeTemplateCreateConfiguration | VolumeTemplate) {
    const { data } = await createVolumeTemplate({
      body: VolumeTemplateInstance.toTemplate(config),
      throwOnError: true,
    });
    return new VolumeTemplateInstance(data);
  }

  /**
   * Get a template by name.
   *
   * @throws When no template has this name (HTTP 404).
   */
  static async get(templateName: string) {
    const { data } = await getVolumeTemplate({
      path: { volumeTemplateName: templateName },
      throwOnError: true,
    });
    return new VolumeTemplateInstance(data);
  }

  /** List the workspace's templates. */
  static async list() {
    const { data } = await listVolumeTemplates({ throwOnError: true });
    return data.map((template) => new VolumeTemplateInstance(template));
  }

  /**
   * Replace a template's source. A source that differs from every existing
   * version becomes a new version and the template's current one; sandboxes
   * already created keep the version they were created with.
   *
   * @param templateName - The template name.
   * @param source - The new source.
   * @returns The updated template.
   * @throws When the version quota or the storage quota is full (HTTP 429).
   */
  static async update(templateName: string, source: VolumeTemplateSource) {
    const current = await VolumeTemplateInstance.get(templateName);
    const { data } = await updateVolumeTemplate({
      path: { volumeTemplateName: templateName },
      body: {
        metadata: current.metadata,
        spec: { ...current.spec, source },
      },
      throwOnError: true,
    });
    return new VolumeTemplateInstance(data);
  }

  /** Replace this template's source. See the static `VolumeTemplateInstance.update()`. */
  async update(source: VolumeTemplateSource) {
    return await VolumeTemplateInstance.update(this.name, source);
  }

  /**
   * Delete a template and every version of it. Hosts drop their copies as
   * they need the room; sandboxes that run from it keep their data.
   */
  static async delete(templateName: string) {
    const { data } = await deleteVolumeTemplate({
      path: { volumeTemplateName: templateName },
      throwOnError: true,
    });
    return data;
  }

  /** Delete this template. */
  async delete() {
    return await VolumeTemplateInstance.delete(this.name);
  }

  /**
   * Create a template, or return the existing one with the same name as it
   * is: a different `source` in `config` is not applied (use `update()`).
   */
  static async createIfNotExists(config: VolumeTemplateCreateConfiguration | VolumeTemplate) {
    try {
      return await VolumeTemplateInstance.create(config);
    } catch (e) {
      const code = typeof e === "object" && e !== null && "code" in e ? e.code : undefined;
      if (code === 409 || code === "RESOURCE_ALREADY_EXISTS") {
        return await VolumeTemplateInstance.get(VolumeTemplateInstance.toTemplate(config).metadata.name);
      }
      throw e;
    }
  }
}
