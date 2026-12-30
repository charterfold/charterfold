export interface JobCreateDraft {
  job: string;
  schedule: string;
  prompt: string;
  promptContent: string;
  timezone: string;
  agent: string;
  model: string;
  effort: string;
  runsIn: "new" | "existing";
  enabled: boolean;
  precheckCommand: string;
  precheckArgs: string;
  precheckTimeoutSeconds: string;
}

export interface ExistingJobRef {
  name: string;
  prompt?: string | null;
}

export interface JobPrecheckPayload {
  command: string;
  args?: string[];
  timeoutSeconds?: number;
}

export interface JobCreatePayload {
  action: "create";
  bot: string;
  job: string;
  schedule: string;
  prompt: string;
  promptContent: string;
  timezone?: string;
  agent?: string;
  model?: string;
  effort?: string;
  runsIn?: "new" | "existing";
  enabled?: boolean;
  precheck?: JobPrecheckPayload;
}

const JOB_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._()&:+-]*$/;
const JOB_AGENT_RE = /^[a-z0-9][a-z0-9._-]*$/;
const JOB_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
const JOB_EFFORT_RE = /^[a-z0-9][a-z0-9._-]*$/;
const EXEC_RE = /^[A-Za-z0-9./][A-Za-z0-9._/-]*$/;
const SHELL_COMMANDS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "cmd",
  "powershell",
  "pwsh",
  "env",
  "sudo",
]);

const CRON_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

function isValidCronField(field: string, min: number, max: number): boolean {
  if (field.length === 0) return false;
  for (const part of field.split(",")) {
    if (part.length === 0) return false;
    const pieces = part.split("/");
    if (pieces.length > 2) return false;
    const [rangePart, stepPart] = pieces;
    if (!rangePart) return false;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) return false;
      if (Number(stepPart) < 1) return false;
    }
    let start: number;
    let end: number;
    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (/^\d+$/.test(rangePart)) {
      start = Number(rangePart);
      end = stepPart !== undefined ? max : start;
    } else {
      const match = /^(\d+)-(\d+)$/.exec(rangePart);
      if (!match) return false;
      start = Number(match[1]);
      end = Number(match[2]);
    }
    if (start < min || end > max || start > end) return false;
  }
  return true;
}

export function isValidCron(expression: string): boolean {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  return fields.every((field, index) => {
    const [min, max] = CRON_RANGES[index];
    return isValidCronField(field, min, max);
  });
}

function isShellFreeExecutable(value: string): boolean {
  if (value.length === 0 || value.includes("\0")) return false;
  if (/\s/.test(value) || !EXEC_RE.test(value)) return false;
  let rest = value;
  if (rest.startsWith("./")) rest = rest.slice(2);
  const parts = rest.split("/");
  if (rest.startsWith("/")) parts.shift();
  if (parts.length === 0 || parts.some((part) => part === "" || part === "." || part === "..")) {
    return false;
  }
  const base = (parts[parts.length - 1] ?? "").toLowerCase();
  return base.length > 0 && !SHELL_COMMANDS.has(base);
}

export function emptyJobDraft(): JobCreateDraft {
  return {
    job: "",
    schedule: "",
    prompt: "",
    promptContent: "",
    timezone: "",
    agent: "",
    model: "",
    effort: "",
    runsIn: "new",
    enabled: true,
    precheckCommand: "",
    precheckArgs: "",
    precheckTimeoutSeconds: "",
  };
}

export function defaultPromptPath(job: string): string {
  const slug = job
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug === "" ? "" : `prompts/${slug}.md`;
}

