import type {
  Finding,
  RuntimeContainerSpec,
  RuntimeImageOverride,
  RuntimeImageSpec,
  RuntimePortSpec,
  RuntimeRestartPolicy,
  RuntimeSecretBinding,
  RuntimeVolumeSpec,
  SecretConsumerKind,
  SecretWrapperKind,
} from "./types.ts";

const RECIPE_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const IMAGE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/;
const TOOL_RE = /^[a-z0-9][a-z0-9._-]*(?:@[A-Za-z0-9][A-Za-z0-9._-]*)?$/;
const NAME_RE = /^[a-z0-9][a-z0-9.-]*$/;
const INSTANCE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const USER_RE = /^(?:[a-z_][a-z0-9_-]*|[1-9]\d*(?::\d+)?)$/;
const SIZE_RE = /^\d+(?:b|k|m|g|kb|mb|gb)?$/i;
const EXEC_RE = /^[A-Za-z0-9./][A-Za-z0-9._/-]*$/;
const BIND_RE = /^[A-Za-z0-9.:\[\]-]+$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SECRET_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;
const FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SHELL_COMMANDS = new Set(["sh", "bash", "zsh", "dash", "fish", "cmd", "powershell", "pwsh", "env", "sudo"]);
const RESTART_POLICIES: RuntimeRestartPolicy[] = ["no", "always", "on-failure", "unless-stopped"];
const CONSUMERS: SecretConsumerKind[] = ["env-at-startup", "wrapper", "ssh-deploy-key"];
const WRAPPERS: SecretWrapperKind[] = ["gh", "git", "gh-git"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasSafeSegments(value: string): boolean {
  return !value.includes("..") && !value.includes("\0");
}

export function isShellFreeExecutable(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) return false;
  if (/\s/.test(value) || !EXEC_RE.test(value)) return false;
  let rest = value;
  if (rest.startsWith("./")) rest = rest.slice(2);
  const parts = rest.split("/");
  if (rest.startsWith("/")) {
    parts.shift();
  }
  if (parts.length === 0 || parts.some((part) => part === "" || part === "." || part === "..")) {
    return false;
  }
  const base = (parts[parts.length - 1] ?? "").toLowerCase();
  if (base.length === 0 || SHELL_COMMANDS.has(base)) return false;
  return true;
}

function errorFinding(
  findings: Finding[],
  bot: string,
  code: string,
  field: string,
  message: string,
): void {
  findings.push({ code, severity: "error", bot, field, message });
}

function allowedKeys(
  record: Record<string, unknown>,
  allowed: string[],
  bot: string,
  fieldPrefix: string,
  findings: Finding[],
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      errorFinding(
        findings,
        bot,
        "runtime.unknown-field",
        `${fieldPrefix}.${key}`,
        `Unknown field "${key}" in ${fieldPrefix}`,
      );
    }
  }
}

export interface RuntimeProvisioningParseOptions {
  adapter: string;
  bot: string;
  declaredSecrets: string[] | undefined;
}

export interface RuntimeProvisioningParseResult {
  image?: RuntimeImageSpec;
  container?: RuntimeContainerSpec;
  ports?: RuntimePortSpec[];
  volumes?: RuntimeVolumeSpec[];
  env?: Record<string, string>;
  secretBindings?: RuntimeSecretBinding[];
  findings: Finding[];
}

