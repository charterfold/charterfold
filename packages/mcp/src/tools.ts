import type {
  BotConfigUpdateRequest,
  CustomCapability,
  JobCreateInput,
  McpServerEntry,
  SkillDefinition,
  JobMutationRequest,
  JobPatch,
  PromptSelector,
  ProvisionBotInput,
  RewriteApplyProposal,
  RewriteRequest,
} from "@charterfold/core";
import type { BotRemoveFlags, CharterfoldBackend } from "./backend.ts";

export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolError";
  }
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  mutating: boolean;
}

const BOT_PROPERTY = { type: "string", minLength: 1, description: "Bot name" };
const JOB_PROPERTY = { type: "string", minLength: 1, description: "Stable job name on the bot" };
const CONFIRM_PROPERTY = {
  type: "boolean",
  description: "Must be true to confirm this mutation; the call is refused otherwise.",
};

function jobPatchProperties(): Record<string, unknown> {
  return {
    schedule: { type: ["string", "null"], description: "Cron schedule" },
    prompt: { type: ["string", "null"], description: "Prompt path inside the fold" },
    timezone: { type: ["string", "null"], description: "IANA timezone" },
    agent: { type: ["string", "null"], description: "Agent id" },
    model: { type: ["string", "null"], description: "Job model override" },
    effort: { type: ["string", "null"], description: "Job effort override" },
    runsIn: { type: ["string", "null"], enum: ["new", "existing", null], description: "Run mode" },
    enabled: { type: ["boolean", "null"], description: "Enable or disable the job" },
    precheck: {
      type: ["object", "null"],
      description: "Shell-free precheck { command, args?, timeoutSeconds? } or null",
    },
    promptContent: { type: "string", description: "Prompt file content to write" },
  };
}

function provisionInputProperties(): Record<string, unknown> {
  return {
    name: { type: "string", minLength: 1, description: "New bot name (lowercase DNS label)" },
    repo: { type: "string", description: "Repository the bot works on (optional)" },
    githubIdentity: {
      type: "string",
      description: "Legacy GitHub-specific identity (prefer identity)",
    },
    forge: { type: "string", description: "Optional forge kind, e.g. github or forgejo" },
    gitHost: { type: "string", description: "Optional git/forge host or URL" },
    identity: { type: "string", description: "Generic git/forge identity (optional)" },
    modelPolicy: {
      description: '"shared" or { model, effort? }',
      oneOf: [
        { type: "string", enum: ["shared"] },
        {
          type: "object",
          properties: {
            model: { type: "string", minLength: 1 },
            effort: { type: "string" },
          },
          required: ["model"],
          additionalProperties: false,
        },
      ],
    },
    charter: {
      type: "object",
      description: "Charter prompt path/content",
      properties: {
        content: { type: "string", minLength: 1 },
        path: { type: "string", description: "Relative prompt path; defaults to prompts/<bot>/SOUL.md" },
      },
      required: ["content"],
      additionalProperties: false,
    },
    runtime: {
      type: "object",
      description: "Runtime provisioning fields (adapter, placement, image, container, ports, volumes, env)",
      properties: {
        adapter: { type: "string", minLength: 1 },
        placement: { type: "string" },
        botName: { type: "string" },
        image: {},
        container: { type: "object" },
        ports: { type: "array", items: { type: "object" } },
        volumes: { type: "array", items: { type: "object" } },
        env: { type: "object" },
      },
      required: ["adapter"],
      additionalProperties: false,
    },
    secrets: {
      type: "array",
      description: "Per-bot secret declarations with optional values and bindings; values are never returned or logged",
      items: {
        type: "object",
        properties: {
          name: { type: "string", minLength: 1 },
          value: { type: "string" },
          binding: { type: "object" },
        },
        required: ["name"],
        additionalProperties: false,
      },
    },
    skills: {
      type: "array",
      description: "Optional shared library skill grants for the new bot",
      items: {
        type: "object",
        properties: {
          name: { type: "string", minLength: 1 },
          access: { type: "string", enum: ["read-only", "read-write"] },
        },
        required: ["name", "access"],
        additionalProperties: false,
      },
    },
    mcp: {
      type: "object",
      description: "Optional per-bot MCP server selection { servers: [...] }",
      properties: {
        servers: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string", minLength: 1 },
              command: { type: "string" },
              args: { type: "array", items: { type: "string" } },
              env: { type: "array", items: { type: "object" } },
              enabled: { type: "boolean" },
            },
            required: ["name"],
            additionalProperties: false,
          },
        },
      },
      required: ["servers"],
      additionalProperties: false,
    },
  };
}

const PROMPT_TARGET_PROPERTY = {
  type: "string",
  enum: ["charter", "job"],
  description: 'Prompt kind: "charter" or "job"',
};

