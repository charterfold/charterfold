import { existsSync, readFileSync } from "node:fs";
import type {
  ModelCatalogEntry,
  ModelCatalogInfo,
  WatchAutomationSignal,
  WatchBotSignals,
  WatchContainerSignal,
  WatchKeyStatus,
  WatchMountStatus,
  WatchOwnerSignal,
  WatchPortBinding,
  WatchRun,
  WatchSecretModeSummary,
  WatchSignalError,
  WatchSignals,
} from "./adapter.ts";
import { compareText } from "./util.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeMode(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value.toString(8);
  if (typeof value === "string" && /^0?[0-7]{3,4}$/.test(value.trim())) {
    const trimmed = value.trim();
    return trimmed.replace(/^0+/, "").padStart(3, "0");
  }
  return undefined;
}

function sanitizeContainer(raw: unknown): WatchContainerSignal | undefined {
  if (!isRecord(raw) || typeof raw.running !== "boolean") return undefined;
  const container: WatchContainerSignal = { running: raw.running };
  if (typeof raw.name === "string") container.name = raw.name;
  if (Array.isArray(raw.bots)) {
    const bots = raw.bots.filter((entry): entry is string => typeof entry === "string").sort(compareText);
    container.bots = bots;
  }
  if (raw.isolation === "ok" || raw.isolation === "multi-bot") container.isolation = raw.isolation;
  if (Array.isArray(raw.ports)) {
    const ports: WatchPortBinding[] = [];
    for (const entry of raw.ports) {
      if (
        !isRecord(entry) ||
        typeof entry.publish !== "number" ||
        typeof entry.target !== "number" ||
        typeof entry.listening !== "boolean"
      ) {
        continue;
      }
      const port: WatchPortBinding = {
        publish: entry.publish,
        target: entry.target,
        listening: entry.listening,
      };
      if (typeof entry.bind === "string") port.bind = entry.bind;
      if (entry.protocol === "tcp" || entry.protocol === "udp") port.protocol = entry.protocol;
      ports.push(port);
    }
    container.ports = ports;
  }
  if (Array.isArray(raw.mounts)) {
    const mounts: WatchMountStatus[] = [];
    for (const entry of raw.mounts) {
      if (
        !isRecord(entry) ||
        typeof entry.source !== "string" ||
        typeof entry.target !== "string" ||
        typeof entry.readOnly !== "boolean"
      ) {
        continue;
      }
      mounts.push({
        source: entry.source,
        target: entry.target,
        readOnly: entry.readOnly,
      });
    }
    container.mounts = mounts;
  }
  if (Array.isArray(raw.secretModes)) {
    const secretModes: WatchSecretModeSummary[] = [];
    for (const entry of raw.secretModes) {
      if (!isRecord(entry) || typeof entry.dir !== "string" || !Array.isArray(entry.files)) continue;
      const files = entry.files
        .filter(
          (file): file is { name: string; mode: string | number } =>
            isRecord(file) &&
            typeof file.name === "string" &&
            (typeof file.mode === "string" || typeof file.mode === "number"),
        )
        .map((file) => ({ name: file.name, mode: safeMode(file.mode) ?? "unknown" }))
        .sort((a, b) => compareText(a.name, b.name));
      const summary: WatchSecretModeSummary = { dir: entry.dir, files };
      const dirMode = safeMode(entry.dirMode);
      if (dirMode !== undefined) summary.dirMode = dirMode;
      secretModes.push(summary);
    }
    container.secretModes = secretModes;
  }
  return container;
}

function sanitizeAutomations(raw: unknown): WatchAutomationSignal[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const automations: WatchAutomationSignal[] = [];
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.name !== "string") continue;
    const automation: WatchAutomationSignal = { name: entry.name };
    if (typeof entry.id === "string") automation.id = entry.id;
    if (typeof entry.enabled === "boolean") automation.enabled = entry.enabled;
    if (entry.ownerOverride === true) automation.ownerOverride = true;
    automations.push(automation);
  }
  automations.sort((a, b) => compareText(a.name, b.name));
  return automations;
}

function sanitizeOwner(raw: unknown): WatchOwnerSignal | undefined {
  if (
    !isRecord(raw) ||
    typeof raw.homeChat !== "boolean" ||
    typeof raw.avatar !== "boolean"
  ) {
    return undefined;
  }
  return { homeChat: raw.homeChat, avatar: raw.avatar };
}

function sanitizeErrors(raw: unknown): WatchSignalError[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const errors: WatchSignalError[] = [];
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.code !== "string" || typeof entry.message !== "string") {
      continue;
    }
    const error: WatchSignalError = { code: entry.code, message: entry.message };
    if (typeof entry.bot === "string") error.bot = entry.bot;
    errors.push(error);
  }
  return errors;
}

