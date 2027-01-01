export interface RemoveBotFileSummary {
  path: string;
  kind: "spec" | "charter" | "job-prompt" | "skills";
  job?: string;
}

export interface RemoveBotResultSummary {
  bot: string;
  removed: string[];
  backups: string[];
  runtime: { removed?: boolean; container?: string };
  secrets: { deleted?: boolean; deletedFiles?: string[] };
}

export function fileKindLabel(file: RemoveBotFileSummary): string {
  if (file.kind === "job-prompt") return file.job ? `job ${file.job}` : "job prompt";
  return file.kind;
}

export function shortSha(sha: string | null): string {
  return sha !== null ? sha.slice(0, 12) : "missing";
}

export function summarizeRemoval(result: RemoveBotResultSummary): string {
  const foldFiles = `${result.removed.length} fold file${result.removed.length === 1 ? "" : "s"} removed`;
  const runtimeText = result.runtime.removed
    ? result.runtime.container !== undefined
      ? `live container ${result.runtime.container} removed`
      : "live runtime removed"
    : "live runtime kept";
  const deletedSecrets = result.secrets.deletedFiles?.length ?? 0;
  const secretsText =
    deletedSecrets > 0
      ? `${deletedSecrets} secret source file${deletedSecrets === 1 ? "" : "s"} deleted`
      : "secret sources kept";
  const backups = `${result.backups.length} backup${result.backups.length === 1 ? "" : "s"}`;
  return `${result.bot} removed from the fold · ${foldFiles} · ${runtimeText} · ${secretsText} · ${backups} · history: remove-bot`;
}