const READ_TOOLS: ToolDefinition[] = [
  {
    name: "charterfold_orca_runtime_status",
    description:
      "Read-only Orca runtime version status: manifest config, running/target versions per bot, release availability and build-input warnings. Degrades supported:false when the runtime root or adapter is unavailable.",
    inputSchema: {
      type: "object",
      properties: {
        targetVersion: { type: "string", description: "Optional explicit target Orca version" },
      },
      additionalProperties: false,
    },
    mutating: false,
  },
  {
    name: "charterfold_orca_runtime_preview",
    description:
      "Read-only preview of an Orca runtime update for the target version (or latest release): base image, bots to rebuild/recreate and rollback note.",
    inputSchema: {
      type: "object",
      properties: {
        targetVersion: { type: "string", description: "Optional explicit target Orca version" },
      },
      additionalProperties: false,
    },
    mutating: false,
  },
  {
    name: "charterfold_fold",
    description:
      "Read the fold summary: bots, validation findings, effective model policies, jobs, MCP servers, runtime metadata and secret names (never secret values).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    mutating: false,
  },
  {
    name: "charterfold_validate",
    description: "Validate the fold and return findings plus the error/warning/bot summary.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    mutating: false,
  },
  {
    name: "charterfold_list",
    description: "List bots with adapter, effective model policy, job names, secret names and MCP server names.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    mutating: false,
  },
  {
    name: "charterfold_effective",
    description:
      "Read effective model, MCP, runtime, secrets-by-name and agent-config metadata for all bots or one bot.",
    inputSchema: {
      type: "object",
      properties: { bot: BOT_PROPERTY },
      additionalProperties: false,
    },
    mutating: false,
  },
  {
    name: "charterfold_plan",
    description: "Compute the read-only deterministic plan: what apply would change and current no-ops.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    mutating: false,
  },
  {
    name: "charterfold_models",
    description: "Read the sanitized live model catalog with supported efforts when the adapter provides one.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    mutating: false,
  },
  {
    name: "charterfold_prompt_read",
    description: "Read one desired prompt (charter or job) with its declared path and SHA-256.",
    inputSchema: {
      type: "object",
      properties: {
        bot: BOT_PROPERTY,
        target: PROMPT_TARGET_PROPERTY,
        job: JOB_PROPERTY,
      },
      required: ["bot", "target"],
      additionalProperties: false,
    },
    mutating: false,
  },
  {
    name: "charterfold_prompt_diff",
    description: "Diff desired prompts against live runtime prompts, optionally for one bot.",
    inputSchema: {
      type: "object",
      properties: { bot: BOT_PROPERTY },
      additionalProperties: false,
    },
    mutating: false,
  },
  {
    name: "charterfold_prompt_rewrite_preview",
    description:
      "Run the review-gated prompt agent in inspect or rewrite mode and return proposals/diffs without writing any prompt. Uses the configured OpenRouter provider.",
    inputSchema: {
      type: "object",
      properties: {
        instruction: { type: "string", minLength: 1, description: "Operator instruction" },
        mode: { type: "string", enum: ["inspect", "rewrite"], description: "Agent mode" },
        target: { type: "string", enum: ["charter", "job", "both"], description: "Prompt scope" },
        bots: { type: "array", items: { type: "string" }, description: "Bot names to include" },
        jobs: { type: "array", items: { type: "string" }, description: "Job name filter" },
        model: { type: "string", minLength: 1, description: "Explicit model policy override" },
        effort: { type: ["string", "null"], description: "Explicit effort override or null" },
        maxTokens: {
          type: ["integer", "null"],
          minimum: 1,
          maximum: 1000000,
          description: "Optional max output tokens",
        },
      },
      required: ["instruction"],
      additionalProperties: false,
    },
    mutating: false,
  },
  {
    name: "charterfold_jobs_list",
    description: "List job automations across bots, optionally filtered to one bot.",
    inputSchema: {
      type: "object",
      properties: { bot: BOT_PROPERTY },
      additionalProperties: false,
    },
    mutating: false,
  },
  {
    name: "charterfold_job_get",
    description: "Read one job automation by bot and stable job name.",
    inputSchema: {
      type: "object",
      properties: { bot: BOT_PROPERTY, job: JOB_PROPERTY },
      required: ["bot", "job"],
      additionalProperties: false,
    },
    mutating: false,
  },
  {
    name: "charterfold_job_preview",
    description:
      "Preview a create, update or delete job mutation without writing: returns spec/prompt diffs and hashes.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["create", "update", "delete"] },
        bot: BOT_PROPERTY,
        job: JOB_PROPERTY,
        ...jobPatchProperties(),
      },
      required: ["action", "bot", "job"],
      additionalProperties: false,
    },
    mutating: false,
  },
  {
    name: "charterfold_history",
    description: "Read the secret-free change history from the adapter state (apply/restore/edit/adopt entries).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    mutating: false,
  },
  {
    name: "charterfold_secrets",
    description:
      "Read redacted per-bot/shared secret metadata, status and SHA-256 fingerprints only; never secret values.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    mutating: false,
  },
  {
    name: "charterfold_status",
    description: "Run deterministic watch checks and return findings plus a summary without dispatching alerts.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    mutating: false,
  },
  {
    name: "charterfold_watch",
    description:
      "Run deterministic watch checks and include dry-run alert dispatch results (no webhook is sent).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    mutating: false,
  },
  {
    name: "charterfold_capabilities_list",
    description:
      "List built-in and custom runtime capabilities from the fold, including descriptions and declarative apt/npm/pip install steps.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    mutating: false,
  },
  {
    name: "charterfold_mcp_presets_list",
    description:
      "List MCP presets from mcp.yaml with command/args/env metadata (secret names only) and usage counts.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    mutating: false,
  },
  {
    name: "charterfold_skills_list",
    description:
      "List shared skills from skills.yaml with descriptions, source paths, and per-bot grants (read-only/read-write).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    mutating: false,
  },
  {
    name: "charterfold_bot_config_get",
    description:
      "Read one bot's editable configuration: metadata, runtime/capabilities, model policy, per-bot MCP servers and skill grants, with spec hash.",
    inputSchema: {
      type: "object",
      properties: { bot: BOT_PROPERTY },
      required: ["bot"],
      additionalProperties: false,
    },
    mutating: false,
  },
  {
    name: "charterfold_bot_config_preview",
    description:
      "Preview a bot configuration update against desired state without writing; returns unified diffs, hashes and secret-source plan (never secret values).",
    inputSchema: {
      type: "object",
      properties: {
        bot: BOT_PROPERTY,
        metadata: { type: "object" },
        runtime: { type: "object" },
        modelPolicy: {},
        mcpServers: { type: "array" },
        skills: { type: "array" },
        secretValues: { type: "array" },
        expectedSpecSha256: { type: "string" },
      },
      required: ["bot", "metadata", "runtime", "modelPolicy", "mcpServers"],
      additionalProperties: false,
    },
    mutating: false,
  },
  {
    name: "charterfold_templates_list",
    description:
      "List available workload templates (charter, optional forge/identity, capabilities, MCP defaults and secret suggestions; never secret values).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    mutating: false,
  },
  {
    name: "charterfold_provision_preview",
    description:
      "Preview creating a new isolated bot (spec, charter prompt, per-bot secret sources) without writing files; returns validation findings and hashes, never secret values.",
    inputSchema: {
      type: "object",
      properties: provisionInputProperties(),
      required: ["name", "modelPolicy", "charter", "runtime"],
      additionalProperties: false,
    },
    mutating: false,
  },
  {
    name: "charterfold_bot_remove_preview",
    description:
      "Preview removing a bot without writing: desired fold files to remove/update and back up, skill grants to drop, the live container/runtime that would be removed, and per-bot secret source files under bots/<bot> that would be deleted (removeRuntime/removeSecrets default true). Never reads or returns secret values.",
    inputSchema: {
      type: "object",
      properties: {
        bot: BOT_PROPERTY,
        removeRuntime: {
          type: "boolean",
          description: "Include removing the live container/runtime (default true)",
        },
        removeSecrets: {
          type: "boolean",
          description: "Include deleting per-bot secret source files under bots/<bot> (default true)",
        },
      },
      required: ["bot"],
      additionalProperties: false,
    },
    mutating: false,
  },
  {
    name: "charterfold_adopt_preview",
    description:
      "Preview adoption of the configured runtime snapshot into the fold without writing any files; returns report and proposed diffs.",
    inputSchema: {
      type: "object",
      properties: {
        sharedModel: { type: "string", description: "Shared model override when absent from snapshot" },
        sharedEffort: { type: "string", description: "Shared effort override" },
      },
      additionalProperties: false,
    },
    mutating: false,
  },
];

