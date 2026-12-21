import type { Finding, Fold, ModelPolicy, SharedModelPolicy } from "./types.ts";
import { compareText } from "./util.ts";

export const MODEL_POLICY_FILENAME = "model-policy.yaml";
export const EFFORT_RE = /^[a-z0-9][a-z0-9._-]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export interface ParsedModelPolicy {
  policy: SharedModelPolicy | null;
  findings: Finding[];
}

export function parseModelPolicy(raw: unknown): ParsedModelPolicy {
  const findings: Finding[] = [];
  const error = (code: string, field: string, message: string): void => {
    findings.push({ code, severity: "error", field, message });
  };

  if (!isRecord(raw)) {
    error("policy.not-object", "model-policy.yaml", "Model policy must be a YAML mapping");
    return { policy: null, findings };
  }
  if (raw.apiVersion !== "policy/v1alpha1") {
    error("policy.api-version", "apiVersion", 'apiVersion must be "policy/v1alpha1"');
  }
  if (raw.kind !== "ModelPolicy") {
    error("policy.kind", "kind", 'kind must be "ModelPolicy"');
  }
  let model: string | undefined;
  let effort: string | undefined;
  if (!isRecord(raw.shared) || !nonEmptyString(raw.shared.model)) {
    error("policy.shared.model", "shared.model", "shared.model must be a non-empty string");
  } else {
    model = raw.shared.model.trim();
  }
  if (isRecord(raw.shared) && raw.shared.effort !== undefined) {
    if (typeof raw.shared.effort !== "string" || !EFFORT_RE.test(raw.shared.effort.trim())) {
      error(
        "policy.shared.effort",
        "shared.effort",
        "shared.effort must be a lowercase identifier",
      );
    } else {
      effort = raw.shared.effort.trim();
    }
  }

  if (findings.length > 0 || model === undefined) {
    return { policy: null, findings };
  }
  const policy: SharedModelPolicy = effort !== undefined ? { model, effort } : { model };
  return { policy, findings };
}

export type ModelPolicySource = "shared" | "bot-exception" | "unresolved";

export interface EffectiveModelPolicy {
  bot: string;
  model: string | null;
  effort: string | null;
  source: ModelPolicySource;
  declared: ModelPolicy;
}

export type JobModelPolicySource = "job-exception" | "bot-exception" | "shared" | "unresolved";

export interface EffectiveJobModelPolicy {
  bot: string;
  job: string;
  model: string | null;
  source: JobModelPolicySource;
  effort: string | null;
  effortSource: "job-exception" | "bot-exception" | "shared" | null;
}

export function resolveJobModelPolicies(fold: Fold): EffectiveJobModelPolicy[] {
  const botPolicies = new Map(resolveModelPolicies(fold).map((policy) => [policy.bot, policy]));
  const result: EffectiveJobModelPolicy[] = [];
  for (const bot of [...fold.bots].sort((a, b) => compareText(a.name, b.name))) {
    const botPolicy = botPolicies.get(bot.name);
    if (botPolicy === undefined) continue;
    for (const job of [...bot.spec.prompts.jobs].sort((a, b) => compareText(a.name, b.name))) {
      const effort = job.effort ?? botPolicy.effort ?? null;
      const effortSource =
        job.effort !== undefined
          ? ("job-exception" as const)
          : botPolicy.effort !== null
            ? botPolicy.source === "shared"
              ? ("shared" as const)
              : ("bot-exception" as const)
            : null;
      if (job.model !== undefined) {
        result.push({
          bot: bot.name,
          job: job.name,
          model: job.model,
          source: "job-exception",
          effort,
          effortSource,
        });
      } else {
        result.push({
          bot: bot.name,
          job: job.name,
          model: botPolicy.model,
          source: botPolicy.source,
          effort,
          effortSource,
        });
      }
    }
  }
  return result;
}

export function resolveModelPolicies(fold: Fold): EffectiveModelPolicy[] {
  return [...fold.bots]
    .sort((a, b) => compareText(a.name, b.name))
    .map((bot) => {
      if (bot.spec.modelPolicy === "shared") {
        if (fold.sharedModelPolicy !== undefined) {
          return {
            bot: bot.name,
            model: fold.sharedModelPolicy.model,
            effort: fold.sharedModelPolicy.effort ?? null,
            source: "shared" as const,
            declared: "shared" as const,
          };
        }
        return {
          bot: bot.name,
          model: null,
          effort: null,
          source: "unresolved" as const,
          declared: "shared" as const,
        };
      }
      return {
        bot: bot.name,
        model: bot.spec.modelPolicy.model,
        effort: bot.spec.modelPolicy.effort ?? null,
        source: "bot-exception" as const,
        declared: { ...bot.spec.modelPolicy },
      };
    });
}
