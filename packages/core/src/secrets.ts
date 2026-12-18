import type { Finding, Fold, LoadedBot, SharedSecret } from "./types.ts";

export const SECRETS_POLICY_FILENAME = "secrets.yaml";

const SECRET_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;
const BOT_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export interface ParsedSecretsPolicy {
  sharedSecrets: SharedSecret[];
  findings: Finding[];
}

export function parseSecretsPolicy(raw: unknown): ParsedSecretsPolicy {
  const findings: Finding[] = [];
  const error = (code: string, field: string, message: string): void => {
    findings.push({ code, severity: "error", field, message });
  };
  if (!isRecord(raw)) {
    error("secrets.not-object", SECRETS_POLICY_FILENAME, "Secrets policy must be a YAML mapping");
    return { sharedSecrets: [], findings };
  }
  if (raw.apiVersion !== "secrets/v1alpha1") {
    error("secrets.api-version", "apiVersion", 'apiVersion must be "secrets/v1alpha1"');
  }
  if (raw.kind !== "SecretsPolicy") {
    error("secrets.kind", "kind", 'kind must be "SecretsPolicy"');
  }

  const sharedSecrets: SharedSecret[] = [];
  if (raw.shared !== undefined) {
    if (!Array.isArray(raw.shared)) {
      error("secrets.shared", "shared", "shared must be a list of shared secret entries");
    } else {
      const seen = new Set<string>();
      raw.shared.forEach((entry, index) => {
        const field = `shared[${index}]`;
        if (!isRecord(entry)) {
          error("secrets.shared", field, "Each shared secret entry must be a mapping");
          return;
        }
        const rawName = entry.name;
        let name: string | undefined;
        if (!nonEmptyString(rawName) || !SECRET_NAME_RE.test(rawName)) {
          error(
            "secrets.shared.name",
            `${field}.name`,
            "Shared secret name must be a lowercase identifier ([a-z0-9][a-z0-9._-]*)",
          );
        } else if (seen.has(rawName)) {
          error("secrets.shared.duplicate-name", `${field}.name`, `Duplicate shared secret "${rawName}"`);
        } else {
          seen.add(rawName);
          name = rawName;
        }
        const rawAllow = entry.allowBots;
        const allowBots: string[] = [];
        let allowValid = true;
        if (!Array.isArray(rawAllow) || rawAllow.length === 0) {
          error(
            "secrets.shared.allow-bots",
            `${field}.allowBots`,
            "allowBots must be a non-empty list of bot names",
          );
          allowValid = false;
        } else {
          const seenBots = new Set<string>();
          rawAllow.forEach((rawBot, botIndex) => {
            const botField = `${field}.allowBots[${botIndex}]`;
            if (!nonEmptyString(rawBot) || !BOT_NAME_RE.test(rawBot)) {
              error(
                "secrets.shared.allow-bots",
                botField,
                "allowBots entries must be lowercase bot names ([a-z0-9][a-z0-9-]*)",
              );
              allowValid = false;
            } else if (seenBots.has(rawBot)) {
              error(
                "secrets.shared.allow-bots",
                botField,
                `Duplicate bot "${rawBot}" in allowBots`,
              );
              allowValid = false;
            } else {
              seenBots.add(rawBot);
              allowBots.push(rawBot);
            }
          });
        }
        if (name !== undefined && allowValid) {
          sharedSecrets.push({ name, allowBots });
        }
      });
    }
  }

  return { sharedSecrets, findings };
}

export function validateSecretsScopes(
  bots: LoadedBot[],
  sharedSecrets: SharedSecret[],
  findings: Finding[],
): void {
  const sharedByName = new Map(sharedSecrets.map((entry) => [entry.name, entry]));
  const knownBots = new Set(bots.map((bot) => bot.name));

  for (const [index, entry] of sharedSecrets.entries()) {
    for (const [botIndex, allowedBot] of entry.allowBots.entries()) {
      if (!knownBots.has(allowedBot)) {
        findings.push({
          code: "secret.unknown-bot",
          severity: "error",
          field: `shared[${index}].allowBots[${botIndex}]`,
          message: `Shared secret "${entry.name}" allow list names unknown bot "${allowedBot}"`,
        });
      }
    }
  }

  const owners = new Map<string, Array<{ bot: string; index: number }>>();
  for (const bot of bots) {
    const secrets = bot.spec.runtime.secrets ?? [];
    for (const [index, secret] of secrets.entries()) {
      const sharedEntry = sharedByName.get(secret);
      if (sharedEntry !== undefined) {
        if (!sharedEntry.allowBots.includes(bot.name)) {
          findings.push({
            code: "secret.not-allowed",
            severity: "error",
            bot: bot.name,
            field: `runtime.secrets[${index}]`,
            message: `Secret "${secret}" is shared but bot "${bot.name}" is not in secrets.yaml allowBots`,
          });
        }
      } else {
        const list = owners.get(secret) ?? [];
        list.push({ bot: bot.name, index });
        owners.set(secret, list);
      }
    }
  }

  for (const [name, botsUsing] of owners.entries()) {
    if (botsUsing.length > 1) {
      for (const owner of botsUsing) {
        findings.push({
          code: "secret.name-conflict",
          severity: "error",
          bot: owner.bot,
          field: `runtime.secrets[${owner.index}]`,
          message: `Secret "${name}" is declared by multiple bots; add it to secrets.yaml shared allowBots or use distinct names`,
        });
      }
    }
  }
}

export function secretScopeFor(
  fold: Pick<Fold, "sharedSecrets">,
  botName: string,
  secretName: string,
): "shared" | "bot" {
  const shared = fold.sharedSecrets?.find((entry) => entry.name === secretName);
  if (shared !== undefined && shared.allowBots.includes(botName)) return "shared";
  return "bot";
}