const MUTATION_TOOLS: ToolDefinition[] = [
  {
    name: "charterfold_orca_runtime_update",
    description:
      "Download/verify the target Orca release, build the base and per-bot images, recreate and verify containers (including configured model-catalog readiness), and roll back on failure. Requires confirm: true.",
    inputSchema: {
      type: "object",
      properties: {
        targetVersion: { type: "string", description: "Optional explicit target Orca version" },
        confirm: CONFIRM_PROPERTY,
      },
      required: ["confirm"],
      additionalProperties: false,
    },
    mutating: true,
  },
  {
    name: "charterfold_apply",
    description:
      "Apply the computed plan to the configured runtime. Requires explicit confirmation (confirm: true). Backs up old state and records history.",
    inputSchema: {
      type: "object",
      properties: { confirm: CONFIRM_PROPERTY },
      required: ["confirm"],
      additionalProperties: false,
    },
    mutating: true,
  },
  {
    name: "charterfold_policy_edit",
    description:
      "Edit model-policy.yaml shared model/effort in the fold. Requires confirm: true; backs up and records edit-model history hashes only.",
    inputSchema: {
      type: "object",
      properties: {
        model: { type: "string", minLength: 1, description: "Shared provider/model" },
        effort: { type: ["string", "null"], description: "Shared effort, or null to clear" },
        confirm: CONFIRM_PROPERTY,
      },
      required: ["model", "confirm"],
      additionalProperties: false,
    },
    mutating: true,
  },
  {
    name: "charterfold_prompt_edit",
    description:
      "Edit one desired prompt selected by bot/target/job in the fold. Requires confirm: true; backs up and records edit-prompt history hashes only.",
    inputSchema: {
      type: "object",
      properties: {
        bot: BOT_PROPERTY,
        target: PROMPT_TARGET_PROPERTY,
        job: JOB_PROPERTY,
        content: { type: "string", description: "New prompt content" },
        confirm: CONFIRM_PROPERTY,
      },
      required: ["bot", "target", "content", "confirm"],
      additionalProperties: false,
    },
    mutating: true,
  },
  {
    name: "charterfold_prompt_restore",
    description:
      "Restore a bot's state and prompts from its backup (latest by default). Requires confirm: true; never touches secrets.",
    inputSchema: {
      type: "object",
      properties: {
        bot: BOT_PROPERTY,
        backup: { type: "string", description: "Backup path relative to the adapter state root" },
        confirm: CONFIRM_PROPERTY,
      },
      required: ["bot", "confirm"],
      additionalProperties: false,
    },
    mutating: true,
  },
  {
    name: "charterfold_prompt_rewrite_apply",
    description:
      "Apply reviewed prompt rewrite proposals with stale-hash protection. Requires confirm: true; backs up and records edit-prompt history hashes only.",
    inputSchema: {
      type: "object",
      properties: {
        proposals: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            properties: {
              bot: BOT_PROPERTY,
              target: PROMPT_TARGET_PROPERTY,
              job: JOB_PROPERTY,
              proposedContent: { type: "string" },
              oldSha256: { type: "string" },
            },
            required: ["bot", "target", "proposedContent"],
            additionalProperties: false,
          },
        },
        confirm: CONFIRM_PROPERTY,
      },
      required: ["proposals", "confirm"],
      additionalProperties: false,
    },
    mutating: true,
  },
  {
    name: "charterfold_capabilities_save",
    description:
      "Replace the fold's custom capability catalog (capabilities.yaml). Requires confirm: true; backs up and records hash-only edit-capabilities history.",
    inputSchema: {
      type: "object",
      properties: {
        capabilities: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string", minLength: 1 },
              description: { type: "string" },
              install: {
                type: "object",
                properties: {
                  apt: { type: "array", items: { type: "string" } },
                  npm: { type: "array", items: { type: "string" } },
                  pip: { type: "array", items: { type: "string" } },
                },
                additionalProperties: false,
              },
            },
            required: ["name"],
            additionalProperties: false,
          },
        },
        confirm: CONFIRM_PROPERTY,
      },
      required: ["capabilities", "confirm"],
      additionalProperties: false,
    },
    mutating: true,
  },
  {
    name: "charterfold_mcp_presets_save",
    description:
      "Replace MCP presets in mcp.yaml. Requires confirm: true; backs up and records hash-only edit-mcp history.",
    inputSchema: {
      type: "object",
      properties: {
        servers: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string", minLength: 1 },
              command: { type: "string" },
              args: { type: "array", items: { type: "string" } },
              env: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    key: { type: "string" },
                    secret: { type: "string" },
                    value: { type: "string" },
                  },
                  required: ["key"],
                  additionalProperties: false,
                },
              },
              enabled: { type: "boolean" },
            },
            required: ["name"],
            additionalProperties: false,
          },
        },
        confirm: CONFIRM_PROPERTY,
      },
      required: ["servers", "confirm"],
      additionalProperties: false,
    },
    mutating: true,
  },
  {
    name: "charterfold_skills_save",
    description:
      "Replace the shared skills library in skills.yaml. Requires confirm: true; backs up and records hash-only edit-skills history and scaffolds missing skill directories.",
    inputSchema: {
      type: "object",
      properties: {
        skills: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string", minLength: 1 },
              description: { type: "string" },
              content: { type: "string", description: "SKILL.md body written for this skill" },
              path: { type: "string" },
              grants: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    bot: { type: "string", minLength: 1 },
                    access: { type: "string", enum: ["read-only", "read-write"] },
                  },
                  required: ["bot", "access"],
                  additionalProperties: false,
                },
              },
            },
            required: ["name"],
            additionalProperties: false,
          },
        },
        confirm: CONFIRM_PROPERTY,
      },
      required: ["skills", "confirm"],
      additionalProperties: false,
    },
    mutating: true,
  },
  {
    name: "charterfold_bot_config_update",
    description:
      "Update a bot's configuration in desired state, backing up changed files and recording edit-config history with hashes only. Requires confirm: true; secret values are write-only.",
    inputSchema: {
      type: "object",
      properties: {
        bot: BOT_PROPERTY,
        metadata: { type: "object" },
        runtime: { type: "object" },
        modelPolicy: {},
        mcpServers: { type: "array" },
        skills: { type: "array" },
        secretValues: { type: "array" },
        expectedSpecSha256: { type: "string" },
        confirm: CONFIRM_PROPERTY,
      },
      required: ["bot", "metadata", "runtime", "modelPolicy", "mcpServers", "confirm"],
      additionalProperties: false,
    },
    mutating: true,
  },
  {
    name: "charterfold_bot_restart",
    description:
      "Restart a bot's live container in place. Requires confirm: true; records secret-free restart-container history. Desired state and secrets stay unchanged.",
    inputSchema: {
      type: "object",
      properties: {
        bot: BOT_PROPERTY,
        confirm: CONFIRM_PROPERTY,
      },
      required: ["bot", "confirm"],
      additionalProperties: false,
    },
    mutating: true,
  },
  {
    name: "charterfold_provision_bot",
    description:
      "Create a new isolated bot's desired state, charter prompt and per-bot secret source files. Requires confirm: true; records provision history with paths and hashes only, never secret values.",
    inputSchema: {
      type: "object",
      properties: {
        ...provisionInputProperties(),
        confirm: CONFIRM_PROPERTY,
      },
      required: ["name", "modelPolicy", "charter", "runtime", "confirm"],
      additionalProperties: false,
    },
    mutating: true,
  },
  {
    name: "charterfold_bot_remove",
    description:
      "Remove a bot: desired fold state (spec, declared charter/job prompts, skills.yaml grants) backed up under fold-backups/, the live container/runtime via the active adapter, and per-bot secret source files under bots/<bot> (removeRuntime/removeSecrets default true; shared secrets are never touched). Requires confirm: true; records hash-only remove-bot history and never secret values.",
    inputSchema: {
      type: "object",
      properties: {
        bot: BOT_PROPERTY,
        removeRuntime: {
          type: "boolean",
          description: "Remove the live container/runtime (default true)",
        },
        removeSecrets: {
          type: "boolean",
          description: "Delete per-bot secret source files under bots/<bot> (default true)",
        },
        confirm: CONFIRM_PROPERTY,
      },
      required: ["bot", "confirm"],
      additionalProperties: false,
    },
    mutating: true,
  },
  {
    name: "charterfold_adopt",
    description:
      "Write adopted fold files from the configured runtime snapshot. Requires confirm: true; use override: true only to replace differing files or claim owner-managed resources.",
    inputSchema: {
      type: "object",
      properties: {
        override: { type: "boolean", description: "Allow overwriting differing fold files" },
        sharedModel: { type: "string", description: "Shared model when absent from snapshot" },
        sharedEffort: { type: "string", description: "Shared effort override" },
        confirm: CONFIRM_PROPERTY,
      },
      required: ["confirm"],
      additionalProperties: false,
    },
    mutating: true,
  },
  {
    name: "charterfold_job_create",
    description:
      "Create a job automation on a bot. Requires confirm: true; backs up and records edit-job history hashes only.",
    inputSchema: {
      type: "object",
      properties: {
        ...jobPatchProperties(),
        bot: BOT_PROPERTY,
        job: JOB_PROPERTY,
        schedule: { type: "string", minLength: 1, description: "Cron schedule" },
        prompt: { type: "string", minLength: 1, description: "Prompt path inside the fold" },
        confirm: CONFIRM_PROPERTY,
      },
      required: ["bot", "job", "schedule", "prompt", "confirm"],
      additionalProperties: false,
    },
    mutating: true,
  },
  {
    name: "charterfold_job_update",
    description:
      "Update fields of an existing job automation. Requires confirm: true; backs up and records edit-job history hashes only.",
    inputSchema: {
      type: "object",
      properties: {
        bot: BOT_PROPERTY,
        job: JOB_PROPERTY,
        ...jobPatchProperties(),
        confirm: CONFIRM_PROPERTY,
      },
      required: ["bot", "job", "confirm"],
      additionalProperties: false,
    },
    mutating: true,
  },
  {
    name: "charterfold_job_delete",
    description:
      "Delete a job automation from a bot. Requires confirm: true; backs up and records edit-job history hashes only.",
    inputSchema: {
      type: "object",
      properties: {
        bot: BOT_PROPERTY,
        job: JOB_PROPERTY,
        confirm: CONFIRM_PROPERTY,
      },
      required: ["bot", "job", "confirm"],
      additionalProperties: false,
    },
    mutating: true,
  },
];

