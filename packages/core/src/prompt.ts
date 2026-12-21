import { readFileSync } from "node:fs";
import { createPatch } from "diff";
import type { Adapter } from "./adapter.ts";
import { hashPrompt, PlanError } from "./plan.ts";
import type { Fold } from "./types.ts";
import { compareText } from "./util.ts";

export type PromptTarget = "charter" | "job";

export interface PromptDiff {
  bot: string;
  target: PromptTarget;
  job?: string;
  declared: string;
  status: "same" | "changed" | "missing-live" | "missing-desired";
  desiredSha256: string | null;
  liveSha256: string | null;
  patch: string | null;
}

export interface PromptDiffOptions {
  bot?: string;
}

function desiredText(path: string | null): string | null {
  if (path === null) return null;
  return readFileSync(path, "utf8");
}

async function buildDiff(
  adapter: Adapter,
  bot: string,
  target: PromptTarget,
  job: string | undefined,
  declared: string,
  desired: string | null,
): Promise<PromptDiff> {
  const lookup = job !== undefined ? { target: "job" as const, job } : { target: "charter" as const };
  const live = await adapter.readPrompt(bot, declared, lookup);
  const desiredHash = desired === null ? null : hashPrompt(desired);
  const liveHash = live === null ? null : hashPrompt(live);

  let status: PromptDiff["status"];
  if (desired === null) status = "missing-desired";
  else if (live === null) status = "missing-live";
  else status = desiredHash === liveHash ? "same" : "changed";

  const patch =
    status === "same" || status === "missing-desired"
      ? null
      : createPatch(`${bot}/${declared}`, live ?? "", desired ?? "", "", "");

  const diff: PromptDiff = {
    bot,
    target,
    declared,
    status,
    desiredSha256: desiredHash,
    liveSha256: liveHash,
    patch,
  };
  if (job !== undefined) diff.job = job;
  return diff;
}

export async function diffPrompts(
  fold: Fold,
  adapter: Adapter,
  options: PromptDiffOptions = {},
): Promise<PromptDiff[]> {
  if (!fold.ok) {
    throw new PlanError("Cannot diff prompts of an invalid fold; run 'charterfold validate' first");
  }

  const bots = fold.bots
    .filter((bot) => bot.spec.runtime.adapter === adapter.id)
    .sort((a, b) => compareText(a.name, b.name));
  if (options.bot !== undefined && !bots.some((bot) => bot.name === options.bot)) {
    throw new PlanError(`Bot "${options.bot}" not found for adapter "${adapter.id}"`);
  }

  const diffs: PromptDiff[] = [];
  for (const bot of bots) {
    if (options.bot !== undefined && bot.name !== options.bot) continue;
    diffs.push(
      await buildDiff(
        adapter,
        bot.name,
        "charter",
        undefined,
        bot.prompts.charter.declared,
        desiredText(bot.prompts.charter.path),
      ),
    );
    const jobs = [...bot.prompts.jobs].sort((a, b) => compareText(a.name, b.name));
    for (const job of jobs) {
      diffs.push(
        await buildDiff(
          adapter,
          bot.name,
          "job",
          job.name,
          job.prompt.declared,
          desiredText(job.prompt.path),
        ),
      );
    }
  }
  return diffs;
}
