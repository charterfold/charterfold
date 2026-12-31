export const MODEL_CREDENTIAL_ENV = "OPENROUTER_API_KEY";

export function defaultModelKeyName(botName: string): string {
  return `${botName.trim() || "bot"}-model-key`;
}

export interface ModelCredentialBinding {
  [key: string]: unknown;
  secret: string;
  targetDir: string;
  fileName: string;
  readOnly: true;
  consumer: "env-at-startup";
  envName: string;
}

/**
 * The model credential is the per-bot secret bound to OPENROUTER_API_KEY through
 * an env-at-startup binding. Kept in one helper so the New bot form, Edit config
 * section and tests agree on what counts as the AI provider credential.
 */
export function modelCredentialBinding(secret: string): ModelCredentialBinding {
  return {
    secret,
    targetDir: "/run/secrets",
    fileName: secret,
    readOnly: true,
    consumer: "env-at-startup",
    envName: MODEL_CREDENTIAL_ENV,
  };
}

export function isModelCredentialBinding(binding: Record<string, unknown>): boolean {
  return (
    binding.consumer === "env-at-startup" &&
    typeof binding.envName === "string" &&
    binding.envName.trim() === MODEL_CREDENTIAL_ENV
  );
}

export function modelCredentialSecretName(runtime: {
  secrets?: string[];
  secretBindings?: Array<Record<string, unknown>>;
}): string | null {
  const bindings = runtime.secretBindings ?? [];
  const secrets = runtime.secrets ?? [];
  for (const binding of bindings) {
    if (!isModelCredentialBinding(binding)) continue;
    if (typeof binding.secret !== "string" || binding.secret.trim() === "") continue;
    if (!secrets.includes(binding.secret)) continue;
    return binding.secret;
  }
  return null;
}
