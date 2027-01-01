import { useCallback, useEffect, useRef, useState } from "react";
import BrandMark from "./BrandMark.tsx";
import RemoveBotDialog from "./RemoveBotDialog.tsx";
import type { RemoveBotPreviewResponse, RemoveBotResultResponse } from "./RemoveBotDialog.tsx";
import BulkRewritePanel from "./BulkRewritePanel.tsx";
import DiffView from "./DiffView.tsx";
import NewAutomationForm from "./NewAutomationForm.tsx";
import NewBotForm from "./NewBotForm.tsx";
import LibraryPage from "./LibraryPage.tsx";
import BotLibraryAccess from "./BotLibraryAccess.tsx";
import BotConfigEditor from "./BotConfigEditor.tsx";
import OrcaRuntimeCard from "./OrcaRuntimeCard.tsx";
import OrcaRuntimeDialog from "./OrcaRuntimeDialog.tsx";
import type { OrcaRuntimeStatusView } from "./orcaRuntime.ts";
import type { CapabilityRow, McpPresetRow, SkillRow } from "./LibraryPage.tsx";
import type { WorkloadTemplateView } from "./newBotForm.ts";
import { formatRestartTime } from "./restart.ts";
import { summarizeRemoval } from "./removeBot.ts";
import {
  apiFetch,
  forgetApiToken,
  getApiToken,
  setApiToken,
  tokenIsRememberedOnDevice,
} from "./api.ts";

type Policy = "shared" | { model: string; effort?: string };
type View = "fold" | "prompts" | "review" | "library";
type EditorMode = "edit" | "diff";

interface Finding {
  code: string;
  severity: "error" | "warning";
  bot?: string;
  field?: string;
  message: string;
}

interface McpEnvView {
  key: string;
  value?: string;
  secret?: string;
}

interface McpServerView {
  name: string;
  command: string;
  args: string[];
  env: McpEnvView[];
  source: string;
}

interface AgentConfigView {
  profile: string;
  sha256: string | null;
  model: string | null;
  modelSource: string;
  servers: string[];
  disabled: string[];
  secretEnv: Array<{ server: string; key: string; secret: string }>;
}

interface RuntimeView {
  image: { recipe: string; override?: { base?: string; tools?: string[] } } | null;
  container: Record<string, unknown> | null;
  ports: Array<{ bind?: string; publish: number; target: number; protocol?: string }>;
  volumes: Array<{ source: string; target: string; readOnly?: boolean }>;
  env: Record<string, string>;
}

interface JobRow {
  name: string;
  schedule: string;
  prompt?: string;
  timezone?: string | null;
  agent?: string | null;
  enabled?: boolean;
  runsIn?: string;
  model?: string | null;
  effort?: string | null;
  effectiveModel?: string | null;
  modelSource?: string;
  effectiveEffort?: string | null;
  effectiveEffortSource?: string | null;
}

interface BotRow {
  name: string;
  file: string;
  adapter: string;
  placement: string | null;
  declared: Policy;
  effectiveModel: string | null;
  effectiveEffort: string | null;
  policySource: string;
  jobs: JobRow[];
  secrets: string[];
  secretBindings?: Array<{
    secret: string;
    targetDir: string;
    fileName: string;
    readOnly: boolean;
    consumer: string;
    envName?: string;
    wrapperKind?: string;
    knownHostsSecret?: string;
  }>;
  mcp?: { servers: McpServerView[]; disabled: string[] };
  agentConfig?: AgentConfigView;
  runtime?: RuntimeView;
}

interface FoldResponse {
  ok: boolean;
  sharedModel: string | null;
  sharedEffort: string | null;
  bots: BotRow[];
  findings: Finding[];
  summary: { bots: number; errors: number; warnings: number };
}

interface CatalogEffortView {
  value: string;
  label?: string;
}

interface CatalogModelView {
  id: string;
  label?: string;
  efforts: CatalogEffortView[];
  defaultEffort: string | null;
  isDefault?: boolean;
}

interface CatalogResponse {
  ok: boolean;
  adapter: string;
  models: CatalogModelView[];
  source: string;
  fetchedAt: string | null;
  error: string | null;
}

interface HealthResponse {
  ok: boolean;
  name: string;
  adapter: string;
}

interface PromptFileResponse {
  ok: boolean;
  bot: string;
  target: "charter" | "job";
  job?: string;
  declared: string;
  content: string;
  sha256: string;
}

interface PromptEditResponse {
  ok: boolean;
  changed: boolean;
  patch: string | null;
  backup?: string;
}

interface PolicyEditResponse {
  ok: boolean;
  model: string;
  effort?: string;
  changed: boolean;
  backup?: string;
}

interface PlanAction {
  kind: string;
  bot: string;
  job?: string;
  secret?: string;
  mode?: string;
  schedule?: string;
  changes?: string[];
  sha256?: string;
  profile?: string;
  action?: string;
  message?: string;
  model?: string;
  servers?: string[];
  disabled?: string[];
}

interface PlanResponse {
  ok: boolean;
  actions: PlanAction[];
  summary: { changes: number; noOps: number };
}

interface PromptDiff {
  bot: string;
  target: "charter" | "job";
  job?: string;
  declared: string;
  status: string;
  patch: string | null;
}

interface PromptsResponse {
  ok: boolean;
  diffs: PromptDiff[];
  summary: {
    total: number;
    same: number;
    changed: number;
    missingLive: number;
    missingDesired?: number;
  };
}

interface WatchFinding {
  code: string;
  severity: "error" | "warning";
  bot: string;
  message: string;
}

interface AlertResult {
  alert: string;
  bot: string;
  code: string;
  status: string;
}

interface WatchResponse {
  ok: boolean;
  findings: WatchFinding[];
  alerts: AlertResult[];
  summary: { bots: number; errors: number; warnings: number; alerts: number };
}

interface ApplyResponse {
  ok: boolean;
  applied: number;
  changedBots: string[];
  backups: string[];
}

interface RestartInfoResponse {
  ok: boolean;
  bot: string;
  adapter: string;
  supported: boolean;
  container?: string;
  running?: boolean;
  reason?: string;
}

interface RestartResponse {
  ok: boolean;
  bot: string;
  adapter: string;
  container: string;
  restartedAt: string;
}

interface SecretBindingView {
  targetDir: string;
  fileName: string;
  readOnly: boolean;
  consumer: string;
  envName?: string;
  wrapperKind?: string;
  knownHostsSecret?: string;
}

interface SecretRow {
  bot: string;
  name: string;
  scope: string;
  sourceStatus: string;
  runtimeStatus: string;
  status: string;
  sourceSha256: string | null;
  runtimeSha256: string | null;
  binding?: SecretBindingView;
}

interface SecretsResponse {
  ok: boolean;
  supported?: boolean;
  message?: string;
  secrets: SecretRow[];
  summary: { total: number; inSync: number; rotate: number; missingSource: number; orphan: number };
}

async function getJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await apiFetch(url, init);
  if (response.status === 401) throw new Error("Authentication required");
  const data = (await response.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!response.ok) {
    throw new Error(data?.error ?? `Request failed (${response.status})`);
  }
  if (data === null) throw new Error(`Invalid JSON response from ${url}`);
  return data;
}

function secretBindingText(binding: SecretBindingView | undefined): string {
  if (binding === undefined) return "";
  const consumer = binding.envName
    ? `${binding.consumer}(${binding.envName})`
    : binding.wrapperKind
      ? `${binding.consumer}(${binding.wrapperKind})`
      : binding.knownHostsSecret
        ? `${binding.consumer}(${binding.knownHostsSecret})`
        : binding.consumer;
  return `→ ${binding.targetDir}/${binding.fileName} · ${consumer}`;
}

function shortModel(model: string | null | undefined): string {
  if (!model) return "unresolved";
  const parts = model.split("/");
  return parts[parts.length - 1] || model;
}

function initials(name: string): string {
  const trimmed = name.trim();
  return trimmed.length > 0 ? trimmed[0].toUpperCase() : "?";
}

function actionDetail(action: PlanAction): string | null {
  if (action.kind === "update-job" && action.changes && action.changes.length > 0) {
    return `Changes: ${action.changes.join(", ")}`;
  }
  if (action.kind === "write-job-prompt" || action.kind === "write-charter") {
    return `sha256 ${action.sha256?.slice(0, 12) ?? "—"}`;
  }
  if (action.kind === "create-job") return `Schedule ${action.schedule ?? "—"}`;
  if (action.kind === "update-secret" || action.kind === "write-secret") {
    return `Secret ${action.secret ?? "—"}`;
  }
  if (action.kind === "update-mcp") {
    return `Servers: ${action.servers?.join(", ") || "none"}`;
  }
  if (action.kind === "owner-action" && action.message) return action.message;
  if (action.kind === "update-bot" && action.changes) return action.changes.join(", ");
  return null;
}

function statusLabel(status: string): string {
  switch (status) {
    case "same":
      return "in sync";
    case "changed":
      return "changed";
    case "missing-live":
      return "missing live";
    case "missing-desired":
      return "missing desired";
    default:
      return status;
  }
}