export function listTools(enableMutations: boolean): ToolDefinition[] {
  const tools = enableMutations ? [...READ_TOOLS, ...MUTATION_TOOLS] : [...READ_TOOLS];
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  })) as ToolDefinition[];
}

function allTools(): ToolDefinition[] {
  return [...READ_TOOLS, ...MUTATION_TOOLS];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function argsObject(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new ToolError("tool arguments must be an object");
  return value;
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new ToolError(`${key} must be a non-empty string`);
  }
  return value;
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(args, key) || args[key] === undefined) return undefined;
  const value = args[key];
  if (typeof value !== "string") throw new ToolError(`${key} must be a string`);
  return value;
}

function optionalNullableString(
  args: Record<string, unknown>,
  key: string,
): string | null | undefined {
  if (!Object.prototype.hasOwnProperty.call(args, key) || args[key] === undefined) return undefined;
  const value = args[key];
  if (value === null || typeof value === "string") return value;
  throw new ToolError(`${key} must be a string or null`);
}

function optionalStringArray(args: Record<string, unknown>, key: string): string[] | undefined {
  if (!Object.prototype.hasOwnProperty.call(args, key) || args[key] === undefined) return undefined;
  const value = args[key];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new ToolError(`${key} must be a list of strings`);
  }
  return value as string[];
}

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  if (!Object.prototype.hasOwnProperty.call(args, key) || args[key] === undefined) return undefined;
  const value = args[key];
  if (typeof value !== "boolean") throw new ToolError(`${key} must be a boolean`);
  return value;
}