export function parseRuntimeProvisioning(
  rawRuntime: Record<string, unknown>,
  options: RuntimeProvisioningParseOptions,
): RuntimeProvisioningParseResult {
  const findings: Finding[] = [];
  const { adapter, bot } = options;
  let image: RuntimeImageSpec | undefined;
  let container: RuntimeContainerSpec | undefined;
  let ports: RuntimePortSpec[] | undefined;
  let volumes: RuntimeVolumeSpec[] | undefined;
  let env: Record<string, string> | undefined;
  let secretBindings: RuntimeSecretBinding[] | undefined;

  if (rawRuntime.image !== undefined) {
    const rawImage = rawRuntime.image;
    if (typeof rawImage === "string") {
      if (!RECIPE_RE.test(rawImage) || !hasSafeSegments(rawImage)) {
        errorFinding(findings, bot, "runtime.image.recipe", "runtime.image", "image recipe must be a safe non-empty recipe identifier");
      } else {
        image = { recipe: rawImage };
      }
    } else if (!isRecord(rawImage)) {
      errorFinding(findings, bot, "runtime.image", "runtime.image", "image must be a recipe string or a mapping with recipe/override");
    } else {
      allowedKeys(rawImage, ["recipe", "override"], bot, "runtime.image", findings);
      const recipe = rawImage.recipe;
      let valid = true;
      if (typeof recipe !== "string" || !RECIPE_RE.test(recipe) || !hasSafeSegments(recipe)) {
        errorFinding(findings, bot, "runtime.image.recipe", "runtime.image.recipe", "image.recipe must be a safe non-empty recipe identifier");
        valid = false;
      }
      let override: RuntimeImageOverride | undefined;
      if (rawImage.override !== undefined) {
        if (!isRecord(rawImage.override)) {
          errorFinding(findings, bot, "runtime.image.override", "runtime.image.override", "image.override must be a mapping");
          valid = false;
        } else {
          allowedKeys(rawImage.override, ["base", "tools"], bot, "runtime.image.override", findings);
          const parsedOverride: RuntimeImageOverride = {};
          if (rawImage.override.base !== undefined) {
            if (
              typeof rawImage.override.base !== "string" ||
              !IMAGE_REF_RE.test(rawImage.override.base) ||
              !hasSafeSegments(rawImage.override.base)
            ) {
              errorFinding(findings, bot, "runtime.image.override.base", "runtime.image.override.base", "override.base must be a safe image reference");
              valid = false;
            } else {
              parsedOverride.base = rawImage.override.base;
            }
          }
          if (rawImage.override.tools !== undefined) {
            if (!Array.isArray(rawImage.override.tools)) {
              errorFinding(findings, bot, "runtime.image.override.tools", "runtime.image.override.tools", "override.tools must be a list of tool profile identifiers");
              valid = false;
            } else {
              const tools: string[] = [];
              const seen = new Set<string>();
              rawImage.override.tools.forEach((tool, index) => {
                if (typeof tool !== "string" || !TOOL_RE.test(tool)) {
                  errorFinding(findings, bot, "runtime.image.override.tools", `runtime.image.override.tools[${index}]`, "tool profile must be a lowercase identifier");
                  valid = false;
                } else if (seen.has(tool)) {
                  errorFinding(findings, bot, "runtime.image.override.tools", `runtime.image.override.tools[${index}]`, `duplicate tool profile "${tool}"`);
                  valid = false;
                } else {
                  seen.add(tool);
                  tools.push(tool);
                }
              });
              if (tools.length > 0) parsedOverride.tools = tools;
            }
          }
          if (Object.keys(parsedOverride).length > 0) override = parsedOverride;
        }
      }
      if (valid && typeof recipe === "string") {
        image = override !== undefined ? { recipe, override } : { recipe };
      }
    }
  }

  if (rawRuntime.container !== undefined) {
    if (!isRecord(rawRuntime.container)) {
      errorFinding(findings, bot, "runtime.container", "runtime.container", "container must be a mapping");
    } else {
      const raw = rawRuntime.container;
      allowedKeys(
        raw,
        ["name", "hostname", "instanceId", "user", "restart", "shmSize", "memoryMax", "memorySwapMax", "command", "args"],
        bot,
        "runtime.container",
        findings,
      );
      const parsed: RuntimeContainerSpec = {};
      let valid = true;
      for (const field of ["name", "hostname"] as const) {
        if (raw[field] !== undefined) {
          if (typeof raw[field] !== "string" || !NAME_RE.test(raw[field])) {
            errorFinding(findings, bot, "runtime.container.name", `runtime.container.${field}`, `${field} must be a lowercase DNS-style container name`);
            valid = false;
          } else {
            parsed[field] = raw[field];
          }
        }
      }
      if (raw.instanceId !== undefined) {
        if (typeof raw.instanceId !== "string" || !INSTANCE_RE.test(raw.instanceId)) {
          errorFinding(findings, bot, "runtime.container.instance-id", "runtime.container.instanceId", "instanceId must be a safe identifier");
          valid = false;
        } else {
          parsed.instanceId = raw.instanceId;
        }
      }
      if (raw.user !== undefined) {
        if (
          typeof raw.user !== "string" ||
          !USER_RE.test(raw.user) ||
          raw.user === "root" ||
          raw.user === "0" ||
          raw.user.startsWith("0:")
        ) {
          errorFinding(findings, bot, "runtime.container.user", "runtime.container.user", "user must be a non-root username or non-zero uid (optionally uid:gid)");
          valid = false;
        } else {
          parsed.user = raw.user;
        }
      }
      if (raw.restart !== undefined) {
        if (typeof raw.restart !== "string" || !RESTART_POLICIES.includes(raw.restart as RuntimeRestartPolicy)) {
          errorFinding(findings, bot, "runtime.container.restart", "runtime.container.restart", `restart must be one of ${RESTART_POLICIES.join(", ")}`);
          valid = false;
        } else {
          parsed.restart = raw.restart as RuntimeRestartPolicy;
        }
      }
      for (const field of ["shmSize", "memoryMax", "memorySwapMax"] as const) {
        if (raw[field] !== undefined) {
          if (typeof raw[field] !== "string" || !SIZE_RE.test(raw[field])) {
            errorFinding(findings, bot, "runtime.container.size", `runtime.container.${field}`, `${field} must be a size like 1gb, 512mb, 0`);
            valid = false;
          } else {
            parsed[field] = raw[field];
          }
        }
      }
      if (raw.command !== undefined) {
        if (!isShellFreeExecutable(raw.command)) {
          errorFinding(findings, bot, "runtime.container.command", "runtime.container.command", "command must be a safe executable name/path without whitespace or shell operators; shell interpreters are rejected");
          valid = false;
        } else {
          parsed.command = raw.command;
        }
      }
      if (raw.args !== undefined) {
        if (!Array.isArray(raw.args)) {
          errorFinding(findings, bot, "runtime.container.args", "runtime.container.args", "args must be a list of strings");
          valid = false;
        } else {
          const args: string[] = [];
          raw.args.forEach((arg, index) => {
            if (typeof arg !== "string" || arg.includes("\0")) {
              errorFinding(findings, bot, "runtime.container.args", `runtime.container.args[${index}]`, "args entries must be strings without NUL bytes");
              valid = false;
            } else {
              args.push(arg);
            }
          });
          if (valid || args.length === raw.args.length) parsed.args = args;
        }
      }
      if (valid) container = parsed;
    }
  }

  if (rawRuntime.env !== undefined) {
    if (!isRecord(rawRuntime.env)) {
      errorFinding(findings, bot, "runtime.env", "runtime.env", "env must be a mapping of key to non-secret string value");
    } else {
      const parsed: Record<string, string> = {};
      let valid = true;
      for (const [key, value] of Object.entries(rawRuntime.env).sort(([a], [b]) => a.localeCompare(b))) {
        if (!ENV_KEY_RE.test(key)) {
          errorFinding(findings, bot, "runtime.env.key", `runtime.env.${key}`, "env key must match [A-Za-z_][A-Za-z0-9_]*");
          valid = false;
        }
        if (typeof value !== "string" || value.includes("\0")) {
          errorFinding(findings, bot, "runtime.env.value", `runtime.env.${key}`, "env value must be a string without NUL bytes (use secretBindings for secret values)");
          valid = false;
        } else {
          parsed[key] = value;
        }
      }
      if (valid) env = parsed;
    }
  }

  if (rawRuntime.ports !== undefined) {
    if (!Array.isArray(rawRuntime.ports)) {
      errorFinding(findings, bot, "runtime.ports", "runtime.ports", "ports must be a list of {bind?, publish, target, protocol?}");
    } else {
      const parsed: RuntimePortSpec[] = [];
      const seen = new Map<string, number>();
      let valid = true;
      rawRuntime.ports.forEach((rawPort, index) => {
        const field = `runtime.ports[${index}]`;
        if (!isRecord(rawPort)) {
          errorFinding(findings, bot, "runtime.port", field, "port entry must be a mapping");
          valid = false;
          return;
        }
        allowedKeys(rawPort, ["bind", "publish", "target", "protocol"], bot, field, findings);
        const publish = rawPort.publish;
        const target = rawPort.target;
        const protocol = rawPort.protocol === undefined ? "tcp" : rawPort.protocol;
        if (typeof publish !== "number" || !Number.isInteger(publish) || publish < 1 || publish > 65535) {
          errorFinding(findings, bot, "runtime.port", `${field}.publish`, "publish must be an integer 1-65535");
          valid = false;
        }
        if (typeof target !== "number" || !Number.isInteger(target) || target < 1 || target > 65535) {
          errorFinding(findings, bot, "runtime.port", `${field}.target`, "target must be an integer 1-65535");
          valid = false;
        }
        if (protocol !== "tcp" && protocol !== "udp") {
          errorFinding(findings, bot, "runtime.port.protocol", `${field}.protocol`, 'protocol must be "tcp" or "udp"');
          valid = false;
        }
        let bind: string | undefined;
        if (rawPort.bind !== undefined) {
          if (typeof rawPort.bind !== "string" || !BIND_RE.test(rawPort.bind)) {
            errorFinding(findings, bot, "runtime.port.bind", `${field}.bind`, "bind must be a safe IP address or hostname");
            valid = false;
          } else {
            bind = rawPort.bind;
          }
        }
        if (
          adapter === "orca" &&
          typeof publish === "number" &&
          typeof target === "number" &&
          publish !== target
        ) {
          errorFinding(findings, bot, "runtime.port.parity", field, "Orca runtime requires host/container port parity (publish must equal target)");
          valid = false;
        }
        if (typeof publish === "number" && typeof protocol === "string") {
          const key = `${bind ?? "*"}|${protocol}|${publish}`;
          if (seen.has(key)) {
            errorFinding(findings, bot, "runtime.port.duplicate", field, `duplicate host port binding ${key}`);
            valid = false;
          } else {
            seen.set(key, index);
          }
        }
        if (
          valid &&
          typeof publish === "number" &&
          typeof target === "number" &&
          (protocol === "tcp" || protocol === "udp")
        ) {
          const port: RuntimePortSpec = { publish, target, protocol };
          if (bind !== undefined) port.bind = bind;
          parsed.push(port);
        }
      });
      if (valid) ports = parsed;
    }
  }

  if (rawRuntime.volumes !== undefined) {
    if (!Array.isArray(rawRuntime.volumes)) {
      errorFinding(findings, bot, "runtime.volumes", "runtime.volumes", "volumes must be a list of {type?, source, target, readOnly?}");
    } else {
      const parsed: RuntimeVolumeSpec[] = [];
      const targets = new Set<string>();
      let valid = true;
      rawRuntime.volumes.forEach((rawVolume, index) => {
        const field = `runtime.volumes[${index}]`;
        if (!isRecord(rawVolume)) {
          errorFinding(findings, bot, "runtime.volume", field, "volume entry must be a mapping");
          valid = false;
          return;
        }
        allowedKeys(rawVolume, ["type", "source", "target", "readOnly"], bot, field, findings);
        let type: "bind" | "volume" = "bind";
        if (rawVolume.type !== undefined) {
          if (rawVolume.type !== "bind" && rawVolume.type !== "volume") {
            errorFinding(findings, bot, "runtime.volume.type", `${field}.type`, 'volume type must be "bind" or "volume"');
            valid = false;
          } else {
            type = rawVolume.type;
          }
        }
        const source = rawVolume.source;
        if (typeof source !== "string" || source.length === 0 || source.includes("\0") || !hasSafeSegments(source)) {
          errorFinding(findings, bot, "runtime.volume.source", `${field}.source`, "volume source must be a safe non-empty path or named volume");
          valid = false;
        } else if (type === "bind" && !source.startsWith("/")) {
          errorFinding(findings, bot, "runtime.volume.source", `${field}.source`, "bind volume source must be an absolute host path");
          valid = false;
        } else if (type === "volume" && !FILE_NAME_RE.test(source)) {
          errorFinding(findings, bot, "runtime.volume.source", `${field}.source`, "named volume source must be a safe identifier");
          valid = false;
        }
        const target = rawVolume.target;
        if (
          typeof target !== "string" ||
          !target.startsWith("/") ||
          target.includes("\0") ||
          target.split("/").includes("..")
        ) {
          errorFinding(findings, bot, "runtime.volume.target", `${field}.target`, "volume target must be an absolute container path without .. segments");
          valid = false;
        } else if (targets.has(target)) {
          errorFinding(findings, bot, "runtime.volume.duplicate", `${field}.target`, `duplicate volume target "${target}"`);
          valid = false;
        } else {
          targets.add(target);
        }
        let readOnly: boolean | undefined;
        if (rawVolume.readOnly !== undefined) {
          if (typeof rawVolume.readOnly !== "boolean") {
            errorFinding(findings, bot, "runtime.volume.read-only", `${field}.readOnly`, "readOnly must be a boolean");
            valid = false;
          } else {
            readOnly = rawVolume.readOnly;
          }
        }
        if (valid && typeof source === "string" && typeof target === "string") {
          const volume: RuntimeVolumeSpec = { type, source, target };
          if (readOnly !== undefined) volume.readOnly = readOnly;
          parsed.push(volume);
        }
      });
      if (valid) volumes = parsed;
    }
  }

  const declared = new Set(options.declaredSecrets ?? []);
  if (rawRuntime.secretBindings !== undefined) {
    if (!Array.isArray(rawRuntime.secretBindings)) {
      errorFinding(findings, bot, "runtime.secret-bindings", "runtime.secretBindings", "secretBindings must be a list");
    } else {
      const bindings: RuntimeSecretBinding[] = [];
      const seenSecrets = new Set<string>();
      const destinations = new Map<string, number>();
      const envNames = new Map<string, number>();
      let valid = true;
      rawRuntime.secretBindings.forEach((rawBinding, index) => {
        const field = `runtime.secretBindings[${index}]`;
        if (!isRecord(rawBinding)) {
          errorFinding(findings, bot, "runtime.secret-binding", field, "secret binding must be a mapping");
          valid = false;
          return;
        }
        allowedKeys(
          rawBinding,
          ["secret", "targetDir", "fileName", "readOnly", "consumer", "envName", "wrapperKind", "knownHostsSecret"],
          bot,
          field,
          findings,
        );
        const secret = rawBinding.secret;
        if (typeof secret !== "string" || !SECRET_NAME_RE.test(secret)) {
          errorFinding(findings, bot, "runtime.secret-binding.secret", `${field}.secret`, "secret must be a lowercase secret name");
          valid = false;
        } else if (!declared.has(secret)) {
          errorFinding(findings, bot, "runtime.secret-binding.unknown-secret", `${field}.secret`, `secret "${secret}" is not declared in runtime.secrets`);
          valid = false;
        } else if (seenSecrets.has(secret)) {
          errorFinding(findings, bot, "runtime.secret-binding.duplicate", `${field}.secret`, `duplicate binding for secret "${secret}"`);
          valid = false;
        } else {
          seenSecrets.add(secret);
        }
        const targetDir = rawBinding.targetDir;
        if (
          typeof targetDir !== "string" ||
          !targetDir.startsWith("/") ||
          targetDir.includes("\0") ||
          targetDir.split("/").includes("..")
        ) {
          errorFinding(findings, bot, "runtime.secret-binding.target-dir", `${field}.targetDir`, "targetDir must be an absolute container path without .. segments");
          valid = false;
        }
        const fileName = rawBinding.fileName;
        if (typeof fileName !== "string" || !FILE_NAME_RE.test(fileName) || fileName === "." || fileName === "..") {
          errorFinding(findings, bot, "runtime.secret-binding.file-name", `${field}.fileName`, "fileName must be a safe filename without slashes");
          valid = false;
        } else if (typeof targetDir === "string") {
          const dest = `${targetDir.replace(/\/$/, "")}/${fileName}`;
          if (destinations.has(dest)) {
            errorFinding(findings, bot, "runtime.secret-binding.conflict", `${field}`, `duplicate secret destination "${dest}"`);
            valid = false;
          } else {
            destinations.set(dest, index);
          }
        }
        let readOnly = true;
        if (rawBinding.readOnly !== undefined) {
          if (typeof rawBinding.readOnly !== "boolean") {
            errorFinding(findings, bot, "runtime.secret-binding.read-only", `${field}.readOnly`, "readOnly must be a boolean");
            valid = false;
          } else if (rawBinding.readOnly !== true) {
            errorFinding(findings, bot, "runtime.secret-binding.read-only", `${field}.readOnly`, "secret bindings must be readOnly: true");
            valid = false;
          }
        }
        const consumer = rawBinding.consumer;
        if (typeof consumer !== "string" || !CONSUMERS.includes(consumer as SecretConsumerKind)) {
          errorFinding(findings, bot, "runtime.secret-binding.consumer", `${field}.consumer`, `consumer must be one of ${CONSUMERS.join(", ")}`);
          valid = false;
        }
        let envName: string | undefined;
        let wrapperKind: SecretWrapperKind | undefined;
        let knownHostsSecret: string | undefined;
        if (consumer === "env-at-startup") {
          if (rawBinding.wrapperKind !== undefined || rawBinding.knownHostsSecret !== undefined) {
            errorFinding(findings, bot, "runtime.secret-binding.fields", field, "env-at-startup binding only accepts envName");
            valid = false;
          }
          if (typeof rawBinding.envName !== "string" || !ENV_KEY_RE.test(rawBinding.envName)) {
            errorFinding(findings, bot, "runtime.secret-binding.env-name", `${field}.envName`, "envName must match [A-Za-z_][A-Za-z0-9_]*");
            valid = false;
          } else {
            envName = rawBinding.envName;
            if (envNames.has(envName)) {
              errorFinding(findings, bot, "runtime.secret-binding.env-conflict", `${field}.envName`, `duplicate envName "${envName}"`);
              valid = false;
            } else if (env !== undefined && Object.prototype.hasOwnProperty.call(env, envName)) {
              errorFinding(findings, bot, "runtime.secret-binding.env-conflict", `${field}.envName`, `envName "${envName}" collides with runtime.env`);
              valid = false;
            } else {
              envNames.set(envName, index);
            }
          }
        } else if (consumer === "wrapper") {
          if (rawBinding.envName !== undefined || rawBinding.knownHostsSecret !== undefined) {
            errorFinding(findings, bot, "runtime.secret-binding.fields", field, "wrapper binding only accepts wrapperKind");
            valid = false;
          }
          if (rawBinding.wrapperKind !== undefined) {
            if (typeof rawBinding.wrapperKind !== "string" || !WRAPPERS.includes(rawBinding.wrapperKind as SecretWrapperKind)) {
              errorFinding(findings, bot, "runtime.secret-binding.wrapper-kind", `${field}.wrapperKind`, `wrapperKind must be one of ${WRAPPERS.join(", ")}`);
              valid = false;
            } else {
              wrapperKind = rawBinding.wrapperKind as SecretWrapperKind;
            }
          } else {
            wrapperKind = "gh-git";
          }
        } else if (consumer === "ssh-deploy-key") {
          if (rawBinding.envName !== undefined || rawBinding.wrapperKind !== undefined) {
            errorFinding(findings, bot, "runtime.secret-binding.fields", field, "ssh-deploy-key binding only accepts knownHostsSecret");
            valid = false;
          }
          const known = rawBinding.knownHostsSecret;
          if (typeof known !== "string" || !SECRET_NAME_RE.test(known)) {
            errorFinding(findings, bot, "runtime.secret-binding.known-hosts", `${field}.knownHostsSecret`, "knownHostsSecret must be a lowercase secret name");
            valid = false;
          } else if (!declared.has(known)) {
            errorFinding(findings, bot, "runtime.secret-binding.known-hosts", `${field}.knownHostsSecret`, `secret "${known}" is not declared in runtime.secrets`);
            valid = false;
          } else if (typeof secret === "string" && known === secret) {
            errorFinding(findings, bot, "runtime.secret-binding.known-hosts", `${field}.knownHostsSecret`, "knownHostsSecret must differ from the deploy key secret");
            valid = false;
          } else {
            knownHostsSecret = known;
          }
        }
        if (valid) {
          const binding: RuntimeSecretBinding = {
            secret: secret as string,
            targetDir: targetDir as string,
            fileName: fileName as string,
            readOnly,
            consumer: consumer as SecretConsumerKind,
          };
          if (envName !== undefined) binding.envName = envName;
          if (wrapperKind !== undefined) binding.wrapperKind = wrapperKind;
          if (knownHostsSecret !== undefined) binding.knownHostsSecret = knownHostsSecret;
          bindings.push(binding);
        }
      });
      if (valid) secretBindings = bindings;
    }
  }

  const hasProvisioningFields =
    rawRuntime.image !== undefined ||
    rawRuntime.container !== undefined ||
    rawRuntime.ports !== undefined ||
    rawRuntime.volumes !== undefined ||
    rawRuntime.env !== undefined ||
    rawRuntime.secretBindings !== undefined;
  if (adapter === "local" && hasProvisioningFields) {
    findings.push({
      code: "runtime.local-ignored",
      severity: "warning",
      bot,
      field: "runtime",
      message: "Provisioning fields (image/container/ports/volumes/env/secretBindings) are ignored by the local reference adapter; use a live adapter to apply them",
    });
  }

  const result: RuntimeProvisioningParseResult = { findings };
  if (image !== undefined) result.image = image;
  if (container !== undefined) result.container = container;
  if (ports !== undefined) result.ports = ports;
  if (volumes !== undefined) result.volumes = volumes;
  if (env !== undefined) result.env = env;
  if (secretBindings !== undefined) result.secretBindings = secretBindings;
  return result;
}