function Icon({ name }: { name: "fold" | "prompts" | "review" | "library" | "refresh" | "close" | "chevron" }) {
  if (name === "library") {
    return (
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        <rect x="2" y="2" width="5" height="5" rx="1" fill="currentColor" />
        <rect x="9" y="2" width="5" height="5" rx="1" fill="currentColor" />
        <rect x="2" y="9" width="5" height="5" rx="1" fill="currentColor" />
        <rect x="9" y="9" width="5" height="5" rx="1" fill="currentColor" />
      </svg>
    );
  }
  if (name === "fold") {
    return (
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        <rect x="2" y="2" width="5" height="5" rx="1" fill="currentColor" />
        <rect x="9" y="2" width="5" height="5" rx="1" fill="currentColor" />
        <rect x="2" y="9" width="5" height="5" rx="1" fill="currentColor" />
        <rect x="9" y="9" width="5" height="5" rx="1" fill="currentColor" />
      </svg>
    );
  }
  if (name === "prompts") {
    return (
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        <rect x="2" y="4" width="12" height="2" rx="1" fill="currentColor" />
        <rect x="2" y="8" width="9" height="2" rx="1" fill="currentColor" />
        <rect x="2" y="12" width="6" height="2" rx="1" fill="currentColor" />
      </svg>
    );
  }
  if (name === "review") {
    return (
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.5" />
        <path d="M5 8.2l2 2 3.8-4.2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (name === "refresh") {
    return (
      <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
        <path d="M13 8a5 5 0 1 1-1.5-3.6M13 2.5V5h-2.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (name === "close") {
    return (
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        <path d="M3.5 3.5l9 9m0-9l-9 9" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
      <path d="M6 3.5l4.5 4.5L6 12.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export default function App() {
  const [view, setView] = useState<View>("fold");
  const [fold, setFold] = useState<FoldResponse | null>(null);
  const [catalog, setCatalog] = useState<CatalogResponse | null>(null);
  const [plan, setPlan] = useState<PlanResponse | null>(null);
  const [prompts, setPrompts] = useState<PromptsResponse | null>(null);
  const [watch, setWatch] = useState<WatchResponse | null>(null);
  const [secrets, setSecrets] = useState<SecretsResponse | null>(null);
  const [templates, setTemplates] = useState<WorkloadTemplateView[]>([]);
  const [capabilities, setCapabilities] = useState<CapabilityRow[]>([]);
  const [mcpPresets, setMcpPresets] = useState<McpPresetRow[]>([]);
  const [skills, setSkills] = useState<SkillRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [applying, setApplying] = useState(false);
  const [applyResult, setApplyResult] = useState<ApplyResponse | null>(null);
  const [modelInput, setModelInput] = useState("");
  const [effortInput, setEffortInput] = useState("");
  const [modelConfirming, setModelConfirming] = useState(false);
  const [modelSaving, setModelSaving] = useState(false);
  const [modelMessage, setModelMessage] = useState<string | null>(null);
  const [selectedBot, setSelectedBot] = useState("");
  const [detailOpen, setDetailOpen] = useState(false);
  const [detailTab, setDetailTab] = useState<"summary" | "config" | "library">("summary");
  const [treeFilter, setTreeFilter] = useState("");
  const [expandedBot, setExpandedBot] = useState("");
  const [treeMobileOpen, setTreeMobileOpen] = useState(false);
  const [editorMode, setEditorMode] = useState<EditorMode>("edit");
  const [editBot, setEditBot] = useState("");
  const [editTarget, setEditTarget] = useState<"charter" | "job">("charter");
  const [editJob, setEditJob] = useState("");
  const [editContent, setEditContent] = useState("");
  const [editOriginal, setEditOriginal] = useState("");
  const [editPatch, setEditPatch] = useState<string | null>(null);
  const [editConfirming, setEditConfirming] = useState(false);
  const [editSaving, setEditSaving] = useState(false);
  const [editMessage, setEditMessage] = useState<string | null>(null);
  const [rewriteOpen, setRewriteOpen] = useState(false);
  const [newAutomationOpen, setNewAutomationOpen] = useState(false);
  const [newBotOpen, setNewBotOpen] = useState(false);
  const [configBotName, setConfigBotName] = useState<string | null>(null);
  const [newBotMessage, setNewBotMessage] = useState<string | null>(null);
  const [automationMessage, setAutomationMessage] = useState<string | null>(null);
  const [restartInfo, setRestartInfo] = useState<RestartInfoResponse | null>(null);
  const [restartInfoLoading, setRestartInfoLoading] = useState(false);
  const [restartConfirmOpen, setRestartConfirmOpen] = useState(false);
  const [restartingBot, setRestartingBot] = useState<string | null>(null);
  const [restartResult, setRestartResult] = useState<RestartResponse | null>(null);
  const [restartError, setRestartError] = useState<string | null>(null);
  const [removeBotName, setRemoveBotName] = useState<string | null>(null);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [removePreview, setRemovePreview] = useState<RemoveBotPreviewResponse | null>(null);
  const [removePreviewLoading, setRemovePreviewLoading] = useState(false);
  const [removePreviewError, setRemovePreviewError] = useState<string | null>(null);
  const [removeRuntime, setRemoveRuntime] = useState(true);
  const [removeSecrets, setRemoveSecrets] = useState(true);
  const [removeSubmitting, setRemoveSubmitting] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [removeSuccess, setRemoveSuccess] = useState<string | null>(null);
  const removePreviewSeq = useRef(0);
  const [runtimeStatus, setRuntimeStatus] = useState<OrcaRuntimeStatusView | null>(null);
  const [runtimeLoading, setRuntimeLoading] = useState(false);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [runtimeUpdateOpen, setRuntimeUpdateOpen] = useState(false);
  const [reviewTab, setReviewTab] = useState<"plan" | "watch">("plan");
  const [activeAdapter, setActiveAdapter] = useState("local");
  const [token, setToken] = useState(getApiToken());
  const [rememberToken, setRememberToken] = useState(tokenIsRememberedOnDevice());
  const [tokenInput, setTokenInput] = useState("");
  const [authRequired, setAuthRequired] = useState(false);

  useEffect(() => {
    const onUnauthorized = () => setAuthRequired(true);
    window.addEventListener("charterfold-unauthorized", onUnauthorized);
    return () => window.removeEventListener("charterfold-unauthorized", onUnauthorized);
  }, []);

  const refreshLibrary = useCallback(async () => {
    try {
      const [capabilitiesData, presetsData, skillsData] = await Promise.all([
        getJson<{ ok: boolean; capabilities: CapabilityRow[] }>("/api/capabilities").catch(
          () => null,
        ),
        getJson<{ ok: boolean; presets: McpPresetRow[] }>("/api/mcp-presets").catch(() => null),
        getJson<{ ok: boolean; skills: SkillRow[] }>("/api/skills").catch(() => null),
      ]);
      if (capabilitiesData?.ok) setCapabilities(capabilitiesData.capabilities);
      if (presetsData?.ok) setMcpPresets(presetsData.presets);
      if (skillsData?.ok) setSkills(skillsData.skills);
    } catch {
      // Library metadata is independent; a failed refresh leaves the last known list.
    }
  }, []);

  const refreshRuntimeStatus = useCallback(async () => {
    setRuntimeLoading(true);
    setRuntimeError(null);
    try {
      const data = await getJson<OrcaRuntimeStatusView>("/api/orca-runtime");
      setRuntimeStatus(data);
    } catch (caught) {
      if (!(caught instanceof Error && caught.message === "Authentication required")) {
        setRuntimeError(caught instanceof Error ? caught.message : String(caught));
      }
    } finally {
      setRuntimeLoading(false);
    }
  }, []);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    void refreshLibrary();
    try {
      const [healthData, foldData] = await Promise.all([
        getJson<HealthResponse>("/api/health").catch(() => null),
        getJson<FoldResponse>("/api/fold"),
      ]);
      if (healthData !== null) {
        setActiveAdapter(healthData.adapter);
        if (healthData.adapter === "orca") {
          void refreshRuntimeStatus();
        } else {
          setRuntimeStatus(null);
          setRuntimeError(null);
          setRuntimeLoading(false);
        }
      } else {
        setRuntimeLoading(false);
      }
      setFold(foldData);
      setModelInput(foldData.sharedModel ?? "");
      setEffortInput(foldData.sharedEffort ?? "");
      if (foldData.bots.length > 0) {
        setSelectedBot((current) =>
          foldData.bots.some((bot) => bot.name === current) ? current : foldData.bots[0].name,
        );
        setExpandedBot((current) =>
          foldData.bots.some((bot) => bot.name === current) ? current : foldData.bots[0].name,
        );
        setEditBot((current) =>
          foldData.bots.some((bot) => bot.name === current) ? current : foldData.bots[0].name,
        );
      }
      if (foldData.ok) {
        const [
          planData,
          promptData,
          watchData,
          secretData,
          catalogData,
          templatesData,
        ] = await Promise.all([
          getJson<PlanResponse>("/api/plan"),
          getJson<PromptsResponse>("/api/prompts"),
          getJson<WatchResponse>("/api/watch"),
          getJson<SecretsResponse>("/api/secrets"),
          getJson<CatalogResponse>("/api/models").catch(() => null),
          getJson<{ ok: boolean; templates: WorkloadTemplateView[] }>("/api/templates").catch(
            () => null,
          ),
        ]);
        setPlan(planData);
        setPrompts(promptData);
        setWatch(watchData);
        setSecrets(secretData);
        setCatalog(catalogData);
        setTemplates(templatesData?.templates ?? []);
      } else {
        setPlan(null);
        setPrompts(null);
        setWatch(null);
        setSecrets(null);
        setCatalog(null);
      }
    } catch (caught) {
      if (!(caught instanceof Error && caught.message === "Authentication required")) {
        setError(caught instanceof Error ? caught.message : String(caught));
      }
    } finally {
      setLoading(false);
    }
  }, [refreshLibrary, refreshRuntimeStatus]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (fold === null) return;
    const bot = fold.bots.find((candidate) => candidate.name === editBot);
    if (bot === undefined) return;
    if (editTarget === "job" && !bot.jobs.some((job) => job.name === editJob)) {
      setEditJob(bot.jobs[0]?.name ?? "");
    }
  }, [fold, editBot, editTarget, editJob]);

  useEffect(() => {
    if (fold === null || !fold.ok || editBot === "") {
      setEditContent("");
      setEditOriginal("");
      setEditPatch(null);
      return;
    }
    if (editTarget === "job" && editJob === "") {
      setEditContent("");
      setEditOriginal("");
      setEditPatch(null);
      return;
    }
    const params = new URLSearchParams({ bot: editBot, target: editTarget });
    if (editTarget === "job") params.set("job", editJob);
    let cancelled = false;
    getJson<PromptFileResponse>(`/api/prompt?${params.toString()}`)
      .then((data) => {
        if (cancelled) return;
        setEditContent(data.content);
        setEditOriginal(data.content);
        setEditPatch(null);
        setEditConfirming(false);
        setEditMessage(null);
      })
      .catch(() => {
        if (!cancelled) {
          setEditContent("");
          setEditOriginal("");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [fold, editBot, editTarget, editJob]);

  const foldLoaded = fold !== null;
  useEffect(() => {
    let cancelled = false;
    setRestartInfo(null);
    setRestartInfoLoading(false);
    setRestartConfirmOpen(false);
    setRestartResult(null);
    setRestartError(null);
    removePreviewSeq.current++;
    setRemoveOpen(false);
    setRemoveBotName(null);
    setRemovePreview(null);
    setRemovePreviewError(null);
    setRemoveError(null);
    setRemoveSubmitting(false);
    if (selectedBot === "" || !foldLoaded) return;
    setRestartInfoLoading(true);
    getJson<RestartInfoResponse>(`/api/bot/restart?bot=${encodeURIComponent(selectedBot)}`)
      .then((data) => {
        if (!cancelled) setRestartInfo(data);
      })
      .catch((caught) => {
        if (!cancelled) {
          setRestartInfo({
            ok: false,
            bot: selectedBot,
            adapter: activeAdapter,
            supported: false,
            reason: caught instanceof Error ? caught.message : String(caught),
          });
        }
      })
      .finally(() => {
        if (!cancelled) setRestartInfoLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedBot, foldLoaded, activeAdapter]);

  async function performRestart(botName: string) {
    setRestartingBot(botName);
    setRestartError(null);
    setRestartResult(null);
    try {
      const data = await getJson<RestartResponse>("/api/bot/restart", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirm: true, bot: botName }),
      });
      setRestartResult(data);
      setRestartInfo({
        ok: true,
        bot: data.bot,
        adapter: data.adapter,
        supported: true,
        container: data.container,
        running: true,
      });
      await loadAll();
    } catch (caught) {
      setRestartError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setRestartingBot(null);
    }
  }

  const loadRemovePreview = useCallback(
    async (botName: string, runtimeFlag: boolean, secretsFlag: boolean) => {
      const seq = ++removePreviewSeq.current;
      setRemovePreviewLoading(true);
      setRemovePreviewError(null);
      setRemoveError(null);
      try {
        const data = await getJson<RemoveBotPreviewResponse>("/api/bot/remove/preview", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            bot: botName,
            removeRuntime: runtimeFlag,
            removeSecrets: secretsFlag,
          }),
        });
        if (seq !== removePreviewSeq.current) return;
        setRemovePreview(data);
      } catch (caught) {
        if (seq !== removePreviewSeq.current) return;
        setRemovePreview(null);
        setRemovePreviewError(caught instanceof Error ? caught.message : String(caught));
      } finally {
        if (seq === removePreviewSeq.current) setRemovePreviewLoading(false);
      }
    },
    [],
  );

  function openRemoveDialog(botName: string) {
    removePreviewSeq.current++;
    setRemoveBotName(botName);
    setRemoveOpen(true);
    setRemoveRuntime(true);
    setRemoveSecrets(true);
    setRemovePreview(null);
    setRemovePreviewError(null);
    setRemoveError(null);
    setRemoveSubmitting(false);
    void loadRemovePreview(botName, true, true);
  }

  function cancelRemoveDialog() {
    if (removeSubmitting) return;
    removePreviewSeq.current++;
    setRemoveOpen(false);
    setRemoveBotName(null);
    setRemovePreview(null);
    setRemovePreviewError(null);
    setRemoveError(null);
    setRemovePreviewLoading(false);
  }

  async function confirmRemove() {
    const botName = removeBotName;
    if (botName === null) return;
    setRemoveSubmitting(true);
    setRemoveError(null);
    try {
      const data = await getJson<RemoveBotResultResponse>("/api/bot/remove", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          confirm: true,
          bot: botName,
          removeRuntime,
          removeSecrets,
        }),
      });
      setRemoveSuccess(summarizeRemoval(data));
      removePreviewSeq.current++;
      setRemoveOpen(false);
      setRemoveBotName(null);
      setRemovePreview(null);
      setRemovePreviewError(null);
      setRemoveError(null);
      setDetailOpen(false);
      await loadAll();
    } catch (caught) {
      setRemoveError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setRemoveSubmitting(false);
    }
  }

  async function saveModel() {
    setModelSaving(true);
    setError(null);
    setModelMessage(null);
    try {
      const effortValue = effortInput.trim() === "" ? null : effortInput.trim();
      const response = await apiFetch("/api/policy", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirm: true, model: modelInput, effort: effortValue }),
      });
      const data = (await response.json().catch(() => null)) as
        | (PolicyEditResponse & { error?: string })
        | null;
      if (!response.ok || data === null) {
        throw new Error(data?.error ?? `Save failed (${response.status})`);
      }
      setModelConfirming(false);
      setModelMessage(
        data.changed
          ? `Saved shared model (${data.model}${data.effort ? ` · effort ${data.effort}` : ""})${data.backup ? ` · backup ${data.backup}` : ""}`
          : "No model or effort change.",
      );
      await loadAll();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setModelSaving(false);
    }
  }

  async function previewPromptEdit() {
    setError(null);
    setEditMessage(null);
    try {
      const response = await apiFetch("/api/prompt/preview", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          bot: editBot,
          target: editTarget,
          ...(editTarget === "job" ? { job: editJob } : {}),
          content: editContent,
        }),
      });
      const data = (await response.json().catch(() => null)) as
        | (PromptEditResponse & { error?: string })
        | null;
      if (!response.ok || data === null) {
        throw new Error(data?.error ?? `Preview failed (${response.status})`);
      }
      setEditPatch(data.patch);
      setEditConfirming(data.changed);
      if (!data.changed) setEditMessage("No changes to save.");
      else setEditorMode("diff");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }

  async function savePromptEdit() {
    setEditSaving(true);
    setError(null);
    try {
      const response = await apiFetch("/api/prompt/edit", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          confirm: true,
          bot: editBot,
          target: editTarget,
          ...(editTarget === "job" ? { job: editJob } : {}),
          content: editContent,
        }),
      });
      const data = (await response.json().catch(() => null)) as
        | (PromptEditResponse & { error?: string })
        | null;
      if (!response.ok || data === null) {
        throw new Error(data?.error ?? `Save failed (${response.status})`);
      }
      setEditConfirming(false);
      setEditMessage(
        data.changed
          ? `Saved prompt${data.backup ? ` · backup ${data.backup}` : ""}`
          : "No prompt change.",
      );
      await loadAll();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setEditSaving(false);
    }
  }

  async function applyPlan() {
    setApplying(true);
    setError(null);
    try {
      const response = await apiFetch("/api/apply", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirm: true }),
      });
      const data = (await response.json().catch(() => null)) as
        | (ApplyResponse & { error?: string })
        | null;
      if (!response.ok || data === null) {
        throw new Error(data?.error ?? `Apply failed (${response.status})`);
      }
      setApplyResult(data);
      setConfirming(false);
      await loadAll();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setApplying(false);
    }
  }

  async function botProvisioned(
    botName: string,
    result: { files: string[]; summary: { secretsWritten: number } },
  ) {
    setNewBotOpen(false);
    setSelectedBot(botName);
    setExpandedBot(botName);
    setEditBot(botName);
    setNewBotMessage(
      `Provisioned ${botName} · ${result.files.length} files · ${result.summary.secretsWritten} key file${result.summary.secretsWritten === 1 ? "" : "s"} staged · review the plan and apply to launch its container`,
    );
    await loadAll();
  }

  async function automationCreated(jobName: string, backup: string | null) {
    setNewAutomationOpen(false);
    setAutomationMessage(
      `Created automation ${jobName}${backup ? ` · backup ${backup}` : ""}`,
    );
    await loadAll();
  }

  function openPrompt(botName: string, target: "charter" | "job", jobName?: string) {
    setEditBot(botName);
    setEditTarget(target);
    if (target === "job" && jobName !== undefined) setEditJob(jobName);
    setExpandedBot(botName);
    setTreeMobileOpen(false);
    setEditorMode("edit");
    setAutomationMessage(null);
    setView("prompts");
  }

  const catalogModels = catalog?.models ?? [];
  const automationModelIds = catalogModels.map((entry) => entry.id);
  const automationEffortIds = [
    ...new Set(catalogModels.flatMap((entry) => entry.efforts.map((effort) => effort.value))),
  ];
  const selectedCatalogModel = catalogModels.find((entry) => entry.id === modelInput);
  const modelInCatalog = selectedCatalogModel !== undefined;
  const catalogEfforts = selectedCatalogModel?.efforts ?? [];
  const effortInCatalog = catalogEfforts.some((entry) => entry.value === effortInput);
  const modelChanged = modelInput !== (fold?.sharedModel ?? "");
  const effortChanged = effortInput.trim() !== (fold?.sharedEffort ?? "");
  const canReviewModel = modelInput.trim() !== "" && (modelChanged || effortChanged);

  function chooseModel(next: string) {
    setModelInput(next);
    setModelConfirming(false);
    setModelMessage(null);
    const entry = catalogModels.find((candidate) => candidate.id === next);
    if (entry === undefined) return;
    if (entry.efforts.length === 0) {
      setEffortInput("");
    } else if (
      effortInput !== "" &&
      !entry.efforts.some((candidate) => candidate.value === effortInput)
    ) {
      setEffortInput(entry.defaultEffort ?? "");
    }
  }

  const bots = fold?.bots ?? [];
  const selectedBotObj = bots.find((bot) => bot.name === selectedBot) ?? bots[0];
  const restartBusy = selectedBotObj !== undefined && restartingBot === selectedBotObj.name;
  const selectedContainerName = selectedBotObj?.runtime?.container?.name;
  const restartContainerLabel =
    restartInfo?.container ??
    (typeof selectedContainerName === "string" ? selectedContainerName : undefined) ??
    selectedBotObj?.name ??
    "";
  const restartUnavailableReason =
    restartInfo !== null && !restartInfo.supported
      ? restartInfo.reason ?? `Restart is unavailable for the ${selectedBotObj?.adapter ?? activeAdapter} adapter.`
      : null;
  const restartUnavailableId =
    selectedBotObj !== undefined ? `restart-unavailable-${selectedBotObj.name}` : undefined;
  const planChanges = plan?.summary.changes ?? 0;
  const promptChanged = prompts?.summary.changed ?? 0;
  const watchErrors = watch?.summary.errors ?? 0;
  const changedBots = new Set(
    (plan?.actions ?? []).filter((action) => action.kind !== "no-op").map((action) => action.bot),
  );
  const errorBots = new Set(
    (watch?.findings ?? []).filter((finding) => finding.severity === "error").map((finding) => finding.bot),
  );
  const promptCount = bots.reduce((count, bot) => count + 1 + bot.jobs.length, 0);

  function botStatus(bot: BotRow): { label: string; tone: "ok" | "warn" | "bad" } {
    if (errorBots.has(bot.name)) return { label: "Attention", tone: "bad" };
    if (changedBots.has(bot.name)) return { label: "Drift", tone: "warn" };
    return { label: "Live", tone: "ok" };
  }

  function promptStatus(botName: string, target: "charter" | "job", jobName?: string): PromptDiff | undefined {
    return prompts?.diffs.find(
      (diff) =>
        diff.bot === botName &&
        diff.target === target &&
        (target === "charter" ? true : diff.job === jobName),
    );
  }

  const selectedDiff = promptStatus(editBot, editTarget, editJob);
  const activePatch =
    editConfirming && editPatch !== null ? editPatch : (selectedDiff?.patch ?? null);
  const editorPatchEmptyMessage =
    editConfirming && editPatch !== null
      ? "No draft diff."
      : selectedDiff?.status === "same"
        ? "No drift — desired prompt matches live."
        : selectedDiff === undefined
          ? "No diff is available for this prompt."
          : "No line-level diff is available for this status.";
  const filteredBots = bots
    .map((bot) => {
      const query = treeFilter.trim().toLowerCase();
      const items: Array<{ key: string; target: "charter" | "job"; job?: string; label: string; meta: string }> = [];
      const charterMatches =
        query === "" || bot.name.toLowerCase().includes(query) || "soul.md charter".includes(query);
      if (charterMatches) {
        items.push({ key: "charter", target: "charter", label: "SOUL.md", meta: "charter" });
      }
      for (const job of bot.jobs) {
        const jobMatches =
          query === "" ||
          bot.name.toLowerCase().includes(query) ||
          job.name.toLowerCase().includes(query) ||
          (job.prompt ?? "").toLowerCase().includes(query);
        if (jobMatches) {
          items.push({
            key: `job:${job.name}`,
            target: "job",
            job: job.name,
            label: job.name,
            meta: "automation",
          });
        }
      }
      return { bot, items };
    })
    .filter((entry) => entry.items.length > 0);

  const viewMeta: Record<View, { title: string; subtitle: string }> = {
    fold: {
      title: "Fold",
      subtitle: `${fold?.summary.bots ?? 0} bots · ${planChanges + promptChanged} drift`,
    },
    prompts: {
      title: "Prompts",
      subtitle: `${promptCount} prompts · ${promptChanged} changed`,
    },
    review: {
      title: "Review",
      subtitle: `${planChanges} change${planChanges === 1 ? "" : "s"} ready · ${watchErrors} watch error${watchErrors === 1 ? "" : "s"}`,
    },
    library: {
      title: "Library",
      subtitle: "Shared CLI tools and MCP presets · bots inherit or override",
    },
  };

  const changedActions = (plan?.actions ?? []).filter((action) => action.kind !== "no-op");
  const noOpBots = (plan?.actions ?? [])
    .filter((action) => action.kind === "no-op")
    .map((action) => action.bot);
  const hasUnsavedPrompt = editContent !== editOriginal;
  const secretsSupported = secrets?.supported !== false;

  return (
    <div className="console">
      <aside className="sidebar">
        <div className="brand">
          <BrandMark />
          <div>
            <div className="wordmark">charterfold</div>
            <div className="brand-sub">console</div>
          </div>
        </div>
        <div className="nav-label">Workspace</div>
        <nav className="side-nav" aria-label="Primary">
          <button
            type="button"
            className={`nav-item${view === "fold" ? " active" : ""}`}
            aria-current={view === "fold" ? "page" : undefined}
            onClick={() => setView("fold")}
          >
            <span className="nav-icon"><Icon name="fold" /></span>
            <span>Fold</span>
            <span className="nav-count">{bots.length}</span>
          </button>
          <button
            type="button"
            className={`nav-item${view === "prompts" ? " active" : ""}`}
            aria-current={view === "prompts" ? "page" : undefined}
            onClick={() => setView("prompts")}
          >
            <span className="nav-icon"><Icon name="prompts" /></span>
            <span>Prompts</span>
            <span className="nav-count">{promptCount}</span>
          </button>
          <button
            type="button"
            className={`nav-item${view === "review" ? " active" : ""}`}
            aria-current={view === "review" ? "page" : undefined}
            onClick={() => setView("review")}
          >
            <span className="nav-icon"><Icon name="review" /></span>
            <span>Review</span>
            {(planChanges > 0 || watchErrors > 0) && (
              <span className="nav-badge">{planChanges > 0 ? planChanges : watchErrors}</span>
            )}
          </button>
          <button
            type="button"
            className={`nav-item${view === "library" ? " active" : ""}`}
            aria-current={view === "library" ? "page" : undefined}
            onClick={() => setView("library")}
          >
            <span className="nav-icon"><Icon name="library" /></span>
            <span>Library</span>
            <span className="nav-count">{capabilities.length + mcpPresets.length + skills.length}</span>
          </button>
        </nav>
        <div className="connection-card">
          <span className={`status-dot ${loading ? "pending" : "ok"}`} />
          <div>
            <strong>{activeAdapter} adapter</strong>
            <span>{loading ? "checking connection…" : "LAN · read-only ready"}</span>
          </div>
        </div>
        <div className="sidebar-footer">charterfold.dev</div>
      </aside>

      <div className="shell-main">
        <header className="mobile-bar">
          <div className="brand">
            <BrandMark compact />
            <div className="wordmark">charterfold</div>
          </div>
          <span className="pill adapter-pill">{activeAdapter} · {planChanges + promptChanged === 0 ? "synced" : "drift"}</span>
        </header>
        <header className="page-topbar">
          <div className="page-heading">
            <h1>{viewMeta[view].title}</h1>
            <span className="page-subtitle">{viewMeta[view].subtitle}</span>
          </div>
          <div className="top-actions">
            <button type="button" className="stat-pill" onClick={() => setView("review")}>
              {planChanges} plan change{planChanges === 1 ? "" : "s"}
            </button>
            <button type="button" className="stat-pill" onClick={() => setView("prompts")}>
              {promptChanged} prompt drift
            </button>
            <button type="button" className="stat-pill" onClick={() => setView("review")}>
              {watchErrors} watch error{watchErrors === 1 ? "" : "s"}
            </button>
            <button
              className="btn primary small"
              type="button"
              onClick={() => {
                setNewBotMessage(null);
                setNewBotOpen(true);
              }}
              disabled={fold === null || !fold.ok}
            >
              New bot
            </button>
            {token !== "" && <span className="pill">token set</span>}
            {token !== "" && (
              <button
                className="btn ghost small"
                type="button"
                onClick={() => {
                  forgetApiToken();
                  setToken("");
                  setRememberToken(false);
                  setAuthRequired(false);
                  void loadAll();
                }}
              >
                Forget token
              </button>
            )}
            <button className="btn ghost solid small" type="button" onClick={() => void loadAll()} disabled={loading}>
              <Icon name="refresh" />
              {loading ? "Refreshing…" : "Refresh"}
            </button>
          </div>
        </header>

        <main className="content">
          {authRequired && (
            <section className="panel auth-panel">
              <div className="panel-head">
                <h2>API token required</h2>
                <span className="badge bad">401</span>
              </div>
              <div className="editor-row">
                <input
                  type="password"
                  aria-label="API token"
                  placeholder="Bearer token"
                  value={tokenInput}
                  onChange={(event) => setTokenInput(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter") return;
                    setApiToken(tokenInput.trim(), rememberToken);
                    setToken(tokenInput.trim());
                    setTokenInput("");
                    setAuthRequired(false);
                    void loadAll();
                  }}
                />
                <label className="remember-token">
                  <input
                    type="checkbox"
                    checked={rememberToken}
                    onChange={(event) => setRememberToken(event.target.checked)}
                  />
                  <span>Remember on this device</span>
                </label>
                <button
                  className="btn primary"
                  type="button"
                  onClick={() => {
                    setApiToken(tokenInput.trim(), rememberToken);
                    setToken(tokenInput.trim());
                    setTokenInput("");
                    setAuthRequired(false);
                    void loadAll();
                  }}
                  disabled={tokenInput.trim() === ""}
                >
                  Use token
                </button>
              </div>
              <p className="muted small">
                Remembered per browser profile (localStorage) when checked; otherwise this tab only
                (sessionStorage). Sent as <code>Authorization: Bearer</code>; Forget token clears both.
              </p>
            </section>
          )}
          {error !== null && (
            <div className="alert error" role="alert">
              {error}
            </div>
          )}
          {newBotMessage !== null && (
            <div className="alert success" role="status">
              {newBotMessage}
            </div>
          )}
          {loading && fold === null && <p className="muted">Loading fold…</p>}

          {fold !== null && !fold.ok && (
            <section className="panel">
              <div className="panel-head">
                <h2>Validation findings</h2>
                <span className="badge bad">{fold.summary.errors} errors</span>
              </div>
              <ul className="finding-list">
                {fold.findings.map((finding, index) => (
                  <li key={index} className={`severity-${finding.severity}`}>
                    <span className="sev">{finding.severity}</span>
                    <div>
                      <strong>
                        {finding.bot ?? "fold"} · {finding.code}
                      </strong>
                      <p>{finding.message}</p>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {fold !== null && fold.ok && view === "library" && (
            <LibraryPage
              capabilities={capabilities}
              presets={mcpPresets}
              skills={skills}
              bots={bots.map((bot) => bot.name)}
              onReload={async () => {
                await Promise.all([loadAll(), refreshLibrary()]);
              }}
            />
          )}

          {fold !== null && fold.ok && view === "fold" && (
            <div className="view-stack">
              {(activeAdapter === "orca" || runtimeStatus?.supported === true) && (
                <OrcaRuntimeCard
                  status={runtimeStatus}
                  loading={runtimeLoading}
                  error={runtimeError}
                  onCheck={() => void refreshRuntimeStatus()}
                  onReview={() => setRuntimeUpdateOpen(true)}
                />
              )}
              <section className="policy-strip" id="policy" aria-label="Shared model policy">
                <div className="policy-label">
                  <span className="eyebrow">Shared model policy</span>
                  <span className="muted small">Applies to all {bots.length} bots</span>
                </div>
                <div className="policy-controls">
                  {catalogModels.length > 0 ? (
                    <select
                      aria-label="Shared model"
                      className="control-select model-select"
                      value={modelInput}
                      onChange={(event) => chooseModel(event.target.value)}
                    >
                      {modelInput === "" && (
                        <option value="" disabled>
                          Select a model…
                        </option>
                      )}
                      {!modelInCatalog && modelInput !== "" && (
                        <option value={modelInput}>{modelInput} (not in catalog)</option>
                      )}
                      {catalogModels.map((entry) => (
                        <option key={entry.id} value={entry.id}>
                          {entry.label ?? entry.id}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      aria-label="Shared model"
                      className="control-input model-select"
                      value={modelInput}
                      placeholder="provider/model"
                      onChange={(event) => {
                        setModelInput(event.target.value);
                        setModelConfirming(false);
                        setModelMessage(null);
                      }}
                    />
                  )}
                  {catalogModels.length > 0 && selectedCatalogModel !== undefined && catalogEfforts.length === 0 ? (
                    <span className="muted small no-effort">
                      No effort options{effortInput !== "" ? ` (current: ${effortInput})` : ""}.
                    </span>
                  ) : catalogModels.length > 0 ? (
                    <select
                      aria-label="Shared effort"
                      className="control-select effort-select"
                      value={effortInput}
                      onChange={(event) => {
                        setEffortInput(event.target.value);
                        setModelConfirming(false);
                        setModelMessage(null);
                      }}
                    >
                      <option value="">(no shared effort)</option>
                      {catalogEfforts.map((entry) => (
                        <option key={entry.value} value={entry.value}>
                          {entry.label ?? entry.value}
                        </option>
                      ))}
                      {effortInput !== "" && !effortInCatalog && (
                        <option value={effortInput}>{effortInput} (not in catalog)</option>
                      )}
                    </select>
                  ) : (
                    <input
                      aria-label="Shared effort"
                      className="control-input effort-select"
                      value={effortInput}
                      placeholder="effort (optional)"
                      onChange={(event) => {
                        setEffortInput(event.target.value);
                        setModelConfirming(false);
                        setModelMessage(null);
                      }}
                    />
                  )}
                  {!modelConfirming ? (
                    <button
                      className="btn ghost small"
                      type="button"
                      onClick={() => setModelConfirming(true)}
                      disabled={!canReviewModel}
                    >
                      Review change
                    </button>
                  ) : (
                    <>
                      <button
                        className="btn primary small"
                        type="button"
                        onClick={() => void saveModel()}
                        disabled={modelSaving}
                      >
                        {modelSaving ? "Saving…" : "Confirm model save"}
                      </button>
                      <button
                        className="btn ghost small"
                        type="button"
                        onClick={() => setModelConfirming(false)}
                        disabled={modelSaving}
                      >
                        Cancel
                      </button>
                    </>
                  )}
                  <span className="policy-source">
                    {catalog === null
                      ? "catalog loading"
                      : catalog.error !== null && catalog.models.length === 0
                        ? "catalog unavailable"
                        : `live catalog · ${catalog.models.length} models`}
                  </span>
                </div>
                {catalog?.error != null && (
                  <p className="muted small policy-warning">
                    Model catalog unavailable: {catalog.error}
                    {catalogModels.length === 0
                      ? " You can still enter values manually; validation happens on apply."
                      : ""}
                  </p>
                )}
                {modelConfirming && (
                  <p className="policy-confirm muted small">
                    Save shared model <code>{fold.sharedModel ?? "unset"}</code>
                    {fold.sharedEffort ? ` (effort ${fold.sharedEffort})` : ""} →{" "}
                    <code>{modelInput}</code>
                    {effortInput.trim() !== "" ? ` (effort ${effortInput.trim()})` : " (no shared effort)"}?
                    Writes <code>model-policy.yaml</code> after backing up the old file.
                  </p>
                )}
                {modelMessage !== null && (
                  <p className="success small" role="status">
                    {modelMessage}
                  </p>
                )}
              </section>

              {removeSuccess !== null && (
                <div className="alert success remove-success" role="status">
                  <span>✓ {removeSuccess}</span>
                  <button
                    className="link-btn"
                    type="button"
                    onClick={() => setRemoveSuccess(null)}
                  >
                    Dismiss
                  </button>
                </div>
              )}
              <div className="fold-layout">
                <section className="panel fold-card" id="bots" aria-label="Fold">
                  <div className="fold-header-row">
                    <div className="fold-columns" aria-hidden="true">
                      <span>Bot</span>
                      <span>State</span>
                      <span>Model / Effort</span>
                      <span>Jobs</span>
                      <span>MCP</span>
                      <span />
                    </div>
                  </div>
                  {bots.length === 0 ? (
                    <p className="muted empty-state">No bots declared in this fold.</p>
                  ) : (
                    <div className="fold-list">
                      {bots.map((bot) => {
                        const status = botStatus(bot);
                        const mcpNames = bot.mcp?.servers.map((server) => server.name).join(", ") || "—";
                        const isSelected = selectedBotObj?.name === bot.name;
                        return (
                          <button
                            type="button"
                            key={bot.name}
                            className={`fold-row${isSelected ? " selected" : ""}`}
                            onClick={() => {
                              setSelectedBot(bot.name);
                              setDetailTab("summary");
                              setAutomationMessage(null);
                              setNewAutomationOpen(false);
                              if (window.matchMedia("(max-width: 900px)").matches) setDetailOpen(true);
                            }}
                          >
                            <span className={`row-avatar${isSelected ? " selected" : ""}`}>{initials(bot.name)}</span>
                            <span className="row-bot">
                              <strong>{bot.name}</strong>
                              <small className="row-file">{bot.file.replace(/^bots\//, "").replace(/\.ya?ml$/i, "")}</small>
                              <small className="row-mobile-meta">
                                {shortModel(bot.effectiveModel)}
                                {bot.effectiveEffort ? ` · ${bot.effectiveEffort}` : ""}
                              </small>
                            </span>
                            <span className={`row-state status-${status.tone}`}>
                              <span className="status-dot" />
                              {status.label}
                            </span>
                            <span className="row-model">
                              <strong title={bot.effectiveModel ?? undefined}>{shortModel(bot.effectiveModel)}</strong>
                              <small>
                                {bot.policySource}
                                {bot.effectiveEffort ? ` · effort ${bot.effectiveEffort}` : ""}
                              </small>
                            </span>
                            <span className="row-jobs">{bot.jobs.length} job{bot.jobs.length === 1 ? "" : "s"}</span>
                            <span className="row-mcp">{mcpNames}</span>
                            <span className="row-chevron"><Icon name="chevron" /></span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                  <div className="fold-footer">
                    <span>All {bots.length} bots on shared policy</span>
                    <span className="pill ok-pill">{planChanges + promptChanged === 0 ? "0 drift" : `${planChanges + promptChanged} drift`}</span>
                  </div>
                  <p className="muted small fold-hint">Select a bot to inspect details</p>
                </section>

                {selectedBotObj !== undefined && (
                  <>
                    <div
                      className={`fold-scrim${detailOpen ? " open" : ""}`}
                      onClick={() => setDetailOpen(false)}
                      aria-hidden="true"
                    />
                    <aside
                      className={`fold-detail${detailOpen ? " open" : ""}`}
                      aria-label={`${selectedBotObj.name} details`}
                    >
                      <div className="detail-head">
                        <span className="detail-avatar">{initials(selectedBotObj.name)}</span>
                        <div className="detail-title">
                          <h2>{selectedBotObj.name}</h2>
                          <span>
                            {selectedBotObj.adapter} · {botStatus(selectedBotObj).label.toLowerCase()} · {selectedBotObj.jobs.length} automation{selectedBotObj.jobs.length === 1 ? "" : "s"}
                          </span>
                        </div>
                        <button className="icon-btn detail-close" type="button" aria-label="Close details" onClick={() => setDetailOpen(false)}>
                          <Icon name="close" />
                        </button>
                      </div>
                      <div className="detail-actions">
                        <button
                          className="btn primary small"
                          type="button"
                          disabled={restartBusy}
                          onClick={() => openPrompt(selectedBotObj.name, "charter")}
                        >
                          Edit charter
                        </button>
                        <button
                          className="btn ghost small"
                          type="button"
                          disabled={restartBusy}
                          onClick={() => setConfigBotName(selectedBotObj.name)}
                        >
                          Edit config
                        </button>
                        <button
                          className="btn ghost small"
                          type="button"
                          disabled={restartBusy}
                          onClick={() => {
                            const firstJob = selectedBotObj.jobs[0];
                            if (firstJob) openPrompt(selectedBotObj.name, "job", firstJob.name);
                            else openPrompt(selectedBotObj.name, "charter");
                          }}
                        >
                          Automations ({selectedBotObj.jobs.length})
                        </button>
                        <button
                          className="btn ghost small"
                          type="button"
                          disabled={restartBusy}
                          onClick={() => {
                            setAutomationMessage(null);
                            setNewAutomationOpen(true);
                          }}
                        >
                          Add automation
                        </button>
                        <button
                          className="btn ghost small restart-btn"
                          type="button"
                          disabled={restartBusy || restartInfoLoading || !restartInfo?.supported}
                          aria-busy={restartBusy ? "true" : undefined}
                          aria-describedby={
                            restartUnavailableReason !== null ? restartUnavailableId : undefined
                          }
                          title={
                            restartBusy
                              ? "Restarting container…"
                              : restartInfoLoading
                                ? "Checking container availability…"
                                : restartUnavailableReason ??
                                  "Restart the bot container in place"
                          }
                          onClick={() => {
                            setRestartError(null);
                            setRestartConfirmOpen(true);
                          }}
                        >
                          <span aria-hidden="true">↻</span>{" "}
                          {restartBusy ? "◌ Restarting…" : "Restart container"}
                        </button>
                      </div>
                      {restartUnavailableReason !== null && (
                        <p className="muted small detail-status" id={restartUnavailableId}>
                          {restartUnavailableReason}
                        </p>
                      )}
                      {restartResult !== null && restartResult.bot === selectedBotObj.name && (
                        <div className="restart-banner" role="status">
                          <div className="restart-banner-head">
                            <strong>✓ Container restarted</strong>
                            <button
                              className="link-btn"
                              type="button"
                              onClick={() => setRestartResult(null)}
                            >
                              Dismiss
                            </button>
                          </div>
                          <span>
                            {restartResult.container} · {formatRestartTime(restartResult.restartedAt)}
                          </span>
                          <span className="muted small">
                            Env-loaded keys reload from their secret files · automations resume on
                            their schedule.
                          </span>
                        </div>
                      )}
                      {restartError !== null && (
                        <div className="restart-error alert error" role="alert">
                          <strong>Could not restart {restartContainerLabel}</strong>
                          <span>{restartError}</span>
                          <div className="restart-error-actions">
                            <button
                              className="btn ghost small"
                              type="button"
                              disabled={restartBusy}
                              onClick={() => void performRestart(selectedBotObj.name)}
                            >
                              Retry
                            </button>
                            <button
                              className="btn ghost small"
                              type="button"
                              disabled={restartBusy}
                              onClick={() => setRestartError(null)}
                            >
                              Cancel
                            </button>
                          </div>
                          <span className="muted small">
                            Desired state and secret files are untouched.
                          </span>
                        </div>
                      )}
                      {automationMessage !== null && (
                        <p className="success small detail-status" role="status">
                          {automationMessage}
                        </p>
                      )}
                      <div className="detail-tabs" role="tablist" aria-label="Bot detail sections">
                        <button
                          type="button"
                          role="tab"
                          aria-selected={detailTab === "summary"}
                          className={detailTab === "summary" ? "active" : ""}
                          onClick={() => setDetailTab("summary")}
                        >
                          Summary
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={detailTab === "config"}
                          className={detailTab === "config" ? "active" : ""}
                          onClick={() => setDetailTab("config")}
                        >
                          Config
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={detailTab === "library"}
                          className={detailTab === "library" ? "active" : ""}
                          onClick={() => setDetailTab("library")}
                        >
                          Library access
                        </button>
                      </div>
                      {detailTab === "summary" ? (
                        <div className="detail-body">
                          <div className="field-block">
                            <span className="field-label">Effective model</span>
                            <strong>{selectedBotObj.effectiveModel ?? "unresolved"}</strong>
                          </div>
                          <div className="detail-divider" />
                          <div className="field-grid">
                            <div>
                              <span className="field-label">Effort</span>
                              <strong>{selectedBotObj.effectiveEffort ?? "—"}</strong>
                            </div>
                            <div>
                              <span className="field-label">Placement</span>
                              <strong>{selectedBotObj.placement ?? "—"}</strong>
                            </div>
                            <div>
                              <span className="field-label">Secrets</span>
                              <strong>{selectedBotObj.secrets.length > 0 ? selectedBotObj.secrets.join(", ") : "none"}</strong>
                            </div>
                            <div>
                              <span className="field-label">MCP</span>
                              <strong>
                                {selectedBotObj.mcp?.servers.map((server) => server.name).join(", ") || "—"}
                              </strong>
                            </div>
                          </div>
                          <div className="detail-divider" />
                          <div className="section-line">
                            <span className="field-label">Jobs</span>
                            <span className="count">{selectedBotObj.jobs.length}</span>
                          </div>
                          {selectedBotObj.jobs.length === 0 ? (
                            <p className="muted small">
                              No jobs declared.{" "}
                              <button
                                className="link-btn inline-link"
                                type="button"
                                onClick={() => {
                                  setAutomationMessage(null);
                                  setNewAutomationOpen(true);
                                }}
                              >
                                Add an automation
                              </button>
                            </p>
                          ) : (
                            <div className="detail-jobs">
                              {selectedBotObj.jobs.map((job) => (
                                <article className="job-card" key={job.name}>
                                  <strong>{job.name}</strong>
                                  <code>
                                    {job.schedule}
                                    {job.timezone ? ` · ${job.timezone}` : ""}
                                  </code>
                                  <div className="job-meta">
                                    {job.effectiveEffort && <span className="pill moss-pill">effort {job.effectiveEffort}</span>}
                                    <span className="status-dot" />
                                    <span>{job.enabled === false ? "disabled" : `live · ${job.runsIn ?? "new"} session`}</span>
                                  </div>
                                </article>
                              ))}
                            </div>
                          )}
                          {selectedBotObj.agentConfig !== undefined && (
                            <>
                              <div className="field-label agent-label">Agent config</div>
                              <p className="muted small">
                                <code>{selectedBotObj.agentConfig.profile}</code> ·{" "}
                                {selectedBotObj.agentConfig.model ?? "unresolved"} ·{" "}
                                {selectedBotObj.agentConfig.modelSource}
                                {selectedBotObj.agentConfig.sha256 !== null
                                  ? ` · sha256 ${selectedBotObj.agentConfig.sha256.slice(0, 12)}`
                                  : ""}
                              </p>
                            </>
                          )}
                          <div className="detail-divider" />
                          <button
                            className="link-btn"
                            type="button"
                            onClick={() => openPrompt(selectedBotObj.name, "charter")}
                          >
                            Open prompt workspace →
                          </button>
                          <p className="muted small">Details stay on demand — the fold stays scannable.</p>
                          <div className="detail-divider" />
                          <div className="detail-danger">
                            <span className="field-label danger-label">Danger zone</span>
                            <p className="muted small">
                              Remove {selectedBotObj.name} from the fold, delete its live container,
                              and delete its per-bot secret files. Fold files are backed up first.
                            </p>
                            <button
                              className="btn ghost small danger-outline"
                              type="button"
                              onClick={() => openRemoveDialog(selectedBotObj.name)}
                            >
                              Remove bot
                            </button>
                            <p className="muted small">
                              Previews fold files, live runtime, and secret sources before anything
                              is removed.
                            </p>
                          </div>
                        </div>
                      ) : detailTab === "config" ? (
                        <div className="detail-body">
                          {selectedBotObj.agentConfig !== undefined && (
                            <div className="config-section">
                              <div className="field-label">Agent config</div>
                              <p className="config-line">
                                <code>{selectedBotObj.agentConfig.profile}</code> · {selectedBotObj.agentConfig.model ?? "unresolved"}
                              </p>
                              <p className="config-line muted small">
                                source {selectedBotObj.agentConfig.modelSource}
                                {selectedBotObj.agentConfig.sha256 !== null
                                  ? ` · sha256 ${selectedBotObj.agentConfig.sha256.slice(0, 12)}`
                                  : ""}
                              </p>
                              {(selectedBotObj.agentConfig.servers.length > 0 || selectedBotObj.agentConfig.disabled.length > 0) && (
                                <p className="config-line muted small">
                                  servers: {selectedBotObj.agentConfig.servers.join(", ") || "—"}
                                  {selectedBotObj.agentConfig.disabled.length > 0
                                    ? ` · disabled: ${selectedBotObj.agentConfig.disabled.join(", ")}`
                                    : ""}
                                </p>
                              )}
                            </div>
                          )}
                          {selectedBotObj.mcp !== undefined && (
                            <div className="config-section">
                              <div className="field-label">MCP</div>
                              {selectedBotObj.mcp.servers.length === 0 && selectedBotObj.mcp.disabled.length === 0 ? (
                                <p className="muted small">None declared.</p>
                              ) : (
                                <>
                                  {selectedBotObj.mcp.servers.map((server) => (
                                    <div className="config-item" key={server.name}>
                                      <strong>{server.name}</strong> <span className="source">{server.source}</span>
                                      <code>{[server.command, ...server.args].join(" ")}</code>
                                      {server.env.length > 0 && (
                                        <div className="mcp-env">
                                          {server.env.map((entry) => (
                                            <span key={entry.key}>
                                              <code>{entry.key}</code>=
                                              {entry.secret !== undefined ? `secret:${entry.secret}` : entry.value}
                                            </span>
                                          ))}
                                        </div>
                                      )}
                                    </div>
                                  ))}
                                  {selectedBotObj.mcp.disabled.length > 0 && (
                                    <p className="muted small">disabled: {selectedBotObj.mcp.disabled.join(", ")}</p>
                                  )}
                                </>
                              )}
                            </div>
                          )}
                          {selectedBotObj.runtime !== undefined && (
                            <div className="config-section">
                              <div className="field-label">Runtime</div>
                              {selectedBotObj.runtime.image === null &&
                              selectedBotObj.runtime.container === null &&
                              selectedBotObj.runtime.ports.length === 0 &&
                              selectedBotObj.runtime.volumes.length === 0 &&
                              Object.keys(selectedBotObj.runtime.env).length === 0 ? (
                                <p className="muted small">No runtime provisioning fields declared.</p>
                              ) : (
                                <>
                                  {selectedBotObj.runtime.image !== null && (
                                    <p className="config-line">
                                      image <code>{selectedBotObj.runtime.image.recipe}</code>
                                      {selectedBotObj.runtime.image.override?.base !== undefined
                                        ? ` · base ${selectedBotObj.runtime.image.override.base}`
                                        : ""}
                                    </p>
                                  )}
                                  {selectedBotObj.runtime.container !== null && (
                                    <div className="config-line muted small">
                                      {Object.entries(selectedBotObj.runtime.container)
                                        .filter(([, value]) => value !== undefined)
                                        .map(([key, value]) => (
                                          <span key={key}>
                                            <code>{key}</code>={String(value)}{" "}
                                          </span>
                                        ))}
                                    </div>
                                  )}
                                  {selectedBotObj.runtime.ports.length > 0 && (
                                    <div className="config-line muted small">
                                      {selectedBotObj.runtime.ports.map((port, index) => (
                                        <span key={index}>
                                          <code>
                                            {port.bind ? `${port.bind}:` : ""}
                                            {port.publish}:{port.target}/{port.protocol ?? "tcp"}
                                          </code>{" "}
                                        </span>
                                      ))}
                                    </div>
                                  )}
                                  {selectedBotObj.runtime.volumes.length > 0 && (
                                    <div className="config-line muted small">
                                      {selectedBotObj.runtime.volumes.map((volume, index) => (
                                        <span key={index}>
                                          <code>
                                            {volume.source}:{volume.target}
                                            {volume.readOnly ? ":ro" : ""}
                                          </code>{" "}
                                        </span>
                                      ))}
                                    </div>
                                  )}
                                  {Object.keys(selectedBotObj.runtime.env).length > 0 && (
                                    <div className="config-line muted small">
                                      {Object.entries(selectedBotObj.runtime.env).map(([key, value]) => (
                                        <span key={key}>
                                          <code>{key}</code>={value}{" "}
                                        </span>
                                      ))}
                                    </div>
                                  )}
                                </>
                              )}
                            </div>
                          )}
                          {selectedBotObj.secretBindings !== undefined && selectedBotObj.secretBindings.length > 0 && (
                            <div className="config-section">
                              <div className="field-label">Secret bindings</div>
                              {selectedBotObj.secretBindings.map((binding) => (
                                <p className="config-line muted small" key={binding.secret}>
                                  <code>{binding.secret}</code> {secretBindingText(binding)}
                                </p>
                              ))}
                            </div>
                          )}
                        </div>
                      ) : (
                        <div className="detail-body">
                          <BotLibraryAccess
                            botName={selectedBotObj.name}
                            capabilityTools={selectedBotObj.runtime?.image?.override?.tools ?? []}
                            mcpServers={selectedBotObj.mcp?.servers ?? []}
                            secretNames={selectedBotObj.secrets}
                            skills={skills}
                            onSave={async () => {
                              await refreshLibrary();
                            }}
                          />
                        </div>
                      )}
                    </aside>
                  </>
                )}
              </div>
            </div>
          )}

          {fold !== null && fold.ok && view === "prompts" && (
            <div className="prompts-wrap">
              <div className="prompts-toolbar">
                <button
                  type="button"
                  className="btn ghost small"
                  aria-expanded={rewriteOpen}
                  onClick={() => setRewriteOpen((open) => !open)}
                >
                  {rewriteOpen ? "Hide bulk rewrite" : "Bulk rewrite…"}
                </button>
                <span className="muted small">Review-gated model rewrite across charters and jobs.</span>
              </div>
              {rewriteOpen && (
                <BulkRewritePanel
                  bots={bots}
                  sharedModel={fold.sharedModel}
                  sharedEffort={fold.sharedEffort}
                  catalog={catalog}
                  apiFetch={apiFetch}
                  onApplied={loadAll}
                  onClose={() => setRewriteOpen(false)}
                />
              )}
              <div className="prompts-layout">
              <button
                type="button"
                className="prompt-picker-mobile"
                onClick={() => setTreeMobileOpen((open) => !open)}
              >
                <span>
                  <small>PROMPT</small>
                  <strong>
                    {editBot || "Select a prompt"} · {editTarget === "charter" ? "SOUL.md" : editJob || "job"}
                  </strong>
                </span>
                <span>{treeMobileOpen ? "Hide list ▴" : "Change ▾"}</span>
              </button>
              <aside className={`panel prompt-tree${treeMobileOpen ? " open" : ""}`} aria-label="Prompt tree">
                <div className="tree-head">
                  <span className="field-label">Prompt tree</span>
                  <span className="count">{promptCount}</span>
                </div>
                <input
                  className="tree-search"
                  aria-label="Filter prompts"
                  placeholder="Filter bots or prompts"
                  value={treeFilter}
                  onChange={(event) => setTreeFilter(event.target.value)}
                />
                <div className="tree-list">
                  {filteredBots.map(({ bot, items }) => {
                    const expanded = expandedBot === bot.name || treeFilter.trim() !== "";
                    return (
                      <div className="tree-group" key={bot.name}>
                        <button
                          type="button"
                          className="tree-bot"
                          aria-expanded={expanded}
                          onClick={() => setExpandedBot(expanded && treeFilter.trim() === "" ? "" : bot.name)}
                        >
                          <span className="caret">{expanded ? "▾" : "›"}</span>
                          <span>{bot.name}</span>
                          <span className="count">{items.length}</span>
                        </button>
                        {expanded && (
                          <div className="tree-items">
                            {items.map((item) => {
                              const diff = promptStatus(bot.name, item.target, item.job);
                              const selected = editBot === bot.name && editTarget === item.target && (item.target === "charter" || editJob === item.job);
                              return (
                                <button
                                  type="button"
                                  key={item.key}
                                  className={`tree-item${selected ? " selected" : ""}`}
                                  onClick={() => {
                                    setEditBot(bot.name);
                                    setEditTarget(item.target);
                                    if (item.target === "job" && item.job !== undefined) setEditJob(item.job);
                                    setTreeMobileOpen(false);
                                    setEditorMode("edit");
                                  }}
                                >
                                  <span className={`tree-item-dot${diff?.status === "changed" ? " changed" : ""}`} />
                                  <span className="tree-item-text">
                                    <strong>{item.label}</strong>
                                    <small>{item.meta}</small>
                                  </span>
                                  {diff !== undefined && (
                                    <span className={`status-badge status-${diff.status}`}>{statusLabel(diff.status)}</span>
                                  )}
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                  {filteredBots.length === 0 && <p className="muted small">No prompts match this filter.</p>}
                </div>
                <div className="tree-footer">
                  <span>{promptCount} prompts · {promptChanged} changed</span>
                  <span className="muted small">One bot expanded at a time keeps the list short.</span>
                </div>
              </aside>

              <section className="panel editor-panel" aria-label="Prompt editor">
                <div className="editor-head">
                  <div>
                    <div className="breadcrumb">
                      {editBot || "Select a prompt"} / {editTarget === "charter" ? "charter" : "automations"} /
                    </div>
                    <h2>{editTarget === "charter" ? "SOUL.md" : editJob || "Select a job"}</h2>
                    <span className="muted small">
                      {editTarget === "charter" ? "charter prompt" : "inline automation prompt"}
                      {selectedDiff?.status ? ` · ${statusLabel(selectedDiff.status)}` : ""}
                    </span>
                  </div>
                  <div className="segment" role="tablist" aria-label="Editor mode">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={editorMode === "edit"}
                      className={editorMode === "edit" ? "active" : ""}
                      onClick={() => setEditorMode("edit")}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={editorMode === "diff"}
                      className={editorMode === "diff" ? "active" : ""}
                      onClick={() => setEditorMode("diff")}
                    >
                      Diff
                    </button>
                  </div>
                </div>
                <div className="editor-divider" />
                {editorMode === "edit" ? (
                  <div className="editor-edit">
                    <textarea
                      className="prompt-editor"
                      aria-label="Prompt content"
                      rows={18}
                      value={editContent}
                      onChange={(event) => {
                        setEditContent(event.target.value);
                        setEditPatch(null);
                        setEditConfirming(false);
                        setEditMessage(null);
                      }}
                    />
                    {editConfirming && editPatch !== null && (
                      <div className="draft-preview">
                        <div className="draft-preview-head">
                          <span>Draft preview</span>
                          <button className="link-btn" type="button" onClick={() => setEditorMode("diff")}>
                            Open diff →
                          </button>
                        </div>
                        <DiffView patch={editPatch} emptyMessage="No draft diff." />
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="editor-diff">
                    {editConfirming && editPatch !== null && (
                      <p className="draft-banner">Draft preview — review before saving.</p>
                    )}
                    <DiffView patch={activePatch} emptyMessage={editorPatchEmptyMessage} />
                  </div>
                )}
                <div className="editor-footer">
                  <div>
                    <strong>
                      {editConfirming
                        ? "Review save — preview shown"
                        : hasUnsavedPrompt
                          ? "Unsaved draft in desired state"
                          : "Desired state in sync"}
                    </strong>
                    <span>Saving writes only the fold; live apply stays explicit in Review.</span>
                  </div>
                  <div className="editor-actions">
                    <button
                      className="btn ghost small"
                      type="button"
                      onClick={() => {
                        setEditContent(editOriginal);
                        setEditPatch(null);
                        setEditConfirming(false);
                        setEditMessage("Reverted to saved desired content.");
                        setEditorMode("edit");
                      }}
                      disabled={editSaving || (!hasUnsavedPrompt && !editConfirming)}
                    >
                      Cancel
                    </button>
                    <button
                      className="btn primary small"
                      type="button"
                      onClick={() => void (editConfirming ? savePromptEdit() : previewPromptEdit())}
                      disabled={editSaving || editBot === "" || (!editConfirming && !hasUnsavedPrompt)}
                    >
                      {editSaving ? "Saving…" : editConfirming ? "Confirm prompt save" : "Review save…"}
                    </button>
                  </div>
                </div>
                {editMessage !== null && (
                  <p className="success small editor-message" role="status">
                    {editMessage}
                  </p>
                )}
              </section>
              </div>
            </div>
          )}

          {fold !== null && fold.ok && view === "review" && (
            <div className="review-wrap">
              <div className="segment review-tabs" role="tablist" aria-label="Review sections">
                <button
                  type="button"
                  role="tab"
                  aria-selected={reviewTab === "plan"}
                  className={reviewTab === "plan" ? "active" : ""}
                  onClick={() => setReviewTab("plan")}
                >
                  Plan
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={reviewTab === "watch"}
                  className={reviewTab === "watch" ? "active" : ""}
                  onClick={() => setReviewTab("watch")}
                >
                  Watch
                </button>
              </div>
              <div className="review-layout">
                <section className={`panel review-plan${reviewTab !== "plan" ? " mobile-hidden" : ""}`} aria-label="Plan">
                  <div className="review-head">
                    <div>
                      <span className="eyebrow moss">Plan</span>
                      <h2>{planChanges === 0 ? "Nothing to apply" : `${planChanges} change${planChanges === 1 ? "" : "s"} to apply`}</h2>
                      <span className="muted small">{activeAdapter} runtime · review before apply</span>
                    </div>
                    <span className={`pill ${planChanges > 0 ? "rust-pill" : "moss-pill"}`}>
                      {planChanges} change{planChanges === 1 ? "" : "s"}
                    </span>
                  </div>
                  <div className="editor-divider" />
                  {changedActions.length === 0 ? (
                    <div className="clean-state">
                      <span className="clean-icon" aria-hidden="true">✓</span>
                      <div>
                        <strong>All bots match desired state</strong>
                        <p className="muted small">No plan changes are waiting for apply.</p>
                      </div>
                    </div>
                  ) : (
                    <div className="action-cards">
                      {changedActions.map((action, index) => {
                        const bot = bots.find((entry) => entry.name === action.bot);
                        const detail = actionDetail(action);
                        return (
                          <article className="action-card" key={`${action.kind}-${action.bot}-${action.job ?? action.secret ?? index}`}>
                            <div className="action-card-head">
                              <span className="row-avatar selected">{initials(action.bot)}</span>
                              <div className="action-bot">
                                <strong>{action.bot}</strong>
                                <small>{bot?.file.replace(/^bots\//, "").replace(/\.ya?ml$/i, "") ?? ""}</small>
                              </div>
                              <span className="action-kind">{action.kind}</span>
                            </div>
                            {action.job && <h3>{action.job}</h3>}
                            {!action.job && action.secret && <h3>secret · {action.secret}</h3>}
                            {detail !== null && <p className="action-detail">{detail}</p>}
                          </article>
                        );
                      })}
                    </div>
                  )}
                  {noOpBots.length > 0 && (
                    <>
                      <div className="editor-divider" />
                      <div className="noop-row">
                        <span className="caret" aria-hidden="true">›</span>
                        <strong>No-op bots ({noOpBots.length})</strong>
                        <span className="muted small">Already match desired state</span>
                      </div>
                      <div className="noop-chips">
                        {noOpBots.map((name) => (
                          <span className="pill" key={name}>{name}</span>
                        ))}
                      </div>
                    </>
                  )}
                  <div className="safety-block">
                    <span className="field-label">Before apply</span>
                    <ul className="safety-list">
                      <li><span className="check-dot">✓</span> Prompt fingerprint verified against the reviewed plan</li>
                      <li><span className="check-dot">✓</span> Old prompt backed up under state backups with 0600 mode</li>
                      <li><span className="check-dot">✓</span> History entry stores hashes and actor only — never prompt text</li>
                    </ul>
                  </div>
                  {applyResult !== null && (
                    <p className="success small apply-result" role="status">
                      Applied {applyResult.applied} action{applyResult.applied === 1 ? "" : "s"} ·{" "}
                      {applyResult.backups.length} backup{applyResult.backups.length === 1 ? "" : "s"}
                      {applyResult.changedBots.length > 0 ? ` · changed: ${applyResult.changedBots.join(", ")}` : ""}
                    </p>
                  )}
                  {planChanges > 0 && (
                    <div className="apply-bar">
                      {!confirming ? (
                        <>
                          <div>
                            <strong>Apply {planChanges} change{planChanges === 1 ? "" : "s"}?</strong>
                            <span>Review the plan above before writing.</span>
                          </div>
                          <div className="apply-actions">
                            <button className="btn primary small" type="button" onClick={() => setConfirming(true)}>
                              Review apply…
                            </button>
                          </div>
                        </>
                      ) : (
                        <>
                          <div>
                            <strong>
                              Apply {planChanges} change{planChanges === 1 ? "" : "s"} to {activeAdapter} runtime?
                            </strong>
                            <span>Backups and hash-only history are written before changes.</span>
                          </div>
                          <div className="apply-actions">
                            <button className="btn ghost small" type="button" onClick={() => setConfirming(false)} disabled={applying}>
                              Cancel
                            </button>
                            <button className="btn primary small" type="button" onClick={() => void applyPlan()} disabled={applying}>
                              {applying ? "Applying…" : "Confirm apply"}
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </section>

                <section className={`panel review-watch${reviewTab !== "watch" ? " mobile-hidden" : ""}`} aria-label="Watch">
                  <div className="review-head">
                    <div>
                      <span className="eyebrow">Watch</span>
                      <h2>{watchErrors === 0 ? "All quiet" : `${watchErrors} issue${watchErrors === 1 ? "" : "s"}`}</h2>
                      <span className="muted small">Last checked just now</span>
                    </div>
                    <span className={`badge ${watchErrors === 0 ? "ok" : "bad"}`}>
                      {watchErrors === 0 ? "healthy" : "attention"}
                    </span>
                  </div>
                  <div className="editor-divider" />
                  <dl className="health-list">
                    <div>
                      <dt>Plan drift</dt>
                      <dd>{planChanges} change{planChanges === 1 ? "" : "s"}</dd>
                      <small>{planChanges === 0 ? "Drift clean" : "Review in Plan"}</small>
                    </div>
                    <div>
                      <dt>Prompt drift</dt>
                      <dd>{promptChanged} changed</dd>
                      <small>{promptCount} prompts</small>
                    </div>
                    <div>
                      <dt>Model catalog</dt>
                      <dd>{catalog?.models.length ? `${catalog.models.length} models` : "unavailable"}</dd>
                      <small>{catalog?.error ? "catalog unavailable" : "in sync"}</small>
                    </div>
                    <div>
                      <dt>Secrets</dt>
                      <dd>{secretsSupported ? `${secrets?.summary.total ?? 0} declared` : "managed"}</dd>
                      <small>{secretsSupported ? `${secrets?.summary.inSync ?? 0} in sync` : "deployment-side"}</small>
                    </div>
                  </dl>
                  <div className="watch-section">
                    <span className="field-label">Findings</span>
                    {watch === null || watch.findings.length === 0 ? (
                      <div className="watch-empty">No watch findings.</div>
                    ) : (
                      <div className="watch-findings">
                        {watch.findings.map((finding, index) => (
                          <article className={`watch-finding severity-${finding.severity}`} key={`${finding.bot}-${finding.code}-${index}`}>
                            <span className={`finding-dot ${finding.severity}`} />
                            <div>
                              <strong>{finding.bot} · {finding.code}</strong>
                              <p>{finding.message}</p>
                            </div>
                          </article>
                        ))}
                      </div>
                    )}
                  </div>
                  {secrets !== null && !secretsSupported && (
                    <div className="watch-section">
                      <span className="field-label">Secrets</span>
                      <p className="muted small">{secrets.message ?? `Secrets are deployment-managed for the ${activeAdapter} adapter.`}</p>
                    </div>
                  )}
                  {secrets !== null && secretsSupported && secrets.secrets.length > 0 && (
                    <div className="watch-section">
                      <span className="field-label">Secrets ({secrets.secrets.length})</span>
                      <div className="watch-secrets">
                        {secrets.secrets.map((row, index) => (
                          <div className="watch-secret" key={`${row.bot}-${row.name}-${index}`}>
                            <div>
                              <strong>{row.bot}/{row.name}</strong>
                              <span className="source">{row.scope}</span>
                            </div>
                            <span>{row.status}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                  <div className="guard-card">
                    <div className="guard-head">
                      <span className="clean-icon" aria-hidden="true">✓</span>
                      <div>
                        <strong>Safety rails</strong>
                        <span>Review before apply</span>
                      </div>
                    </div>
                    <ul>
                      <li>Plan is read-only until explicit confirmation</li>
                      <li>Backups stay under state root with 0600 files</li>
                      <li>History stores hashes only — never prompt text or secrets</li>
                    </ul>
                  </div>
                  <p className="muted small watch-footer">Uptime probe: GET /api/health · unauthenticated</p>
                </section>
              </div>
            </div>
          )}
        </main>

        {restartConfirmOpen && selectedBotObj !== undefined && (
          <div className="automation-overlay" role="presentation">
            <section
              className="automation-modal restart-confirm"
              role="dialog"
              aria-modal="true"
              aria-labelledby="restart-confirm-title"
            >
              <div className="automation-modal-head">
                <div>
                  <span className="eyebrow">Confirm · restart container</span>
                  <h2 id="restart-confirm-title">Restart {restartContainerLabel}?</h2>
                  <span className="muted small">
                    Running jobs and active sessions may be interrupted. The container restarts in
                    place — desired state stays unchanged, and env-loaded keys reload from their
                    secret files.
                  </span>
                </div>
                <button
                  className="icon-btn"
                  type="button"
                  aria-label="Close restart confirmation"
                  onClick={() => setRestartConfirmOpen(false)}
                  disabled={restartBusy}
                >
                  ×
                </button>
              </div>
              <div className="restart-confirm-info">
                <div>
                  <span className="field-label">Container</span>
                  <strong>{restartContainerLabel}</strong>
                </div>
                <div>
                  <span className="field-label">Recorded in history</span>
                  <strong>restart-container · desired state unchanged</strong>
                </div>
              </div>
              <p className="muted small">Takes a few seconds · live state refreshes after restart.</p>
              <div className="automation-actions">
                <button
                  className="btn ghost small"
                  type="button"
                  onClick={() => setRestartConfirmOpen(false)}
                  disabled={restartBusy}
                >
                  Cancel
                </button>
                <button
                  className="btn primary small danger-btn"
                  type="button"
                  onClick={() => {
                    setRestartConfirmOpen(false);
                    void performRestart(selectedBotObj.name);
                  }}
                  disabled={restartBusy}
                >
                  Restart container
                </button>
              </div>
            </section>
          </div>
        )}

        {removeOpen && removeBotName !== null && (
          <RemoveBotDialog
            bot={removeBotName}
            preview={removePreview}
            previewLoading={removePreviewLoading}
            previewError={removePreviewError}
            removeRuntime={removeRuntime}
            removeSecrets={removeSecrets}
            submitting={removeSubmitting}
            error={removeError}
            onToggleRuntime={(value) => {
              setRemoveRuntime(value);
              void loadRemovePreview(removeBotName, value, removeSecrets);
            }}
            onToggleSecrets={(value) => {
              setRemoveSecrets(value);
              void loadRemovePreview(removeBotName, removeRuntime, value);
            }}
            onRetryPreview={() => void loadRemovePreview(removeBotName, removeRuntime, removeSecrets)}
            onRetryRemove={() => void confirmRemove()}
            onConfirm={() => void confirmRemove()}
            onCancel={cancelRemoveDialog}
          />
        )}

        {runtimeUpdateOpen && runtimeStatus !== null && (
          <OrcaRuntimeDialog
            status={runtimeStatus}
            onClose={() => {
              setRuntimeUpdateOpen(false);
              void refreshRuntimeStatus();
            }}
            onUpdated={() => void refreshRuntimeStatus()}
          />
        )}

        {configBotName !== null && (
          <BotConfigEditor
            botName={configBotName}
            capabilities={capabilities}
            mcpPresets={mcpPresets}
            skills={skills}
            modelIds={automationModelIds}
            effortIds={automationEffortIds}
            sharedModel={fold?.sharedModel ?? null}
            onClose={() => {
              setConfigBotName(null);
              void loadAll();
            }}
            onSaved={async () => {
              await Promise.all([loadAll(), refreshLibrary()]);
            }}
          />
        )}

        {newBotOpen && (
          <NewBotForm
            defaultAdapter={activeAdapter}
            hasSharedModel={(fold?.sharedModel ?? "").trim() !== ""}
            sharedModel={fold?.sharedModel ?? null}
            modelIds={automationModelIds}
            effortIds={automationEffortIds}
            templates={templates}
            capabilities={capabilities}
            skills={skills}
            onClose={() => setNewBotOpen(false)}
            onCreated={botProvisioned}
          />
        )}

        {newAutomationOpen && selectedBotObj !== undefined && (
          <NewAutomationForm
            bot={selectedBotObj.name}
            existingJobs={selectedBotObj.jobs}
            modelIds={automationModelIds}
            effortIds={automationEffortIds}
            onClose={() => setNewAutomationOpen(false)}
            onCreated={automationCreated}
          />
        )}

        <nav className="mobile-nav" aria-label="Primary mobile navigation">
          <button
            type="button"
            className={view === "fold" ? "active" : ""}
            aria-current={view === "fold" ? "page" : undefined}
            onClick={() => setView("fold")}
          >
            <span className="mobile-nav-icon"><Icon name="fold" /></span>
            <span>Fold</span>
            <span className="mobile-nav-count">{bots.length}</span>
          </button>
          <button
            type="button"
            className={view === "prompts" ? "active" : ""}
            aria-current={view === "prompts" ? "page" : undefined}
            onClick={() => setView("prompts")}
          >
            <span className="mobile-nav-icon"><Icon name="prompts" /></span>
            <span>Prompts</span>
          </button>
          <button
            type="button"
            className={view === "review" ? "active" : ""}
            aria-current={view === "review" ? "page" : undefined}
            onClick={() => setView("review")}
          >
            <span className="mobile-nav-icon"><Icon name="review" /></span>
            <span>Review</span>
            {(planChanges > 0 || watchErrors > 0) && (
              <span className="mobile-nav-badge">{planChanges > 0 ? planChanges : watchErrors}</span>
            )}
          </button>
          <button
            type="button"
            className={view === "library" ? "active" : ""}
            aria-current={view === "library" ? "page" : undefined}
            onClick={() => setView("library")}
          >
            <span className="mobile-nav-icon"><Icon name="library" /></span>
            <span>Library</span>
          </button>
        </nav>
      </div>
    </div>
  );
}