function parseSelector(args: Record<string, unknown>): PromptSelector {
  const bot = requiredString(args, "bot");
  const target = requiredString(args, "target");
  if (target !== "charter" && target !== "job") {
    throw new ToolError('target must be "charter" or "job"');
  }
  const selector: PromptSelector = { bot, target };
  if (target === "job") selector.job = requiredString(args, "job");
  return selector;
}

function parseRewriteRequest(args: Record<string, unknown>): RewriteRequest {
  const instruction = requiredString(args, "instruction");
  if (instruction.trim().length === 0) throw new ToolError("instruction must not be blank");
  const mode = optionalString(args, "mode");
  if (mode !== undefined && mode !== "inspect" && mode !== "rewrite") {
    throw new ToolError('mode must be "inspect" or "rewrite"');
  }
  const target = optionalString(args, "target");
  if (target !== undefined && target !== "charter" && target !== "job" && target !== "both") {
    throw new ToolError('target must be "charter", "job", or "both"');
  }
  const model = optionalString(args, "model");
  if (model !== undefined && model.trim().length === 0) {
    throw new ToolError("model must be a non-empty string");
  }
  const effort = optionalNullableString(args, "effort");
  let maxTokens: number | null | undefined;
  if (Object.prototype.hasOwnProperty.call(args, "maxTokens") && args.maxTokens !== undefined) {
    const value = args.maxTokens;
    if (value === null) {
      maxTokens = null;
    } else if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < 1 ||
      value > 1_000_000
    ) {
      throw new ToolError("maxTokens must be an integer between 1 and 1000000");
    } else {
      maxTokens = value;
    }
  }
  const bots = optionalStringArray(args, "bots");
  const jobs = optionalStringArray(args, "jobs");
  return {
    instruction,
    ...(mode !== undefined ? { mode } : {}),
    ...(target !== undefined ? { target } : {}),
    ...(bots !== undefined ? { bots } : {}),
    ...(jobs !== undefined ? { jobs } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
  };
}

const JOB_PATCH_FIELDS = [
  "schedule",
  "prompt",
  "timezone",
  "agent",
  "model",
  "effort",
  "runsIn",
  "precheck",
  "enabled",
  "promptContent",
] as const;

