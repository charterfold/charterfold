import { isValidCron } from "./cron.ts";
import { parseMcpServerMap } from "./mcp.ts";
import { isShellFreeExecutable, parseRuntimeProvisioning } from "./runtime.ts";
import type {
  BotJobSpec,
  BotSpec,
  Finding,
  JobPrecheckSpec,
  ModelPolicy,
  RuntimeContainerSpec,
  RuntimeImageSpec,
  RuntimePortSpec,
  RuntimeSecretBinding,
  RuntimeVolumeSpec,
} from "./types.ts";

const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const JOB_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._()&:+-]*$/;
const ADAPTER_RE = /^[a-z0-9][a-z0-9._-]*$/;
const SECRET_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;
const JOB_AGENT_RE = /^[a-z0-9][a-z0-9._-]*$/;
const JOB_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
const JOB_EFFORT_RE = /^[a-z0-9][a-z0-9._-]*$/;
const BOT_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

export interface ParsedBotSpec {
  spec: BotSpec | null;
  findings: Finding[];
}

export function parseBotSpec(raw: unknown, expectedName: string): ParsedBotSpec {
  const findings: Finding[] = [];
  const error = (code: string, field: string, message: string): void => {
    findings.push({ code, severity: "error", bot: expectedName, field, message });
  };

  if (!isRecord(raw)) {
    error("spec.not-object", "file", "Bot spec must be a YAML mapping");
    return { spec: null, findings };
  }

  if (raw.apiVersion !== "bots/v1alpha1") {
    error("spec.api-version", "apiVersion", 'apiVersion must be "bots/v1alpha1"');
  }
  if (raw.kind !== "Bot") {
    error("spec.kind", "kind", 'kind must be "Bot"');
  }

  let name = "";
  let repo: string | undefined;
  let githubIdentity: string | undefined;
  let forge: string | undefined;
  let gitHost: string | undefined;
  let identity: string | undefined;
  if (!isRecord(raw.metadata)) {
    error("spec.metadata", "metadata", "metadata mapping is required");
  } else {
    const metadata = raw.metadata;
    const rawName = metadata.name;
    if (!nonEmptyString(rawName) || !NAME_RE.test(rawName)) {
      error(
        "spec.metadata.name",
        "metadata.name",
        "metadata.name must be a lowercase DNS-style label ([a-z0-9][a-z0-9-]*)",
      );
    } else {
      name = rawName;
      if (name !== expectedName) {
        error(
          "spec.metadata.name-mismatch",
          "metadata.name",
          `metadata.name "${name}" must match the spec file stem "${expectedName}"`,
        );
      }
    }
    if (metadata.repo !== undefined) {
      if (!nonEmptyString(metadata.repo)) {
        error("spec.metadata.repo", "metadata.repo", "metadata.repo must be a non-empty string");
      } else {
        repo = metadata.repo.trim();
      }
    }
    if (metadata.githubIdentity !== undefined) {
      if (!nonEmptyString(metadata.githubIdentity)) {
        error(
          "spec.metadata.githubIdentity",
          "metadata.githubIdentity",
          "metadata.githubIdentity must be a non-empty string",
        );
      } else {
        githubIdentity = metadata.githubIdentity.trim();
      }
    }
    if (metadata.forge !== undefined) {
      if (
        typeof metadata.forge !== "string" ||
        !/^[a-z0-9][a-z0-9._-]*$/.test(metadata.forge.trim())
      ) {
        error(
          "spec.metadata.forge",
          "metadata.forge",
          "metadata.forge must be a lowercase identifier ([a-z0-9][a-z0-9._-]*)",
        );
      } else {
        forge = metadata.forge.trim();
      }
    }
    if (metadata.gitHost !== undefined) {
      if (
        typeof metadata.gitHost !== "string" ||
        metadata.gitHost.trim() === "" ||
        !/^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/.test(metadata.gitHost.trim())
      ) {
        error(
          "spec.metadata.gitHost",
          "metadata.gitHost",
          "metadata.gitHost must be a safe host or URL without whitespace",
        );
      } else {
        gitHost = metadata.gitHost.trim();
      }
    }
    if (metadata.identity !== undefined) {
      if (!nonEmptyString(metadata.identity)) {
        error(
          "spec.metadata.identity",
          "metadata.identity",
          "metadata.identity must be a non-empty string",
        );
      } else {
        identity = metadata.identity.trim();
      }
    }
    if (
      identity !== undefined &&
      githubIdentity !== undefined &&
      identity !== githubIdentity
    ) {
      error(
        "spec.metadata.identity-conflict",
        "metadata.identity",
        "metadata.identity and metadata.githubIdentity must match when both are set",
      );
    }
  }

  let adapter = "";
  let placement: string | undefined;
  let botName: string | undefined;
  let secrets: string[] | undefined;
  let image: RuntimeImageSpec | undefined;
  let container: RuntimeContainerSpec | undefined;
  let ports: RuntimePortSpec[] | undefined;
  let volumes: RuntimeVolumeSpec[] | undefined;
  let env: Record<string, string> | undefined;
  let secretBindings: RuntimeSecretBinding[] | undefined;
  if (!isRecord(raw.runtime)) {
    error("spec.runtime", "runtime", "runtime mapping is required");
  } else {
    const runtime = raw.runtime;
    const rawAdapter = runtime.adapter;
    if (!nonEmptyString(rawAdapter) || !ADAPTER_RE.test(rawAdapter)) {
      error(
        "runtime.adapter",
        "runtime.adapter",
        "runtime.adapter must be a non-empty lowercase identifier",
      );
    } else {
      adapter = rawAdapter;
    }
    if (runtime.placement !== undefined) {
      if (!nonEmptyString(runtime.placement)) {
        error("runtime.placement", "runtime.placement", "runtime.placement must be a non-empty string");
      } else {
        placement = runtime.placement.trim();
      }
    }
    if (runtime.botName !== undefined) {
      if (typeof runtime.botName !== "string" || !BOT_NAME_RE.test(runtime.botName)) {
        error(
          "runtime.bot-name",
          "runtime.botName",
          "runtime.botName must be a safe lowercase runtime bot-folder alias",
        );
      } else {
        botName = runtime.botName;
      }
    }
    if (runtime.secrets !== undefined) {
      if (!Array.isArray(runtime.secrets)) {
        error("runtime.secrets", "runtime.secrets", "runtime.secrets must be a list of secret names");
      } else {
        const seenSecrets = new Set<string>();
        let valid = true;
        runtime.secrets.forEach((rawSecret, index) => {
          const field = `runtime.secrets[${index}]`;
          if (!nonEmptyString(rawSecret) || !SECRET_NAME_RE.test(rawSecret)) {
            error(
              "runtime.secrets",
              field,
              "Secret name must be a lowercase identifier ([a-z0-9][a-z0-9._-]*)",
            );
            valid = false;
          } else if (seenSecrets.has(rawSecret)) {
            error("runtime.secrets", field, `Duplicate secret name "${rawSecret}"`);
            valid = false;
          } else {
            seenSecrets.add(rawSecret);
          }
        });
        if (valid) secrets = runtime.secrets.map((secret) => secret as string);
      }
    }
    const provisioning = parseRuntimeProvisioning(runtime, {
      adapter,
      bot: expectedName,
      declaredSecrets: secrets,
    });
    findings.push(...provisioning.findings);
    image = provisioning.image;
    container = provisioning.container;
    ports = provisioning.ports;
    volumes = provisioning.volumes;
    env = provisioning.env;
    secretBindings = provisioning.secretBindings;
  }

  let modelPolicy: ModelPolicy | undefined;
  if (raw.modelPolicy === "shared") {
    modelPolicy = "shared";
  } else if (isRecord(raw.modelPolicy) && nonEmptyString(raw.modelPolicy.model)) {
    const policy: { model: string; effort?: string } = { model: raw.modelPolicy.model.trim() };
    if (raw.modelPolicy.effort !== undefined) {
      if (typeof raw.modelPolicy.effort !== "string" || !JOB_EFFORT_RE.test(raw.modelPolicy.effort.trim())) {
        error(
          "spec.model-policy",
          "modelPolicy.effort",
          "modelPolicy.effort must be a lowercase identifier",
        );
      } else {
        policy.effort = raw.modelPolicy.effort.trim();
      }
    }
    modelPolicy = policy;
  } else {
    error(
      "spec.model-policy",
      "modelPolicy",
      'modelPolicy must be "shared" or a mapping with a non-empty "model"',
    );
  }

  let charter: string | undefined;
  const jobs: BotJobSpec[] = [];
  if (!isRecord(raw.prompts)) {
    error("spec.prompts", "prompts", "prompts mapping is required");
  } else {
    const prompts = raw.prompts;
    if (!nonEmptyString(prompts.charter)) {
      error("spec.prompts.charter", "prompts.charter", "prompts.charter must be a non-empty prompt path");
    } else {
      charter = prompts.charter.trim();
    }
    if (prompts.jobs !== undefined) {
      if (!Array.isArray(prompts.jobs)) {
        error("spec.prompts.jobs", "prompts.jobs", "prompts.jobs must be a list");
      } else {
        const seenJobs = new Set<string>();
        prompts.jobs.forEach((rawJob, index) => {
          const field = `prompts.jobs[${index}]`;
          if (!isRecord(rawJob)) {
            error("job.not-object", field, "Each job must be a mapping");
            return;
          }
          let jobName: string | undefined;
          let schedule: string | undefined;
          let prompt: string | undefined;
          let timezone: string | undefined;
          let agent: string | undefined;
          let model: string | undefined;
          let effort: string | undefined;
          let runsIn: "new" | "existing" | undefined;
          let precheck: JobPrecheckSpec | undefined;
          let enabled: boolean | undefined;

          const rawJobName = rawJob.name;
          if (
            !nonEmptyString(rawJobName) ||
            rawJobName !== rawJobName.trim() ||
            !JOB_NAME_RE.test(rawJobName)
          ) {
            error(
              "job.name",
              `${field}.name`,
              "Job name must be a non-empty label using letters, digits, spaces or ._()&:+-",
            );
          } else if (seenJobs.has(rawJobName)) {
            error("job.duplicate-name", `${field}.name`, `Duplicate job name "${rawJobName}"`);
          } else {
            seenJobs.add(rawJobName);
            jobName = rawJobName;
          }

          const rawSchedule = rawJob.schedule;
          if (typeof rawSchedule !== "string" || rawSchedule.trim() === "") {
            error("job.schedule", `${field}.schedule`, "Job schedule is required (5-field cron)");
          } else if (!isValidCron(rawSchedule)) {
            error(
              "job.schedule",
              `${field}.schedule`,
              `Invalid 5-field cron schedule ${JSON.stringify(rawSchedule)}`,
            );
          } else {
            schedule = rawSchedule.trim();
          }

          if (!nonEmptyString(rawJob.prompt)) {
            error("job.prompt", `${field}.prompt`, "Job prompt must be a non-empty prompt path");
          } else {
            prompt = rawJob.prompt.trim();
          }

          if (rawJob.timezone !== undefined) {
            if (typeof rawJob.timezone !== "string" || rawJob.timezone.trim() === "") {
              error("job.timezone", `${field}.timezone`, "Job timezone must be a valid IANA timezone");
            } else {
              try {
                new Intl.DateTimeFormat("en-US", { timeZone: rawJob.timezone.trim() });
                timezone = rawJob.timezone.trim();
              } catch {
                error("job.timezone", `${field}.timezone`, `Unknown IANA timezone ${JSON.stringify(rawJob.timezone)}`);
              }
            }
          }
          if (rawJob.agent !== undefined) {
            if (typeof rawJob.agent !== "string" || !JOB_AGENT_RE.test(rawJob.agent)) {
              error("job.agent", `${field}.agent`, "Job agent must be a lowercase identifier");
            } else {
              agent = rawJob.agent;
            }
          }
          if (rawJob.model !== undefined) {
            if (typeof rawJob.model !== "string" || !JOB_MODEL_RE.test(rawJob.model)) {
              error("job.model", `${field}.model`, "Job model must be a safe provider/model identifier");
            } else {
              model = rawJob.model;
            }
          }
          if (rawJob.effort !== undefined) {
            if (typeof rawJob.effort !== "string" || !JOB_EFFORT_RE.test(rawJob.effort)) {
              error("job.effort", `${field}.effort`, "Job effort must be a lowercase identifier");
            } else {
              effort = rawJob.effort;
            }
          }
          if (rawJob.runsIn !== undefined) {
            if (rawJob.runsIn !== "new" && rawJob.runsIn !== "existing") {
              error("job.runs-in", `${field}.runsIn`, 'Job runsIn must be "new" or "existing"');
            } else {
              runsIn = rawJob.runsIn;
            }
          }
          if (rawJob.enabled !== undefined) {
            if (typeof rawJob.enabled !== "boolean") {
              error("job.enabled", `${field}.enabled`, "Job enabled must be a boolean");
            } else {
              enabled = rawJob.enabled;
            }
          }
          if (rawJob.precheck !== undefined) {
            if (!isRecord(rawJob.precheck)) {
              error("job.precheck", `${field}.precheck`, "Job precheck must be a mapping {command, args?, timeoutSeconds?}");
            } else {
              const pre = rawJob.precheck;
              let preCommand: string | undefined;
              if (!isShellFreeExecutable(pre.command)) {
                error("job.precheck.command", `${field}.precheck.command`, "precheck.command must be a shell-free executable name/path");
              } else {
                preCommand = pre.command;
              }
              let preArgs: string[] | undefined;
              if (pre.args !== undefined) {
                if (!Array.isArray(pre.args)) {
                  error("job.precheck.args", `${field}.precheck.args`, "precheck.args must be a list of strings");
                } else {
                  const parsedArgs: string[] = [];
                  pre.args.forEach((arg, argIndex) => {
                    if (typeof arg !== "string" || arg.includes("\0")) {
                      error("job.precheck.args", `${field}.precheck.args[${argIndex}]`, "precheck args must be strings without NUL bytes");
                    } else {
                      parsedArgs.push(arg);
                    }
                  });
                  preArgs = parsedArgs;
                }
              }
              let preTimeout: number | undefined;
              if (pre.timeoutSeconds !== undefined) {
                if (typeof pre.timeoutSeconds !== "number" || !Number.isInteger(pre.timeoutSeconds) || pre.timeoutSeconds <= 0 || pre.timeoutSeconds > 86400) {
                  error("job.precheck.timeout-seconds", `${field}.precheck.timeoutSeconds`, "precheck.timeoutSeconds must be an integer 1-86400");
                } else {
                  preTimeout = pre.timeoutSeconds;
                }
              }
              if (preCommand !== undefined) {
                const parsedPrecheck: JobPrecheckSpec = { command: preCommand };
                if (preArgs !== undefined) parsedPrecheck.args = preArgs;
                if (preTimeout !== undefined) parsedPrecheck.timeoutSeconds = preTimeout;
                precheck = parsedPrecheck;
              }
            }
          }

          if (jobName !== undefined && schedule !== undefined && prompt !== undefined) {
            const job: BotJobSpec = { name: jobName, schedule, prompt };
            if (timezone !== undefined) job.timezone = timezone;
            if (agent !== undefined) job.agent = agent;
            if (model !== undefined) job.model = model;
            if (effort !== undefined) job.effort = effort;
            if (runsIn !== undefined) job.runsIn = runsIn;
            if (precheck !== undefined) job.precheck = precheck;
            if (enabled !== undefined) job.enabled = enabled;
            jobs.push(job);
          }
        });
      }
    }
  }

  let monitoring: BotSpec["monitoring"];
  if (raw.monitoring !== undefined) {
    if (!isRecord(raw.monitoring)) {
      error("spec.monitoring", "monitoring", "monitoring must be a mapping");
    } else {
      const mon = raw.monitoring;
      const parsed: { staleRunMinutes?: number; alerts?: string[] } = {};
      if (mon.staleRunMinutes !== undefined) {
        if (!isPositiveInteger(mon.staleRunMinutes)) {
          error(
            "spec.monitoring.staleRunMinutes",
            "monitoring.staleRunMinutes",
            "staleRunMinutes must be a positive integer",
          );
        } else {
          parsed.staleRunMinutes = mon.staleRunMinutes;
        }
      }
      if (mon.alerts !== undefined) {
        if (!Array.isArray(mon.alerts) || !mon.alerts.every((alert) => nonEmptyString(alert))) {
          error(
            "spec.monitoring.alerts",
            "monitoring.alerts",
            "alerts must be a list of non-empty strings",
          );
        } else {
          parsed.alerts = mon.alerts.map((alert) => (alert as string).trim());
        }
      }
      if (Object.keys(parsed).length > 0) monitoring = parsed;
    }
  }

  let mcp: BotSpec["mcp"];
  if (raw.mcp !== undefined) {
    if (!isRecord(raw.mcp)) {
      error("mcp", "mcp", "mcp must be a mapping");
    } else if (raw.mcp.servers !== undefined) {
      if (!isRecord(raw.mcp.servers)) {
        error("mcp.servers", "mcp.servers", "mcp.servers must be a mapping of name to definition");
      } else {
        const parsedMcp = parseMcpServerMap(raw.mcp.servers, {
          bot: expectedName,
          fieldPrefix: "mcp.servers",
        });
        findings.push(...parsedMcp.findings);
        mcp = { servers: parsedMcp.servers };
      }
    } else {
      mcp = { servers: [] };
    }
  }

  if (findings.some((finding) => finding.severity === "error")) {
    return { spec: null, findings };
  }

  const metadata: BotSpec["metadata"] = { name };
  if (repo !== undefined) metadata.repo = repo;
  if (githubIdentity !== undefined) metadata.githubIdentity = githubIdentity;
  if (forge !== undefined) metadata.forge = forge;
  if (gitHost !== undefined) metadata.gitHost = gitHost;
  if (identity !== undefined) metadata.identity = identity;

  const runtime: BotSpec["runtime"] = { adapter };
  if (placement !== undefined) runtime.placement = placement;
  if (botName !== undefined) runtime.botName = botName;
  if (secrets !== undefined) runtime.secrets = secrets;
  if (image !== undefined) runtime.image = image;
  if (container !== undefined) runtime.container = container;
  if (ports !== undefined) runtime.ports = ports;
  if (volumes !== undefined) runtime.volumes = volumes;
  if (env !== undefined) runtime.env = env;
  if (secretBindings !== undefined) runtime.secretBindings = secretBindings;

  const spec: BotSpec = {
    apiVersion: "bots/v1alpha1",
    kind: "Bot",
    metadata,
    runtime,
    modelPolicy: modelPolicy as ModelPolicy,
    prompts: { charter: charter as string, jobs },
  };
  if (monitoring !== undefined) spec.monitoring = monitoring;
  if (mcp !== undefined) spec.mcp = mcp;

  return { spec, findings };
}