function normalizePromptPath(value: string): string {
  return value.trim().replace(/^\.\//, "");
}

export function validateJobCreateDraft(
  draft: JobCreateDraft,
  existingJobs: ExistingJobRef[],
): string[] {
  const errors: string[] = [];
  const job = draft.job;
  const schedule = draft.schedule.trim();
  const prompt = draft.prompt.trim();
  const timezone = draft.timezone.trim();
  const agent = draft.agent.trim();
  const model = draft.model.trim();
  const effort = draft.effort.trim();
  const precheckCommand = draft.precheckCommand.trim();
  const precheckArgs = draft.precheckArgs.trim();
  const precheckTimeout = draft.precheckTimeoutSeconds.trim();

  if (job.trim() === "") errors.push("Job name is required.");
  else if (job !== job.trim()) errors.push("Job name must not have leading or trailing spaces.");
  else if (!JOB_NAME_RE.test(job)) {
    errors.push("Job name must use letters, digits, spaces or ._()&:+-.");
  } else if (existingJobs.some((entry) => entry.name === job)) {
    errors.push(`Job "${job}" already exists on this bot.`);
  }

  if (schedule === "") errors.push("Schedule is required (5-field cron).");
  else if (!isValidCron(schedule)) {
    errors.push(`Invalid 5-field cron schedule ${JSON.stringify(schedule)}.`);
  }

  if (prompt === "") {
    errors.push("Prompt path is required.");
  } else if (
    prompt.includes("\0") ||
    prompt.startsWith("/") ||
    prompt.startsWith("\\") ||
    /^[A-Za-z]:/.test(prompt) ||
    prompt.split(/[\\/]/).some((part) => part === "..")
  ) {
    errors.push("Prompt path must be a relative path inside the fold (no .. escapes).");
  } else {
    const normalizedPrompt = normalizePromptPath(prompt);
    const collision = existingJobs.find(
      (entry) =>
        entry.prompt !== undefined &&
        entry.prompt !== null &&
        normalizePromptPath(entry.prompt) === normalizedPrompt,
    );
    if (collision !== undefined) {
      errors.push(`Prompt path "${prompt}" is already used by job "${collision.name}" on this bot.`);
    }
  }

  if (draft.promptContent.trim() === "") errors.push("Prompt content is required.");

  if (timezone !== "") {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    } catch {
      errors.push(`Unknown IANA timezone ${JSON.stringify(timezone)}.`);
    }
  }
  if (agent !== "" && !JOB_AGENT_RE.test(agent)) {
    errors.push("Agent must be a lowercase identifier.");
  }
  if (model !== "" && !JOB_MODEL_RE.test(model)) {
    errors.push("Model must be a safe provider/model identifier.");
  }
  if (effort !== "" && !JOB_EFFORT_RE.test(effort)) {
    errors.push("Effort must be a lowercase identifier.");
  }

  if (precheckCommand === "" && (precheckArgs !== "" || precheckTimeout !== "")) {
    errors.push("Precheck command is required when precheck args or timeout are set.");
  }
  if (precheckCommand !== "" && !isShellFreeExecutable(precheckCommand)) {
    errors.push("Precheck command must be a shell-free executable name or path.");
  }
  if (precheckTimeout !== "") {
    const timeout = Number(precheckTimeout);
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 86400) {
      errors.push("Precheck timeout must be an integer between 1 and 86400 seconds.");
    }
  }

  return errors;
}

export function parsePrecheckArgs(value: string): string[] {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function buildJobCreateRequest(
  bot: string,
  draft: JobCreateDraft,
): JobCreatePayload {
  const payload: JobCreatePayload = {
    action: "create",
    bot,
    job: draft.job.trim(),
    schedule: draft.schedule.trim(),
    prompt: draft.prompt.trim(),
    promptContent: draft.promptContent,
  };
  const timezone = draft.timezone.trim();
  if (timezone !== "") payload.timezone = timezone;
  const agent = draft.agent.trim();
  if (agent !== "") payload.agent = agent;
  const model = draft.model.trim();
  if (model !== "") payload.model = model;
  const effort = draft.effort.trim();
  if (effort !== "") payload.effort = effort;
  if (draft.runsIn === "existing") payload.runsIn = "existing";
  if (!draft.enabled) payload.enabled = false;

  const command = draft.precheckCommand.trim();
  if (command !== "") {
    const precheck: JobPrecheckPayload = { command };
    const args = parsePrecheckArgs(draft.precheckArgs);
    if (args.length > 0) precheck.args = args;
    const timeout = draft.precheckTimeoutSeconds.trim();
    if (timeout !== "") precheck.timeoutSeconds = Number(timeout);
    payload.precheck = precheck;
  }
  return payload;
}