function parseJobPatch(args: Record<string, unknown>): JobPatch {
  const patch: JobPatch = {};
  for (const field of JOB_PATCH_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(args, field)) continue;
    const value = args[field];
    if (field === "promptContent") {
      if (typeof value !== "string") throw new ToolError("promptContent must be a string");
      patch.promptContent = value;
      continue;
    }
    if (field === "precheck") {
      if (value !== null && !isRecord(value)) {
        throw new ToolError("precheck must be an object or null");
      }
      (patch as Record<string, unknown>).precheck = value;
      continue;
    }
    if (field === "enabled" && value !== null && typeof value !== "boolean") {
      throw new ToolError("enabled must be a boolean or null");
    }
    if (field === "runsIn" && value !== null && value !== "new" && value !== "existing") {
      throw new ToolError('runsIn must be "new", "existing", or null');
    }
    if (field !== "enabled" && field !== "runsIn" && value !== null && typeof value !== "string") {
      throw new ToolError(`${field} must be a string or null`);
    }
    (patch as Record<string, unknown>)[field] = value;
  }
  return patch;
}

function parseJobRequest(
  args: Record<string, unknown>,
  actionInput: unknown,
): JobMutationRequest {
  const bot = requiredString(args, "bot");
  const job = requiredString(args, "job");
  if (actionInput !== "create" && actionInput !== "update" && actionInput !== "delete") {
    throw new ToolError('action must be "create", "update", or "delete"');
  }
  if (actionInput === "delete") {
    for (const field of JOB_PATCH_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(args, field)) {
        throw new ToolError(`delete does not accept ${field}`);
      }
    }
    return { action: "delete", bot, job };
  }
  const patch = parseJobPatch(args);
  if (actionInput === "create") {
    if (typeof args.schedule !== "string" || typeof args.prompt !== "string") {
      throw new ToolError("schedule and prompt are required when creating a job");
    }
    return {
      action: "create",
      bot,
      job,
      ...patch,
      schedule: args.schedule,
      prompt: args.prompt,
    };
  }
  if (Object.keys(patch).length === 0) {
    throw new ToolError("update requires at least one job field or promptContent");
  }
  return { action: "update", bot, job, ...patch };
}

function parseCapabilitiesInput(args: Record<string, unknown>): CustomCapability[] {
  if (!Array.isArray(args.capabilities)) {
    throw new ToolError("capabilities must be a list");
  }
  return args.capabilities.map((entry) => {
    if (!isRecord(entry) || typeof entry.name !== "string") {
      throw new ToolError("each capability needs a name");
    }
    return {
      name: entry.name,
      ...(typeof entry.description === "string" ? { description: entry.description } : {}),
      ...(isRecord(entry.install)
        ? { install: entry.install as unknown as CustomCapability["install"] }
        : {}),
    };
  });
}

function parseMcpPresetsInput(args: Record<string, unknown>): McpServerEntry[] {
  if (!Array.isArray(args.servers)) throw new ToolError("servers must be a list");
  return args.servers.map((entry) => {
    if (!isRecord(entry) || typeof entry.name !== "string") {
      throw new ToolError("each MCP preset needs a name");
    }
    const env: McpServerEntry["env"] = [];
    if (Array.isArray(entry.env)) {
      for (const envEntry of entry.env) {
        if (!isRecord(envEntry) || typeof envEntry.key !== "string") continue;
        if (typeof envEntry.secret === "string") env.push({ key: envEntry.key, secret: envEntry.secret });
        else if (typeof envEntry.value === "string") env.push({ key: envEntry.key, value: envEntry.value });
      }
    }
    return {
      name: entry.name,
      enabled: entry.enabled !== false,
      ...(typeof entry.command === "string" ? { command: entry.command } : {}),
      args: Array.isArray(entry.args)
        ? entry.args.filter((arg): arg is string => typeof arg === "string")
        : [],
      env,
    };
  });
}

function parseSkillsInput(args: Record<string, unknown>): SkillDefinition[] {
  if (!Array.isArray(args.skills)) throw new ToolError("skills must be a list");
  return args.skills.map((entry) => {
    if (!isRecord(entry) || typeof entry.name !== "string") {
      throw new ToolError("each skill needs a name");
    }
    const grants: SkillDefinition["grants"] = [];
    if (Array.isArray(entry.grants)) {
      for (const grant of entry.grants) {
        if (!isRecord(grant) || typeof grant.bot !== "string") continue;
        if (grant.access !== "read-only" && grant.access !== "read-write") continue;
        grants.push({ bot: grant.bot, access: grant.access });
      }
    }
    return {
      name: entry.name,
      ...(typeof entry.description === "string" ? { description: entry.description } : {}),
      ...(typeof entry.content === "string" ? { content: entry.content } : {}),
      path: typeof entry.path === "string" && entry.path.length > 0 ? entry.path : `skills/${entry.name}`,
      grants,
    };
  });
}

function parseBotConfigInput(args: Record<string, unknown>): BotConfigUpdateRequest {
  const request = {
    metadata: isRecord(args.metadata) ? args.metadata : {},
    runtime: isRecord(args.runtime) ? args.runtime : {},
    modelPolicy: args.modelPolicy,
    mcpServers: Array.isArray(args.mcpServers) ? args.mcpServers : [],
    ...(Array.isArray(args.skills) ? { skills: args.skills } : {}),
    ...(Array.isArray(args.secretValues) ? { secretValues: args.secretValues } : {}),
    ...(typeof args.expectedSpecSha256 === "string"
      ? { expectedSpecSha256: args.expectedSpecSha256 }
      : {}),
  };
  return request as unknown as BotConfigUpdateRequest;
}

