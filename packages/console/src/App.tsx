import { useCallback, useEffect, useState } from "react";

type Policy = "shared" | { model: string; effort?: string };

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

interface BotRow {
  name: string;
  file: string;
  adapter: string;
  placement: string | null;
  declared: Policy;
  effectiveModel: string | null;
  policySource: string;
  jobs: Array<{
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
  }>;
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
  summary: { total: number; same: number; changed: number; missingLive: number };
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

interface HealthResponse {
  ok: boolean;
  name: string;
  adapter: string;
}

let apiToken =
  typeof sessionStorage !== "undefined" ? sessionStorage.getItem("charterfold-token") ?? "" : "";

function setApiToken(token: string): void {
  apiToken = token;
  if (typeof sessionStorage === "undefined") return;
  if (token === "") sessionStorage.removeItem("charterfold-token");
  else sessionStorage.setItem("charterfold-token", token);
}

async function apiFetch(url: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  if (apiToken !== "") headers.set("Authorization", `Bearer ${apiToken}`);
  const response = await fetch(url, { ...init, headers });
  if (response.status === 401 && typeof window !== "undefined") {
    window.dispatchEvent(new Event("charterfold-unauthorized"));
  }
  return response;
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

function formatPolicy(policy: Policy): string {
  if (typeof policy === "string") return policy;
  return policy.effort ? `${policy.model} · effort ${policy.effort}` : policy.model;
}

function formatAction(action: PlanAction): string {
  const target = action.job ? `${action.bot}/${action.job}` : action.bot;
  switch (action.kind) {
    case "update-bot":
      return `${action.bot} (${action.changes?.join(", ") ?? ""})`;
    case "write-charter":
      return `${action.bot} ${action.mode ?? ""} sha256:${action.sha256?.slice(0, 12) ?? ""}`;
    case "write-job-prompt":
      return `${target} ${action.mode ?? ""} sha256:${action.sha256?.slice(0, 12) ?? ""}`;
    case "create-job":
    case "update-job":
      return `${target} schedule=${action.schedule ?? ""}`;
    case "remove-job":
      return target;
    case "write-secret":
    case "remove-secret":
      return `${action.bot}/${action.secret ?? ""} ${action.mode ?? ""}`.trim();
    case "update-mcp":
      return `${action.bot}`;
    case "update-agent-config":
      return `${action.bot} (${action.profile ?? "agent"} sha256:${action.sha256?.slice(0, 12) ?? ""})`;
    default:
      return target;
  }
}

export default function App() {
  const [fold, setFold] = useState<FoldResponse | null>(null);
  const [plan, setPlan] = useState<PlanResponse | null>(null);
  const [prompts, setPrompts] = useState<PromptsResponse | null>(null);
  const [watch, setWatch] = useState<WatchResponse | null>(null);
  const [secrets, setSecrets] = useState<SecretsResponse | null>(null);
  const [catalog, setCatalog] = useState<CatalogResponse | null>(null);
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
  const [editBot, setEditBot] = useState("");
  const [editTarget, setEditTarget] = useState<"charter" | "job">("charter");
  const [editJob, setEditJob] = useState("");
  const [editContent, setEditContent] = useState("");
  const [editPatch, setEditPatch] = useState<string | null>(null);
  const [editChanged, setEditChanged] = useState(false);
  const [editConfirming, setEditConfirming] = useState(false);
  const [editSaving, setEditSaving] = useState(false);
  const [editMessage, setEditMessage] = useState<string | null>(null);
  const [activeAdapter, setActiveAdapter] = useState("local");
  const [token, setToken] = useState(apiToken);
  const [tokenInput, setTokenInput] = useState("");
  const [authRequired, setAuthRequired] = useState(false);

  useEffect(() => {
    const onUnauthorized = () => setAuthRequired(true);
    window.addEventListener("charterfold-unauthorized", onUnauthorized);
    return () => window.removeEventListener("charterfold-unauthorized", onUnauthorized);
  }, []);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [healthData, foldData] = await Promise.all([
        getJson<HealthResponse>("/api/health").catch(() => null),
        getJson<FoldResponse>("/api/fold"),
      ]);
      if (healthData !== null) setActiveAdapter(healthData.adapter);
      setFold(foldData);
      setModelInput(foldData.sharedModel ?? "");
      setEffortInput(foldData.sharedEffort ?? "");
      if (foldData.ok) {
        const [planData, promptData, watchData, secretData, catalogData] = await Promise.all([
          getJson<PlanResponse>("/api/plan"),
          getJson<PromptsResponse>("/api/prompts"),
          getJson<WatchResponse>("/api/watch"),
          getJson<SecretsResponse>("/api/secrets"),
          getJson<CatalogResponse>("/api/models").catch(() => null),
        ]);
        setPlan(planData);
        setPrompts(promptData);
        setWatch(watchData);
        setSecrets(secretData);
        setCatalog(catalogData);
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
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (fold === null) return;
    if (fold.bots.length === 0) {
      setEditBot("");
      return;
    }
    if (!fold.bots.some((bot) => bot.name === editBot)) {
      setEditBot(fold.bots[0].name);
    }
  }, [fold, editBot]);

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
      setEditPatch(null);
      setEditChanged(false);
      return;
    }
    if (editTarget === "job" && editJob === "") {
      setEditContent("");
      setEditPatch(null);
      setEditChanged(false);
      return;
    }
    const params = new URLSearchParams({ bot: editBot, target: editTarget });
    if (editTarget === "job") params.set("job", editJob);
    let cancelled = false;
    getJson<PromptFileResponse>(`/api/prompt?${params.toString()}`)
      .then((data) => {
        if (cancelled) return;
        setEditContent(data.content);
        setEditPatch(null);
        setEditChanged(false);
        setEditConfirming(false);
        setEditMessage(null);
      })
      .catch(() => {
        if (!cancelled) setEditContent("");
      });
    return () => {
      cancelled = true;
    };
  }, [fold, editBot, editTarget, editJob]);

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

  const catalogModels = catalog?.models ?? [];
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
      setEditChanged(data.changed);
      setEditConfirming(data.changed);
      if (!data.changed) setEditMessage("No changes to save.");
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

  return (
    <div className="console">
      <header className="topbar">
        <div className="brand">
          <img className="brand-mark" src="/favicon.svg" alt="" />
          <div>
            <div className="wordmark">charterfold</div>
            <div className="brand-sub">console</div>
          </div>
        </div>
        <div className="top-actions">
          <span className="pill">{activeAdapter} adapter</span>
          {token !== "" && <span className="pill">token set</span>}
          {token !== "" && (
            <button
              className="btn ghost"
              onClick={() => {
                setApiToken("");
                setToken("");
                setAuthRequired(false);
                void loadAll();
              }}
            >
              Forget token
            </button>
          )}
          <button className="btn ghost" onClick={() => void loadAll()} disabled={loading}>
            {loading ? "Refreshing…" : "Refresh"}
          </button>
        </div>
      </header>

      <main>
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
                  setApiToken(tokenInput.trim());
                  setToken(tokenInput.trim());
                  setTokenInput("");
                  setAuthRequired(false);
                  void loadAll();
                }}
              />
              <button
                className="btn primary"
                onClick={() => {
                  setApiToken(tokenInput.trim());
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
              Stored in this browser session only; sent as <code>Authorization: Bearer</code>.
            </p>
          </section>
        )}
        {error !== null && (
          <div className="alert error" role="alert">
            {error}
          </div>
        )}

        {loading && fold === null && <p className="muted">Loading fold…</p>}

        {fold !== null && (
          <>
            <section className="hero-row">
              <div>
                <p className="eyebrow">Self-hosted bot operations</p>
                <h1>Tend your flock.</h1>
                <p className="lede">
                  {fold.summary.bots} bot{fold.summary.bots === 1 ? "" : "s"} ·{" "}
                  {fold.summary.errors} error{fold.summary.errors === 1 ? "" : "s"} ·{" "}
                  {fold.summary.warnings} warning{fold.summary.warnings === 1 ? "" : "s"}
                </p>
              </div>
              <div className="stat-grid">
                <div className="stat">
                  <span>Plan changes</span>
                  <strong>{plan?.summary.changes ?? "—"}</strong>
                </div>
                <div className="stat">
                  <span>Prompt drift</span>
                  <strong>{prompts?.summary.changed ?? "—"}</strong>
                </div>
                <div className="stat">
                  <span>Watch errors</span>
                  <strong>{watch?.summary.errors ?? "—"}</strong>
                </div>
              </div>
            </section>

            {!fold.ok && (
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

            <section className="panel" id="bots">
              <div className="panel-head">
                <h2>Bots</h2>
                <span className="count">{fold.bots.length}</span>
              </div>
              {fold.bots.length === 0 ? (
                <p className="muted">No bots declared in this fold.</p>
              ) : (
                <div className="bot-grid">
                  {fold.bots.map((bot) => (
                    <article className="bot-card" key={bot.name}>
                      <div className="bot-top">
                        <h3>{bot.name}</h3>
                        <span className="tag">{bot.adapter}</span>
                      </div>
                      <dl>
                        <div>
                          <dt>Effective model</dt>
                          <dd>
                            {bot.effectiveModel ?? "unresolved"}{" "}
                            <span className="source">{bot.policySource}</span>
                          </dd>
                        </div>
                        <div>
                          <dt>Declared</dt>
                          <dd>{formatPolicy(bot.declared)}</dd>
                        </div>
                        <div>
                          <dt>Placement</dt>
                          <dd>{bot.placement ?? "—"}</dd>
                        </div>
                        <div>
                          <dt>Secrets</dt>
                          <dd>{bot.secrets.length > 0 ? bot.secrets.join(", ") : "none"}</dd>
                        </div>
                      </dl>
                      {bot.jobs.length > 0 && (
                        <div className="jobs">
                          {bot.jobs.map((job) => (
                            <div className="job" key={job.name}>
                              <span className="job-info">
                                <span>
                                  {job.name}
                                  {job.enabled === false ? " (disabled)" : ""}
                                </span>
                                <span className="source">
                                  {job.effectiveModel ?? "unresolved"} · {job.modelSource ?? "unresolved"}
                                  {job.effectiveEffort ? ` · effort ${job.effectiveEffort}` : ""}
                                  {job.timezone ? ` · ${job.timezone}` : ""}
                                </span>
                              </span>
                              <code>{job.schedule}</code>
                            </div>
                          ))}
                        </div>
                      )}
                      {bot.runtime !== undefined &&
                        (bot.runtime.image !== null ||
                          bot.runtime.container !== null ||
                          bot.runtime.ports.length > 0 ||
                          bot.runtime.volumes.length > 0 ||
                          Object.keys(bot.runtime.env).length > 0) && (
                          <div className="mcp">
                            <div className="mcp-label">Runtime</div>
                            {bot.runtime.image !== null && (
                              <div>
                                image: <code>{bot.runtime.image.recipe}</code>
                                {bot.runtime.image.override?.base !== undefined && (
                                  <>
                                    {" "}
                                    base override <code>{bot.runtime.image.override.base}</code>
                                  </>
                                )}
                              </div>
                            )}
                            {bot.runtime.container !== null && (
                              <div className="mcp-env">
                                {Object.entries(bot.runtime.container)
                                  .filter(([, value]) => value !== undefined)
                                  .map(([key, value]) => (
                                    <span key={key}>
                                      <code>{key}</code>={String(value)}
                                    </span>
                                  ))}
                              </div>
                            )}
                            {bot.runtime.ports.length > 0 && (
                              <div className="mcp-env">
                                {bot.runtime.ports.map((port, index) => (
                                  <span key={index}>
                                    <code>
                                      {port.bind ? `${port.bind}:` : ""}
                                      {port.publish}:{port.target}/{port.protocol ?? "tcp"}
                                    </code>
                                  </span>
                                ))}
                              </div>
                            )}
                            {bot.runtime.volumes.length > 0 && (
                              <div className="mcp-env">
                                {bot.runtime.volumes.map((volume, index) => (
                                  <span key={index}>
                                    <code>
                                      {volume.source}:{volume.target}
                                      {volume.readOnly ? ":ro" : ""}
                                    </code>
                                  </span>
                                ))}
                              </div>
                            )}
                            {Object.keys(bot.runtime.env).length > 0 && (
                              <div className="mcp-env">
                                {Object.entries(bot.runtime.env).map(([key, value]) => (
                                  <span key={key}>
                                    <code>{key}</code>={value}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      {bot.agentConfig !== undefined && (
                        <div className="mcp">
                          <div className="mcp-label">Agent config</div>
                          <div>
                            <code>{bot.agentConfig.profile}</code> ·{" "}
                            {bot.agentConfig.model ?? "unresolved"}{" "}
                            <span className="source">{bot.agentConfig.modelSource}</span>
                            {bot.agentConfig.sha256 !== null && (
                              <>
                                {" "}
                                · sha256 <code>{bot.agentConfig.sha256.slice(0, 12)}</code>
                              </>
                            )}
                          </div>
                          {(bot.agentConfig.servers.length > 0 ||
                            bot.agentConfig.disabled.length > 0) && (
                            <div className="mcp-env">
                              {bot.agentConfig.servers.length > 0 && (
                                <span>servers: {bot.agentConfig.servers.join(", ")}</span>
                              )}
                              {bot.agentConfig.disabled.length > 0 && (
                                <span>disabled: {bot.agentConfig.disabled.join(", ")}</span>
                              )}
                            </div>
                          )}
                          {bot.agentConfig.secretEnv.length > 0 && (
                            <div className="mcp-env">
                              {bot.agentConfig.secretEnv.map((entry) => (
                                <span key={`${entry.server}:${entry.key}`}>
                                  <code>
                                    {entry.server}.{entry.key}
                                  </code>{" "}
                                  → secret:{entry.secret}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                      {bot.mcp !== undefined &&
                        (bot.mcp.servers.length > 0 || bot.mcp.disabled.length > 0) && (
                          <div className="mcp">
                            <div className="mcp-label">MCP</div>
                            {bot.mcp.servers.map((server) => (
                              <div className="mcp-server" key={server.name}>
                                <div>
                                  <strong>{server.name}</strong>{" "}
                                  <span className="source">{server.source}</span>
                                </div>
                                <code>{[server.command, ...server.args].join(" ")}</code>
                                {server.env.length > 0 && (
                                  <div className="mcp-env">
                                    {server.env.map((entry) => (
                                      <span key={entry.key}>
                                        <code>{entry.key}</code>=
                                        {entry.secret !== undefined
                                          ? `secret:${entry.secret}`
                                          : entry.value}
                                      </span>
                                    ))}
                                  </div>
                                )}
                              </div>
                            ))}
                            {bot.mcp.disabled.length > 0 && (
                              <div className="mcp-disabled">
                                disabled: {bot.mcp.disabled.join(", ")}
                              </div>
                            )}
                          </div>
                        )}
                    </article>
                  ))}
                </div>
              )}
            </section>

            <section className="panel" id="policy">
              <div className="panel-head">
                <h2>Shared model</h2>
                <span className="count">
                  {fold.sharedModel ?? "unset"}
                  {fold.sharedEffort ? ` · ${fold.sharedEffort}` : ""}
                </span>
              </div>
              <div className="editor-row">
                {catalogModels.length > 0 ? (
                  <select
                    aria-label="Shared model"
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
                    value={modelInput}
                    placeholder="provider/model"
                    onChange={(event) => {
                      setModelInput(event.target.value);
                      setModelConfirming(false);
                      setModelMessage(null);
                    }}
                  />
                )}
                {catalogModels.length > 0 ? (
                  selectedCatalogModel !== undefined && catalogEfforts.length === 0 ? (
                    <span className="muted small">
                      No effort options for this model{effortInput !== "" ? ` (current: ${effortInput})` : ""}.
                    </span>
                  ) : (
                    <select
                      aria-label="Shared effort"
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
                  )
                ) : (
                  <input
                    aria-label="Shared effort"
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
                    className="btn ghost"
                    onClick={() => setModelConfirming(true)}
                    disabled={!canReviewModel}
                  >
                    Review change…
                  </button>
                ) : (
                  <>
                    <button
                      className="btn primary"
                      onClick={() => void saveModel()}
                      disabled={modelSaving}
                    >
                      {modelSaving ? "Saving…" : "Confirm model save"}
                    </button>
                    <button
                      className="btn ghost"
                      onClick={() => setModelConfirming(false)}
                      disabled={modelSaving}
                    >
                      Cancel
                    </button>
                  </>
                )}
              </div>
              {catalog?.error != null && (
                <p className="muted small">
                  Model catalog unavailable: {catalog.error}
                  {catalogModels.length === 0
                    ? " You can still enter values manually; validation happens on apply."
                    : ""}
                </p>
              )}
              {modelConfirming && (
                <p className="muted small">
                  Save shared model <code>{fold.sharedModel ?? "unset"}</code>
                  {fold.sharedEffort ? ` (effort ${fold.sharedEffort})` : ""} →{" "}
                  <code>{modelInput}</code>
                  {effortInput.trim() !== "" ? ` (effort ${effortInput.trim()})` : " (no shared effort)"}?
                  Writes <code>model-policy.yaml</code> after backing up the old file.
                </p>
              )}
              {modelMessage !== null && (
                <p className="success" role="status">
                  {modelMessage}
                </p>
              )}
            </section>

            <section className="panel" id="secrets">
              <div className="panel-head">
                <h2>Secrets</h2>
                <span className="count">{secrets?.summary.total ?? 0} declared</span>
              </div>
              {secrets !== null && secrets.supported === false && (
                <p className="muted">
                  {secrets.message ?? `Secrets are deployment-managed for the ${activeAdapter} adapter.`}
                </p>
              )}
              {secrets !== null && secrets.supported !== false && secrets.secrets.length === 0 && (
                <p className="muted">No secrets declared.</p>
              )}
              {secrets !== null && secrets.secrets.length > 0 && (
                <ul className="secret-list">
                  {secrets.secrets.map((row, index) => (
                    <li className="secret-row" key={index}>
                      <div>
                        <strong>
                          {row.bot}/{row.name}
                        </strong>
                        <span className="source">{row.scope}</span>
                      </div>
                      <span>
                        source {row.sourceStatus} · runtime {row.runtimeStatus}
                      </span>
                      <span className={`badge status-${row.status}`}>{row.status}</span>
                      <code>
                        {row.sourceSha256?.slice(0, 12) ?? row.runtimeSha256?.slice(0, 12) ?? "—"}
                      </code>
                      {secretBindingText(row.binding) !== "" && (
                        <code>{secretBindingText(row.binding)}</code>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <div className="two-col">
              <section className="panel" id="plan">
                <div className="panel-head">
                  <h2>Plan</h2>
                  <span className="count">{plan?.summary.changes ?? 0} changes</span>
                </div>
                {plan !== null && plan.actions.length === 0 && (
                  <p className="muted">No bots match this adapter.</p>
                )}
                {plan !== null && plan.actions.length > 0 && (
                  <ul className="action-list">
                    {plan.actions.map((action, index) => (
                      <li key={index} className={action.kind === "no-op" ? "muted" : ""}>
                        <span className={`kind kind-${action.kind.split("-")[0]}`}>
                          {action.kind}
                        </span>
                        <span>{formatAction(action)}</span>
                      </li>
                    ))}
                  </ul>
                )}
                {plan !== null && plan.summary.changes > 0 && (
                  <div className="apply-box">
                    {!confirming ? (
                      <button className="btn primary" onClick={() => setConfirming(true)}>
                        Review apply…
                      </button>
                    ) : (
                      <div className="confirm">
                        <p>
                          Apply {plan.summary.changes} change
                          {plan.summary.changes === 1 ? "" : "s"} to the {activeAdapter} runtime?
                        </p>
                        <div className="confirm-actions">
                          <button
                            className="btn primary"
                            onClick={() => void applyPlan()}
                            disabled={applying}
                          >
                            {applying ? "Applying…" : "Confirm apply"}
                          </button>
                          <button
                            className="btn ghost"
                            onClick={() => setConfirming(false)}
                            disabled={applying}
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
                {applyResult !== null && (
                  <p className="success" role="status">
                    Applied {applyResult.applied} action{applyResult.applied === 1 ? "" : "s"} ·{" "}
                    {applyResult.backups.length} backup{applyResult.backups.length === 1 ? "" : "s"}
                    {applyResult.changedBots.length > 0
                      ? ` · changed: ${applyResult.changedBots.join(", ")}`
                      : ""}
                  </p>
                )}
              </section>

              <section className="panel" id="watch">
                <div className="panel-head">
                  <h2>Watch</h2>
                  <span className={`badge ${watch?.ok ? "ok" : "bad"}`}>
                    {watch?.ok ? "healthy" : `${watch?.summary.errors ?? 0} errors`}
                  </span>
                </div>
                {watch !== null && watch.findings.length === 0 && (
                  <p className="muted">No watch findings.</p>
                )}
                {watch !== null && watch.findings.length > 0 && (
                  <ul className="finding-list">
                    {watch.findings.map((finding, index) => (
                      <li key={index} className={`severity-${finding.severity}`}>
                        <span className="sev">{finding.severity}</span>
                        <div>
                          <strong>
                            {finding.bot} · {finding.code}
                          </strong>
                          <p>{finding.message}</p>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
                {watch !== null && watch.alerts.length > 0 && (
                  <p className="muted small">
                    {watch.alerts.length} dry-run alert{watch.alerts.length === 1 ? "" : "s"}
                  </p>
                )}
              </section>
            </div>

            <section className="panel" id="prompts">
              <div className="panel-head">
                <h2>Prompt diffs</h2>
                <span className="count">{prompts?.summary.changed ?? 0} changed</span>
              </div>
              {prompts !== null && prompts.diffs.every((diff) => diff.status === "same") && (
                <p className="muted">No prompt drift.</p>
              )}
              {prompts !== null &&
                prompts.diffs.map((diff, index) => (
                  <article className="diff-card" key={index}>
                    <div className="diff-head">
                      <strong>
                        {diff.bot} · {diff.target === "charter" ? "charter" : `job/${diff.job ?? ""}`}
                      </strong>
                      <code>{diff.declared}</code>
                      <span className={`badge status-${diff.status}`}>{diff.status}</span>
                    </div>
                    {diff.patch !== null && (
                      <pre className="patch">
                        {diff.patch.split("\n").map((line, lineIndex) => (
                          <span
                            key={lineIndex}
                            className={
                              line.startsWith("+")
                                ? "add"
                                : line.startsWith("-")
                                  ? "del"
                                  : line.startsWith("@@")
                                    ? "hunk"
                                    : ""
                            }
                          >
                            {line}
                            {"\n"}
                          </span>
                        ))}
                      </pre>
                    )}
                  </article>
                ))}
            </section>

            <section className="panel" id="prompt-editor">
              <div className="panel-head">
                <h2>Edit prompt</h2>
                <span className="count">desired state</span>
              </div>
              {fold.bots.length === 0 ? (
                <p className="muted">No bots declared in this fold.</p>
              ) : (
                <>
                  <div className="editor-row">
                    <label>
                      Bot{" "}
                      <select value={editBot} onChange={(event) => setEditBot(event.target.value)}>
                        {fold.bots.map((bot) => (
                          <option key={bot.name} value={bot.name}>
                            {bot.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      Target{" "}
                      <select
                        value={editTarget}
                        onChange={(event) =>
                          setEditTarget(event.target.value as "charter" | "job")
                        }
                      >
                        <option value="charter">charter</option>
                        <option value="job">job</option>
                      </select>
                    </label>
                    {editTarget === "job" && (
                      <label>
                        Job{" "}
                        <select
                          value={editJob}
                          onChange={(event) => setEditJob(event.target.value)}
                        >
                          {(fold.bots.find((bot) => bot.name === editBot)?.jobs ?? []).map((job) => (
                            <option key={job.name} value={job.name}>
                              {job.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                  </div>
                  <textarea
                    className="prompt-editor"
                    aria-label="Prompt content"
                    rows={10}
                    value={editContent}
                    onChange={(event) => {
                      setEditContent(event.target.value);
                      setEditPatch(null);
                      setEditChanged(false);
                      setEditConfirming(false);
                      setEditMessage(null);
                    }}
                  />
                  <div className="editor-actions">
                    <button
                      className="btn ghost"
                      onClick={() => void previewPromptEdit()}
                      disabled={editBot === ""}
                    >
                      Preview diff…
                    </button>
                    {editConfirming && (
                      <>
                        <button
                          className="btn primary"
                          onClick={() => void savePromptEdit()}
                          disabled={editSaving}
                        >
                          {editSaving ? "Saving…" : "Confirm prompt save"}
                        </button>
                        <button
                          className="btn ghost"
                          onClick={() => setEditConfirming(false)}
                          disabled={editSaving}
                        >
                          Cancel
                        </button>
                      </>
                    )}
                  </div>
                  {editPatch !== null && editChanged && (
                    <pre className="patch">
                      {editPatch.split("\n").map((line, lineIndex) => (
                        <span
                          key={lineIndex}
                          className={
                            line.startsWith("+")
                              ? "add"
                              : line.startsWith("-")
                                ? "del"
                                : line.startsWith("@@")
                                  ? "hunk"
                                  : ""
                          }
                        >
                          {line}
                          {"\n"}
                        </span>
                      ))}
                    </pre>
                  )}
                  {editMessage !== null && (
                    <p className="success" role="status">
                      {editMessage}
                    </p>
                  )}
                </>
              )}
            </section>
          </>
        )}
      </main>

      <footer>
        <span>charterfold · self-hosted bot operations</span>
        <span>local API · no auth by default</span>
      </footer>
    </div>
  );
}