export function sanitizeWatchSignals(
  raw: unknown,
  adapterId: string,
  sourceName = "watch.json",
): WatchSignals {
  if (!isRecord(raw) || !Array.isArray(raw.bots)) {
    throw new Error(`Invalid watch signals file: expected a bots array`);
  }
  const bots: WatchBotSignals[] = raw.bots.map((entry, index) => {
    if (!isRecord(entry) || typeof entry.name !== "string" || typeof entry.alive !== "boolean") {
      throw new Error(`Invalid watch signals entry at bots[${index}]`);
    }
    const signal: WatchBotSignals = { name: entry.name, alive: entry.alive };
    if (entry.lastHeartbeatAt === null || typeof entry.lastHeartbeatAt === "string") {
      signal.lastHeartbeatAt = entry.lastHeartbeatAt;
    }
    if (entry.model === null || typeof entry.model === "string") {
      signal.model = entry.model;
    }
    if (entry.keys !== undefined) {
      if (
        !Array.isArray(entry.keys) ||
        !entry.keys.every(
          (key) => isRecord(key) && typeof key.name === "string" && typeof key.present === "boolean",
        )
      ) {
        throw new Error(`Invalid watch signals keys at bots[${index}]`);
      }
      signal.keys = entry.keys.map((key) => ({
        name: (key as WatchKeyStatus).name,
        present: (key as WatchKeyStatus).present,
      }));
    }
    if (entry.runs !== undefined) {
      if (!Array.isArray(entry.runs)) {
        throw new Error(`Invalid watch signals runs at bots[${index}]`);
      }
      signal.runs = entry.runs.map((run, runIndex) => {
        if (
          !isRecord(run) ||
          typeof run.id !== "string" ||
          typeof run.startedAt !== "string" ||
          (run.status !== "success" && run.status !== "failed" && run.status !== "running")
        ) {
          throw new Error(`Invalid watch signals run at bots[${index}].runs[${runIndex}]`);
        }
        const parsed: WatchRun = {
          id: run.id,
          startedAt: run.startedAt,
          status: run.status,
        };
        if (typeof run.job === "string") parsed.job = run.job;
        if (run.finishedAt === null || typeof run.finishedAt === "string") {
          parsed.finishedAt = run.finishedAt;
        }
        return parsed;
      });
    }
    if (entry.container !== undefined) {
      const container = sanitizeContainer(entry.container);
      if (container !== undefined) signal.container = container;
    }
    if (entry.automations !== undefined) {
      const automations = sanitizeAutomations(entry.automations);
      if (automations !== undefined) signal.automations = automations;
    }
    if (entry.modelCatalog !== undefined) {
      if (Array.isArray(entry.modelCatalog)) {
        signal.modelCatalog = entry.modelCatalog
          .filter((model): model is string => typeof model === "string")
          .sort(compareText);
      }
    }
    if (entry.agentConfigModel === null || typeof entry.agentConfigModel === "string") {
      signal.agentConfigModel = entry.agentConfigModel;
    }
    if (entry.owner !== undefined) {
      const owner = sanitizeOwner(entry.owner);
      if (owner !== undefined) signal.owner = owner;
    }
    return signal;
  });
  bots.sort((a, b) => compareText(a.name, b.name));
  const result: WatchSignals = { adapter: adapterId, bots };
  const errors = sanitizeErrors(raw.errors);
  if (errors !== undefined && errors.length > 0) result.errors = errors;
  if (raw.modelCatalogInfo !== undefined) {
    const info = sanitizeModelCatalogInfo(raw.modelCatalogInfo, adapterId);
    if (info !== undefined) result.modelCatalogInfo = info;
  }
  void sourceName;
  return result;
}

export function sanitizeModelCatalogInfo(
  raw: unknown,
  fallbackSource: string,
): ModelCatalogInfo | undefined {
  if (!isRecord(raw)) return undefined;
  const models: ModelCatalogEntry[] = [];
  if (Array.isArray(raw.models)) {
    for (const entry of raw.models) {
      if (!isRecord(entry) || typeof entry.id !== "string" || entry.id.trim().length === 0) {
        continue;
      }
      const model: ModelCatalogEntry = {
        id: entry.id.trim(),
        efforts: [],
        defaultEffort: null,
      };
      if (typeof entry.label === "string") model.label = entry.label;
      if (Array.isArray(entry.efforts)) {
        const seen = new Set<string>();
        for (const effort of entry.efforts) {
          if (typeof effort === "string" && effort.length > 0 && !seen.has(effort)) {
            seen.add(effort);
            model.efforts.push({ value: effort });
          } else if (
            isRecord(effort) &&
            typeof effort.value === "string" &&
            effort.value.length > 0 &&
            !seen.has(effort.value)
          ) {
            seen.add(effort.value);
            const parsed = { value: effort.value } as { value: string; label?: string };
            if (typeof effort.label === "string") parsed.label = effort.label;
            model.efforts.push(parsed);
          }
        }
      }
      if (typeof entry.defaultEffort === "string") model.defaultEffort = entry.defaultEffort;
      if (typeof entry.isDefault === "boolean") model.isDefault = entry.isDefault;
      models.push(model);
    }
  }
  models.sort((a, b) => compareText(a.id, b.id));
  const info: ModelCatalogInfo = {
    models,
    source: typeof raw.source === "string" && raw.source.length > 0 ? raw.source : fallbackSource,
    fetchedAt: typeof raw.fetchedAt === "string" ? raw.fetchedAt : null,
    error: typeof raw.error === "string" ? raw.error.slice(0, 300) : null,
  };
  return info;
}

export function readWatchSignalsFile(file: string, adapterId: string): WatchSignals | null {
  if (!existsSync(file)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch {
    throw new Error("Invalid watch signals file: JSON is not valid");
  }
  return sanitizeWatchSignals(raw, adapterId);
}