function parseProvisionInput(args: Record<string, unknown>): ProvisionBotInput {
  const name = requiredString(args, "name");
  if (!isRecord(args.charter) || typeof args.charter.content !== "string") {
    throw new ToolError("charter.content must be a string");
  }
  if (!isRecord(args.runtime) || typeof args.runtime.adapter !== "string") {
    throw new ToolError("runtime.adapter must be a string");
  }
  if (
    args.modelPolicy !== "shared" &&
    !(isRecord(args.modelPolicy) && typeof args.modelPolicy.model === "string")
  ) {
    throw new ToolError('modelPolicy must be "shared" or { model, effort? }');
  }
  if (args.secrets !== undefined && !Array.isArray(args.secrets)) {
    throw new ToolError("secrets must be a list");
  }
  const input: ProvisionBotInput = {
    name,
    modelPolicy: args.modelPolicy as ProvisionBotInput["modelPolicy"],
    charter: {
      content: args.charter.content,
      ...(typeof args.charter.path === "string" && args.charter.path.length > 0
        ? { path: args.charter.path }
        : {}),
    },
    runtime: args.runtime as unknown as ProvisionBotInput["runtime"],
    ...(optionalString(args, "repo") !== undefined ? { repo: optionalString(args, "repo") } : {}),
    ...(optionalString(args, "githubIdentity") !== undefined
      ? { githubIdentity: optionalString(args, "githubIdentity") }
      : {}),
    ...(optionalString(args, "forge") !== undefined
      ? { forge: optionalString(args, "forge") }
      : {}),
    ...(optionalString(args, "gitHost") !== undefined
      ? { gitHost: optionalString(args, "gitHost") }
      : {}),
    ...(optionalString(args, "identity") !== undefined
      ? { identity: optionalString(args, "identity") }
      : {}),
  };
  if (args.skills !== undefined) {
    if (!Array.isArray(args.skills)) throw new ToolError("skills must be a list");
    input.skills = args.skills.map((entry) => {
      if (!isRecord(entry) || typeof entry.name !== "string") {
        throw new ToolError("each skill grant needs a name");
      }
      if (entry.access !== "read-only" && entry.access !== "read-write") {
        throw new ToolError("skill grant access must be read-only or read-write");
      }
      return { name: entry.name, access: entry.access };
    });
  }
  if (args.mcp !== undefined) {
    if (!isRecord(args.mcp) || !Array.isArray(args.mcp.servers)) {
      throw new ToolError("mcp.servers must be a list");
    }
    input.mcp = {
      servers: args.mcp.servers as ProvisionBotInput["mcp"] extends infer T
        ? T extends { servers: infer S }
          ? S
          : never
        : never,
    };
  }
  if (Array.isArray(args.secrets)) {
    input.secrets = args.secrets.map((entry) => {
      if (!isRecord(entry) || typeof entry.name !== "string") {
        throw new ToolError("each secret needs a name");
      }
      if (entry.value !== undefined && typeof entry.value !== "string") {
        throw new ToolError("secret value must be a string");
      }
      if (entry.binding !== undefined && !isRecord(entry.binding)) {
        throw new ToolError("secret binding must be an object");
      }
      return {
        name: entry.name,
        ...(typeof entry.value === "string" ? { value: entry.value } : {}),
        ...(isRecord(entry.binding)
          ? {
              binding:
                entry.binding as unknown as NonNullable<ProvisionBotInput["secrets"]>[number]["binding"],
            }
          : {}),
      };
    });
  }
  return input;
}

function parseProposals(args: Record<string, unknown>): RewriteApplyProposal[] {
  if (!Array.isArray(args.proposals) || args.proposals.length === 0) {
    throw new ToolError("proposals must be a non-empty list");
  }
  return args.proposals.map((entry) => {
    if (!isRecord(entry)) throw new ToolError("each proposal must be an object");
    if (typeof entry.bot !== "string" || entry.bot.length === 0) {
      throw new ToolError("proposal bot is required");
    }
    if (entry.target !== "charter" && entry.target !== "job") {
      throw new ToolError('proposal target must be "charter" or "job"');
    }
    if (entry.target === "job" && (typeof entry.job !== "string" || entry.job.length === 0)) {
      throw new ToolError('proposal job is required for target "job"');
    }
    if (typeof entry.proposedContent !== "string") {
      throw new ToolError("proposal proposedContent must be a string");
    }
    if (entry.oldSha256 !== undefined && typeof entry.oldSha256 !== "string") {
      throw new ToolError("proposal oldSha256 must be a string");
    }
    return {
      bot: entry.bot,
      target: entry.target,
      ...(entry.target === "job" ? { job: entry.job as string } : {}),
      proposedContent: entry.proposedContent,
      ...(entry.oldSha256 !== undefined ? { oldSha256: entry.oldSha256 } : {}),
    };
  });
}

function parseBotRemoveFlags(args: Record<string, unknown>): BotRemoveFlags {
  const removeRuntime = optionalBoolean(args, "removeRuntime");
  const removeSecrets = optionalBoolean(args, "removeSecrets");
  return {
    ...(removeRuntime !== undefined ? { removeRuntime } : {}),
    ...(removeSecrets !== undefined ? { removeSecrets } : {}),
  };
}

function parseAdoptPreview(args: Record<string, unknown>): {
  sharedModel?: string;
  sharedEffort?: string;
} {
  const sharedModel = optionalString(args, "sharedModel");
  const sharedEffort = optionalString(args, "sharedEffort");
  return {
    ...(sharedModel !== undefined ? { sharedModel } : {}),
    ...(sharedEffort !== undefined ? { sharedEffort } : {}),
  };
}

export async function executeTool(
  name: string,
  rawArgs: unknown,
  backend: CharterfoldBackend,
  options: { enableMutations: boolean },
): Promise<unknown> {
  const definition = allTools().find((tool) => tool.name === name);
  if (definition === undefined) {
    throw new ToolError(`Unknown tool: ${name}`);
  }
  const args = argsObject(rawArgs);
  if (definition.mutating) {
    if (!options.enableMutations) {
      throw new ToolError(
        "Mutating tools are disabled by default; start charterfold-mcp with --enable-mutations or CHARTERFOLD_MCP_ENABLE_MUTATIONS=1",
      );
    }
    if (args.confirm !== true) {
      throw new ToolError(`${name} requires explicit confirmation: pass confirm: true`);
    }
  }

  switch (name) {
    case "charterfold_orca_runtime_status":
      return backend.orcaRuntimeStatus(optionalString(args, "targetVersion"));
    case "charterfold_orca_runtime_preview":
      return backend.orcaRuntimePreview(optionalString(args, "targetVersion"));
    case "charterfold_fold":
      return backend.fold();
    case "charterfold_validate":
      return backend.validate();
    case "charterfold_list":
      return backend.list();
    case "charterfold_effective":
      return backend.effective(optionalString(args, "bot"));
    case "charterfold_plan":
      return backend.plan();
    case "charterfold_models":
      return backend.models();
    case "charterfold_prompt_read":
      return backend.promptRead(parseSelector(args));
    case "charterfold_prompt_diff":
      return backend.promptDiff(optionalString(args, "bot"));
    case "charterfold_prompt_rewrite_preview":
      return backend.promptRewritePreview(parseRewriteRequest(args));
    case "charterfold_jobs_list":
      return backend.jobsList(optionalString(args, "bot"));
    case "charterfold_job_get":
      return backend.jobGet(requiredString(args, "bot"), requiredString(args, "job"));
    case "charterfold_job_preview":
      return backend.jobPreview(parseJobRequest(args, args.action));
    case "charterfold_history":
      return backend.history();
    case "charterfold_secrets":
      return backend.secrets();
    case "charterfold_status":
      return backend.status();
    case "charterfold_watch":
      return backend.watch();
    case "charterfold_capabilities_list":
      return backend.capabilitiesList();
    case "charterfold_bot_config_get":
      return backend.botConfigGet(requiredString(args, "bot"));
    case "charterfold_bot_config_preview":
      return backend.botConfigPreview(requiredString(args, "bot"), parseBotConfigInput(args));
    case "charterfold_skills_list":
      return backend.skillsList();
    case "charterfold_mcp_presets_list":
      return backend.mcpPresetsList();
    case "charterfold_templates_list":
      return backend.templatesList();
    case "charterfold_provision_preview":
      return backend.provisionPreview(parseProvisionInput(args));
    case "charterfold_bot_remove_preview":
      return backend.botRemovePreview(requiredString(args, "bot"), parseBotRemoveFlags(args));
    case "charterfold_adopt_preview":
      return backend.adoptPreview(parseAdoptPreview(args));
    case "charterfold_orca_runtime_update":
      return backend.orcaRuntimeUpdate(optionalString(args, "targetVersion"));
    case "charterfold_apply":
      return backend.apply();
    case "charterfold_policy_edit": {
      const model = requiredString(args, "model");
      const effort = optionalNullableString(args, "effort");
      return backend.policyEdit(model, effort);
    }
    case "charterfold_prompt_edit":
      return backend.promptEdit(parseSelector(args), requiredString(args, "content"));
    case "charterfold_prompt_restore": {
      const bot = requiredString(args, "bot");
      const backup = optionalString(args, "backup");
      return backend.promptRestore(bot, backup);
    }
    case "charterfold_prompt_rewrite_apply":
      return backend.rewriteApply(parseProposals(args));
    case "charterfold_capabilities_save":
      return backend.capabilitiesSave(parseCapabilitiesInput(args));
    case "charterfold_mcp_presets_save":
      return backend.mcpPresetsSave(parseMcpPresetsInput(args));
    case "charterfold_skills_save":
      return backend.skillsSave(parseSkillsInput(args));
    case "charterfold_bot_config_update":
      return backend.botConfigUpdate(requiredString(args, "bot"), parseBotConfigInput(args));
    case "charterfold_bot_restart":
      return backend.botRestart(requiredString(args, "bot"));
    case "charterfold_provision_bot":
      return backend.provision(parseProvisionInput(args));
    case "charterfold_bot_remove":
      return backend.botRemove(requiredString(args, "bot"), parseBotRemoveFlags(args));
    case "charterfold_adopt": {
      const override = optionalBoolean(args, "override");
      return backend.adopt({
        ...(override !== undefined ? { override } : {}),
        ...parseAdoptPreview(args),
      });
    }
    case "charterfold_job_create": {
      const bot = requiredString(args, "bot");
      const job = requiredString(args, "job");
      const schedule = requiredString(args, "schedule");
      const prompt = requiredString(args, "prompt");
      const patch = parseJobPatch(args);
      const input: JobCreateInput = { bot, job, schedule, prompt, ...patch };
      return backend.jobCreate(input);
    }
    case "charterfold_job_update": {
      const bot = requiredString(args, "bot");
      const job = requiredString(args, "job");
      const patch = parseJobPatch(args);
      if (Object.keys(patch).length === 0) {
        throw new ToolError("update requires at least one job field or promptContent");
      }
      return backend.jobUpdate(bot, job, patch);
    }
    case "charterfold_job_delete":
      return backend.jobDelete(requiredString(args, "bot"), requiredString(args, "job"));
    default:
      throw new ToolError(`Unknown tool: ${name}`);
  }
}
