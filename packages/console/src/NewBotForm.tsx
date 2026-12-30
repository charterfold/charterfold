import { useEffect, useRef, useState } from "react";
import { apiFetch } from "./api.ts";
import DiffView from "./DiffView.tsx";
import {
  applyTemplateToDraft,
  capabilityList,
  capabilityToDraft,
  defaultCharterText,
  draftToCapability,
  draftToPayload,
  emptyNewBotDraft,
  syncDefaultsForName,
  toggleCapability,
  validateNewBotDraft,
} from "./newBotForm.ts";
import type {
  CapabilityDraft,
  CapabilityView,
  McpServerDraft,
  NewBotDraft,
  SecretDraft,
  SecretUsage,
  WorkloadTemplateView,
} from "./newBotForm.ts";

interface ProvisionFilePreview {
  path: string;
  kind: "bot" | "charter";
  content: string;
  sha256: string;
  patch: string;
}

interface ProvisionSecretPreview {
  name: string;
  source: string;
  willWrite: boolean;
  sourceExists: boolean;
  sha256: string | null;
}

interface ProvisionPreviewResponse {
  ok: boolean;
  preview: true;
  bot: string;
  changed: true;
  files: ProvisionFilePreview[];
  secrets: ProvisionSecretPreview[];
  findings: Array<{ code: string; severity: string; message: string }>;
  summary: { files: number; secretsToWrite: number; warnings: number };
  error?: string;
}

interface ProvisionResultResponse {
  ok: boolean;
  preview: false;
  bot: string;
  created: boolean;
  files: string[];
  secrets: Array<{ name: string; source: string; written: boolean; sha256: string | null }>;
  summary: { files: number; secretsWritten: number; warnings: number };
  error?: string;
}

interface NewBotFormProps {
  defaultAdapter: string;
  hasSharedModel: boolean;
  sharedModel: string | null;
  modelIds: string[];
  effortIds: string[];
  templates: WorkloadTemplateView[];
  capabilities: CapabilityView[];
  onCapabilitiesChanged: () => Promise<void> | void;
  onClose: () => void;
  onCreated: (bot: string, result: ProvisionResultResponse) => Promise<void> | void;
}

type Step = "edit" | "review";
type Busy = "preview" | "create" | null;

const USAGE_OPTIONS: Array<{ value: SecretUsage; label: string }> = [
  { value: "env", label: "Environment at startup" },
  { value: "wrapper", label: "Git/gh wrapper" },
  { value: "ssh", label: "SSH deploy key" },
  { value: "none", label: "Declare only" },
];

export default function NewBotForm({
  defaultAdapter,
  hasSharedModel,
  sharedModel,
  modelIds,
  effortIds,
  templates,
  capabilities,
  onCapabilitiesChanged,
  onClose,
  onCreated,
}: NewBotFormProps) {
  const [draft, setDraft] = useState<NewBotDraft>(() =>
    emptyNewBotDraft({ adapter: defaultAdapter, hasSharedModel, sharedModel }),
  );
  const [templateName, setTemplateName] = useState("");
  const [showGit, setShowGit] = useState(false);
  const [manageCapabilities, setManageCapabilities] = useState(false);
  const [capabilityDrafts, setCapabilityDrafts] = useState<CapabilityDraft[]>([]);
  const [capabilityError, setCapabilityError] = useState<string | null>(null);
  const [capabilityMessage, setCapabilityMessage] = useState<string | null>(null);
  const [savingCapabilities, setSavingCapabilities] = useState(false);
  const [step, setStep] = useState<Step>("edit");
  const [preview, setPreview] = useState<ProvisionPreviewResponse | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState<Busy>(null);
  const firstFieldRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    firstFieldRef.current?.focus();
  }, []);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape" && busy === null) onClose();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, onClose]);

  function update(patch: Partial<NewBotDraft>) {
    setDraft((current) => ({ ...current, ...patch }));
    setPreview(null);
    setErrors([]);
  }

  function toggleGitIntegration(checked: boolean) {
    setShowGit(checked);
    if (!checked) {
      setDraft((current) => {
        const next = { ...current, repo: "", forge: "", gitHost: "", identity: "" };
        if (next.charterTouched) return next;
        const containerName = next.containerNameTouched
          ? next.containerName
          : `${next.name.trim()}-orca`;
        return {
          ...next,
          charterContent: defaultCharterText({
            name: next.name,
            purpose: next.purpose,
            repo: "",
            forge: "",
            gitHost: "",
            identity: "",
            containerName,
          }),
        };
      });
      setPreview(null);
      setErrors([]);
    }
  }

  function updateName(nextName: string) {
    setDraft((current) => syncDefaultsForName({ ...current, name: nextName }, current.name));
    setPreview(null);
    setErrors([]);
  }

  function refreshCharter(patch: Partial<NewBotDraft>) {
    setDraft((current) => {
      const next = { ...current, ...patch };
      if (next.charterTouched) return next;
      const containerName = next.containerNameTouched
        ? next.containerName
        : `${next.name.trim()}-orca`;
      return {
        ...next,
        charterContent: defaultCharterText({
          name: next.name,
          purpose: next.purpose,
          repo: next.repo,
          forge: next.forge,
          gitHost: next.gitHost,
          identity: next.identity,
          containerName,
        }),
      };
    });
    setPreview(null);
    setErrors([]);
  }

  function updateSecret(index: number, patch: Partial<SecretDraft>) {
    setDraft((current) => ({
      ...current,
      secrets: current.secrets.map((secret, i) => (i === index ? { ...secret, ...patch } : secret)),
    }));
    setPreview(null);
    setErrors([]);
  }

  function addSecret() {
    setDraft((current) => ({
      ...current,
      secrets: [
        ...current.secrets,
        { name: "", value: "", usage: "none", envName: "", wrapperKind: "git" },
      ],
    }));
    setPreview(null);
    setErrors([]);
  }

  function removeSecret(index: number) {
    setDraft((current) => ({
      ...current,
      secrets: current.secrets.filter((_, i) => i !== index),
    }));
    setPreview(null);
    setErrors([]);
  }

  function updateMcpServer(index: number, patch: Partial<McpServerDraft>) {
    setDraft((current) => ({
      ...current,
      mcpServers: current.mcpServers.map((server, i) =>
        i === index ? { ...server, ...patch } : server,
      ),
    }));
    setPreview(null);
    setErrors([]);
  }

  function openCapabilityManager() {
    setCapabilityDrafts(
      capabilities.filter((capability) => !capability.builtin).map(capabilityToDraft),
    );
    setCapabilityError(null);
    setCapabilityMessage(null);
    setManageCapabilities((current) => !current);
  }

  function updateCapabilityDraft(index: number, patch: Partial<CapabilityDraft>) {
    setCapabilityDrafts((current) =>
      current.map((entry, i) => (i === index ? { ...entry, ...patch } : entry)),
    );
    setCapabilityError(null);
  }

  function addCapabilityDraft() {
    setCapabilityDrafts((current) => [
      ...current,
      { name: "", description: "", apt: "", npm: "", pip: "" },
    ]);
  }

  function removeCapabilityDraft(index: number) {
    setCapabilityDrafts((current) => current.filter((_, i) => i !== index));
  }

  async function saveCapabilities() {
    setSavingCapabilities(true);
    setCapabilityError(null);
    setCapabilityMessage(null);
    try {
      const payload = capabilityDrafts
        .filter((entry) => entry.name.trim() !== "")
        .map(draftToCapability);
      const response = await apiFetch("/api/capabilities", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirm: true, capabilities: payload }),
      });
      const data = (await response.json().catch(() => null)) as
        | { ok?: boolean; changed?: boolean; error?: string }
        | null;
      if (!response.ok || data === null) {
        throw new Error(data?.error ?? `Save failed (${response.status})`);
      }
      setCapabilityMessage(data.changed ? "Capabilities saved." : "No capability changes.");
      await onCapabilitiesChanged();
      setManageCapabilities(false);
    } catch (caught) {
      setCapabilityError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSavingCapabilities(false);
    }
  }

  function addMcpServer() {
    setDraft((current) => ({
      ...current,
      mcpServers: [
        ...current.mcpServers,
        { name: "", command: "", argsText: "", envText: "", enabled: true },
      ],
    }));
    setPreview(null);
    setErrors([]);
  }

  function removeMcpServer(index: number) {
    setDraft((current) => ({
      ...current,
      mcpServers: current.mcpServers.filter((_, i) => i !== index),
    }));
    setPreview(null);
    setErrors([]);
  }

  async function previewCreate() {
    const validation = validateNewBotDraft(draft);
    if (validation.length > 0) {
      setErrors(validation);
      return;
    }
    setBusy("preview");
    setErrors([]);
    try {
      const response = await apiFetch("/api/provision/preview", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(draftToPayload(draft)),
      });
      const data = (await response.json().catch(() => null)) as
        | (ProvisionPreviewResponse & { error?: string })
        | null;
      if (!response.ok || data === null) {
        throw new Error(data?.error ?? `Preview failed (${response.status})`);
      }
      setPreview(data);
      setStep("review");
    } catch (caught) {
      setErrors([caught instanceof Error ? caught.message : String(caught)]);
    } finally {
      setBusy(null);
    }
  }

  async function confirmCreate() {
    if (preview === null) {
      setErrors(["Preview the bot before creating it."]);
      setStep("edit");
      return;
    }
    setBusy("create");
    setErrors([]);
    try {
      const response = await apiFetch("/api/provision", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirm: true, ...draftToPayload(draft) }),
      });
      const data = (await response.json().catch(() => null)) as
        | (ProvisionResultResponse & { error?: string })
        | null;
      if (!response.ok || data === null) {
        throw new Error(data?.error ?? `Provision failed (${response.status})`);
      }
      // Drop secret inputs from component state before handing off.
      setDraft((current) => ({
        ...current,
        secrets: current.secrets.map((secret) => ({ ...secret, value: "" })),
      }));
      await onCreated(data.bot, data);
    } catch (caught) {
      setErrors([caught instanceof Error ? caught.message : String(caught)]);
    } finally {
      setBusy(null);
    }
  }

  function backToEdit() {
    setStep("edit");
    setPreview(null);
    setErrors([]);
  }

  const specFile = preview?.files.find((file) => file.kind === "bot");
  const charterFile = preview?.files.find((file) => file.kind === "charter");

  return (
    <div
      className="automation-overlay"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && busy === null) onClose();
      }}
    >
      <section
        className="automation-modal new-bot-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-bot-title"
      >
        <div className="automation-modal-head">
          <div>
            <span className="eyebrow moss">New isolated bot</span>
            <h2 id="new-bot-title">
              {draft.name.trim() || "New bot"} · {step === "review" ? "Review before create" : "Provision"}
            </h2>
            <span className="muted small">
              {step === "review"
                ? "Confirm to write desired state and per-bot secret files; nothing has been written yet."
                : "One bot, one container, its own charter and per-bot keys."}
            </span>
          </div>
          <button
            className="icon-btn"
            type="button"
            aria-label="Close new bot"
            onClick={onClose}
            disabled={busy !== null}
          >
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <path
                d="M3.5 3.5l9 9m0-9l-9 9"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </div>
        <div className="editor-divider" />

        {step === "edit" ? (
          <form
            className="automation-form new-bot-form"
            onSubmit={(event) => {
              event.preventDefault();
              void previewCreate();
            }}
          >
            {templates.length > 0 && (
              <label className="automation-field">
                <span className="field-label">Start from workload template (optional)</span>
                <select
                  aria-label="Workload template"
                  value={templateName}
                  onChange={(event) => {
                    const selected = event.target.value;
                    setTemplateName(selected);
                    const template = templates.find((entry) => entry.name === selected);
                    if (template !== undefined) {
                      setShowGit(
                        Boolean(
                          template.repo ?? template.forge ?? template.gitHost ?? template.identity,
                        ),
                      );
                      setDraft((current) => applyTemplateToDraft(current, template));
                      setPreview(null);
                      setErrors([]);
                    }
                  }}
                >
                  <option value="">Blank bot (workload-neutral)</option>
                  {templates.map((template) => (
                    <option key={template.name} value={template.name}>
                      {template.name} — {template.description}
                    </option>
                  ))}
                </select>
                <span className="muted small">
                  Templates preset forge/repo fields, charter, capabilities, keys, and MCP servers.
                </span>
              </label>
            )}

            <div className="automation-grid">
              <label className="automation-field">
                <span className="field-label">Bot name</span>
                <input
                  ref={firstFieldRef}
                  aria-label="Bot name"
                  required
                  placeholder="examplebot"
                  value={draft.name}
                  onChange={(event) => updateName(event.target.value)}
                />
                <span className="muted small">Lowercase DNS label; unseen in this fold.</span>
              </label>
              <label className="automation-field">
                <span className="field-label">Purpose</span>
                <input
                  aria-label="Purpose"
                  placeholder="Triage issues and file reproducible findings daily"
                  value={draft.purpose}
                  onChange={(event) => refreshCharter({ purpose: event.target.value })}
                />
              </label>
              <label className="automation-check new-bot-git-toggle">
                <input
                  type="checkbox"
                  aria-label="Uses a git repository or forge"
                  checked={showGit}
                  onChange={(event) => toggleGitIntegration(event.target.checked)}
                />
                <span>Uses a git repository or forge (optional)</span>
              </label>
            </div>

            {showGit && (
              <div className="automation-grid">
                <label className="automation-field">
                  <span className="field-label">Repo (optional)</span>
                  <input
                    aria-label="Repo"
                    placeholder="example/examplebot"
                    value={draft.repo}
                    onChange={(event) => refreshCharter({ repo: event.target.value })}
                  />
                </label>
                <label className="automation-field">
                  <span className="field-label">Forge (optional)</span>
                  <input
                    aria-label="Forge"
                    list="new-bot-forge-options"
                    placeholder="github, forgejo, git…"
                    value={draft.forge}
                    onChange={(event) => refreshCharter({ forge: event.target.value })}
                  />
                  <datalist id="new-bot-forge-options">
                    <option value="github" />
                    <option value="forgejo" />
                    <option value="git" />
                  </datalist>
                </label>
                <label className="automation-field">
                  <span className="field-label">Git host (optional)</span>
                  <input
                    aria-label="Git host"
                    placeholder="git.example.invalid"
                    value={draft.gitHost}
                    onChange={(event) => refreshCharter({ gitHost: event.target.value })}
                  />
                </label>
                <label className="automation-field">
                  <span className="field-label">Identity (optional)</span>
                  <input
                    aria-label="Identity"
                    placeholder="examplebot"
                    value={draft.identity}
                    onChange={(event) => refreshCharter({ identity: event.target.value })}
                  />
                </label>
              </div>
            )}

            <label className="automation-field">
              <span className="field-label">Charter path</span>
              <input
                aria-label="Charter path"
                placeholder={`prompts/${draft.name.trim() || "<bot>"}/SOUL.md`}
                value={draft.charterPath}
                onChange={(event) => update({ charterPath: event.target.value })}
              />
              <span className="muted small">Relative to the fold root; confined to it.</span>
            </label>
            <label className="automation-field">
              <span className="field-label">Charter (SOUL.md)</span>
              <textarea
                aria-label="Charter content"
                rows={10}
                required
                value={draft.charterContent}
                onChange={(event) =>
                  update({ charterContent: event.target.value, charterTouched: true })
                }
              />
            </label>

            <div className="automation-grid">
              <label className="automation-field">
                <span className="field-label">Adapter</span>
                <select
                  aria-label="Adapter"
                  value={draft.adapter}
                  onChange={(event) =>
                    update({
                      adapter: event.target.value,
                      reachability:
                        event.target.value === "orca" && draft.reachability === "none"
                          ? "loopback"
                          : draft.reachability,
                    })
                  }
                >
                  <option value="docker">docker</option>
                  <option value="ssh">ssh</option>
                  <option value="orca">orca</option>
                  <option value="local">local</option>
                </select>
              </label>
              <label className="automation-field">
                <span className="field-label">Placement host</span>
                <input
                  aria-label="Placement host"
                  placeholder="host:worker-1"
                  value={draft.placement}
                  onChange={(event) => update({ placement: event.target.value })}
                />
              </label>
              <label className="automation-field">
                <span className="field-label">Container name</span>
                <input
                  aria-label="Container name"
                  placeholder={`${draft.name.trim() || "<bot>"}-orca`}
                  value={draft.containerName}
                  onChange={(event) =>
                    update({ containerName: event.target.value, containerNameTouched: true })
                  }
                />
              </label>
              <label className="automation-field">
                <span className="field-label">Image recipe</span>
                <input
                  aria-label="Image recipe"
                  placeholder="example-runtime"
                  value={draft.imageRecipe}
                  onChange={(event) => update({ imageRecipe: event.target.value })}
                />
              </label>
              <label className="automation-field">
                <span className="field-label">Shm size</span>
                <input
                  aria-label="Shm size"
                  placeholder="1gb"
                  value={draft.shmSize}
                  onChange={(event) => update({ shmSize: event.target.value })}
                />
              </label>
              <label className="automation-field">
                <span className="field-label">Memory max (optional)</span>
                <input
                  aria-label="Memory max"
                  placeholder="16g"
                  value={draft.memoryMax}
                  onChange={(event) => update({ memoryMax: event.target.value })}
                />
              </label>
              <label className="automation-field">
                <span className="field-label">Own data directory (host)</span>
                <input
                  aria-label="Own data directory"
                  placeholder={`/srv/charterfold/${draft.name.trim() || "<bot>"}/orca-home`}
                  value={draft.dataDir}
                  onChange={(event) =>
                    update({ dataDir: event.target.value, dataDirTouched: true })
                  }
                />
                <span className="muted small">Mounted at /home/node/.orca so the bot keeps its own state.</span>
              </label>
            </div>

            <div className="automation-grid">
              <label className="automation-field">
                <span className="field-label">Reachability</span>
                <select
                  aria-label="Reachability"
                  value={draft.reachability}
                  onChange={(event) =>
                    update({ reachability: event.target.value as NewBotDraft["reachability"] })
                  }
                >
                  <option value="none">No published port</option>
                  <option value="loopback">Loopback (127.0.0.1) / tunnel</option>
                  <option value="lan">Private LAN address</option>
                </select>
              </label>
              {draft.reachability === "lan" && (
                <label className="automation-field">
                  <span className="field-label">Bind address</span>
                  <input
                    aria-label="Bind address"
                    placeholder="192.0.2.10"
                    value={draft.bindAddress}
                    onChange={(event) => update({ bindAddress: event.target.value })}
                  />
                </label>
              )}
              {draft.reachability !== "none" && (
                <label className="automation-field">
                  <span className="field-label">Published port (host = container)</span>
                  <input
                    aria-label="Port"
                    type="number"
                    min={1}
                    max={65535}
                    placeholder="6769"
                    value={draft.port}
                    onChange={(event) => update({ port: event.target.value })}
                  />
                </label>
              )}
            </div>

            <fieldset className="new-bot-keys">
              <legend className="field-label">Runtime capabilities (opt-in)</legend>
              <div className="new-bot-keys-head">
                <p className="muted small">
                  Only the selected capabilities are installed; a bot without them carries no gh or
                  scraping libraries.
                </p>
                <button
                  className="btn ghost small"
                  type="button"
                  onClick={openCapabilityManager}
                >
                  {manageCapabilities ? "Close manager" : "Manage capabilities"}
                </button>
              </div>
              <div className="new-bot-capability-grid">
                {capabilities.map((capability) => (
                  <label
                    key={capability.name}
                    className="automation-check"
                    title={capability.description}
                  >
                    <input
                      type="checkbox"
                      checked={capabilityList(draft.toolProfiles).includes(capability.name)}
                      onChange={() =>
                        update({
                          toolProfiles: toggleCapability(draft.toolProfiles, capability.name),
                        })
                      }
                    />
                    <span>
                      {capability.name}
                      {capability.builtin ? "" : " (custom)"}
                    </span>
                  </label>
                ))}
              </div>
              {capabilities.length === 0 && (
                <p className="muted small">No capabilities available.</p>
              )}
              {manageCapabilities && (
                <div className="new-bot-capability-manager">
                  <p className="muted small">
                    Built-in profiles come from the runtime recipe. Add custom capabilities below
                    with declarative apt/npm/pip package names (no shell).
                  </p>
                  {capabilities
                    .filter((capability) => capability.builtin)
                    .map((capability) => (
                      <div key={capability.name} className="new-bot-capability-builtin">
                        <code>{capability.name}</code> · {capability.description}
                      </div>
                    ))}
                  {capabilityDrafts.map((entry, index) => (
                    <div className="new-bot-mcp-row" key={index}>
                      <div className="new-bot-key-row">
                        <input
                          aria-label={`Custom capability ${index + 1} name`}
                          placeholder="ffmpeg"
                          value={entry.name}
                          onChange={(event) =>
                            updateCapabilityDraft(index, { name: event.target.value })
                          }
                        />
                        <input
                          aria-label={`Custom capability ${index + 1} description`}
                          placeholder="Video/audio tooling"
                          value={entry.description}
                          onChange={(event) =>
                            updateCapabilityDraft(index, { description: event.target.value })
                          }
                        />
                        <button
                          className="btn ghost small"
                          type="button"
                          aria-label={`Remove custom capability ${index + 1}`}
                          onClick={() => removeCapabilityDraft(index)}
                        >
                          Remove
                        </button>
                      </div>
                      <div className="new-bot-key-row">
                        <input
                          aria-label={`Custom capability ${index + 1} apt packages`}
                          placeholder="apt packages (ffmpeg, ...)"
                          value={entry.apt}
                          onChange={(event) =>
                            updateCapabilityDraft(index, { apt: event.target.value })
                          }
                        />
                        <input
                          aria-label={`Custom capability ${index + 1} npm packages`}
                          placeholder="npm packages"
                          value={entry.npm}
                          onChange={(event) =>
                            updateCapabilityDraft(index, { npm: event.target.value })
                          }
                        />
                        <input
                          aria-label={`Custom capability ${index + 1} pip packages`}
                          placeholder="pip packages"
                          value={entry.pip}
                          onChange={(event) =>
                            updateCapabilityDraft(index, { pip: event.target.value })
                          }
                        />
                      </div>
                    </div>
                  ))}
                  {capabilityError !== null && (
                    <div className="alert error" role="alert">
                      {capabilityError}
                    </div>
                  )}
                  {capabilityMessage !== null && (
                    <p className="success small" role="status">
                      {capabilityMessage}
                    </p>
                  )}
                  <div className="automation-actions">
                    <button
                      className="btn ghost small"
                      type="button"
                      onClick={addCapabilityDraft}
                    >
                      Add capability
                    </button>
                    <button
                      className="btn primary small"
                      type="button"
                      onClick={() => void saveCapabilities()}
                      disabled={savingCapabilities}
                    >
                      {savingCapabilities ? "Saving…" : "Save capabilities"}
                    </button>
                  </div>
                </div>
              )}
            </fieldset>

            <div className="automation-grid">
              <label className="automation-field">
                <span className="field-label">Model policy</span>
                <select
                  aria-label="Model policy"
                  value={draft.modelMode}
                  onChange={(event) =>
                    update({ modelMode: event.target.value === "shared" ? "shared" : "explicit" })
                  }
                >
                  <option value="shared" disabled={!hasSharedModel}>
                    shared{hasSharedModel ? ` (${sharedModel ?? "configured"})` : " (unavailable)"}
                  </option>
                  <option value="explicit">explicit exception</option>
                </select>
              </label>
              {draft.modelMode === "explicit" && (
                <>
                  <label className="automation-field">
                    <span className="field-label">Model</span>
                    <input
                      aria-label="Model"
                      list="new-bot-model-options"
                      placeholder="provider/model"
                      value={draft.model}
                      onChange={(event) => update({ model: event.target.value })}
                    />
                    <datalist id="new-bot-model-options">
                      {modelIds.map((id) => (
                        <option key={id} value={id} />
                      ))}
                    </datalist>
                  </label>
                  <label className="automation-field">
                    <span className="field-label">Effort (optional)</span>
                    <input
                      aria-label="Effort"
                      list="new-bot-effort-options"
                      placeholder="high"
                      value={draft.effort}
                      onChange={(event) => update({ effort: event.target.value })}
                    />
                    <datalist id="new-bot-effort-options">
                      {effortIds.map((id) => (
                        <option key={id} value={id} />
                      ))}
                    </datalist>
                  </label>
                </>
              )}
            </div>

            <div className="new-bot-keys">
              <div className="new-bot-keys-head">
                <div>
                  <span className="field-label">Per-bot keys</span>
                  <p className="muted small">
                    Each bot gets its own key files (0600); values are written once and never shown
                    again.
                  </p>
                </div>
                <button className="btn ghost small" type="button" onClick={addSecret}>
                  Add key
                </button>
              </div>
              {draft.secrets.map((secret, index) => (
                <div className="new-bot-key-row" key={index}>
                  <input
                    aria-label={`Secret ${index + 1} name`}
                    placeholder="examplebot-model-key"
                    value={secret.name}
                    onChange={(event) => updateSecret(index, { name: event.target.value })}
                  />
                  <input
                    aria-label={`Secret ${index + 1} value`}
                    type="password"
                    autoComplete="new-password"
                    placeholder="value (optional if staged later)"
                    value={secret.value}
                    onChange={(event) => updateSecret(index, { value: event.target.value })}
                  />
                  <select
                    aria-label={`Secret ${index + 1} usage`}
                    value={secret.usage}
                    onChange={(event) =>
                      updateSecret(index, { usage: event.target.value as SecretUsage })
                    }
                  >
                    {USAGE_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                  {secret.usage === "env" && (
                    <input
                      aria-label={`Secret ${index + 1} env name`}
                      placeholder="OPENROUTER_API_KEY"
                      value={secret.envName}
                      onChange={(event) => updateSecret(index, { envName: event.target.value })}
                    />
                  )}
                  {secret.usage === "wrapper" && (
                    <select
                      aria-label={`Secret ${index + 1} wrapper kind`}
                      value={secret.wrapperKind}
                      onChange={(event) =>
                        updateSecret(index, {
                          wrapperKind: event.target.value as SecretDraft["wrapperKind"],
                        })
                      }
                    >
                      <option value="gh-git">gh-git</option>
                      <option value="gh">gh</option>
                      <option value="git">git</option>
                    </select>
                  )}
                  <button
                    className="btn ghost small"
                    type="button"
                    aria-label={`Remove secret ${index + 1}`}
                    onClick={() => removeSecret(index)}
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>

            <div className="new-bot-keys">
              <div className="new-bot-keys-head">
                <div>
                  <span className="field-label">MCP servers (optional)</span>
                  <p className="muted small">
                    Per-bot MCP servers only; leave empty for no MCP servers. Env lines use
                    KEY=secret:name or KEY=value:text.
                  </p>
                </div>
                <button className="btn ghost small" type="button" onClick={addMcpServer}>
                  Add MCP server
                </button>
              </div>
              {draft.mcpServers.map((server, index) => (
                <div className="new-bot-mcp-row" key={index}>
                  <div className="new-bot-key-row">
                    <input
                      aria-label={`MCP server ${index + 1} name`}
                      placeholder="docs"
                      value={server.name}
                      onChange={(event) => updateMcpServer(index, { name: event.target.value })}
                    />
                    <input
                      aria-label={`MCP server ${index + 1} command`}
                      placeholder="npx"
                      value={server.command}
                      onChange={(event) => updateMcpServer(index, { command: event.target.value })}
                    />
                    <label className="automation-check">
                      <input
                        type="checkbox"
                        checked={server.enabled}
                        onChange={(event) =>
                          updateMcpServer(index, { enabled: event.target.checked })
                        }
                      />
                      <span>enabled</span>
                    </label>
                    <button
                      className="btn ghost small"
                      type="button"
                      aria-label={`Remove MCP server ${index + 1}`}
                      onClick={() => removeMcpServer(index)}
                    >
                      Remove
                    </button>
                  </div>
                  <textarea
                    aria-label={`MCP server ${index + 1} args`}
                    rows={2}
                    placeholder="Arguments, one per line"
                    value={server.argsText}
                    onChange={(event) => updateMcpServer(index, { argsText: event.target.value })}
                  />
                  <textarea
                    aria-label={`MCP server ${index + 1} env`}
                    rows={2}
                    placeholder="SCRAPER_TOKEN=secret:provider-key"
                    value={server.envText}
                    onChange={(event) => updateMcpServer(index, { envText: event.target.value })}
                  />
                </div>
              ))}
            </div>

            {errors.length > 0 && (
              <div className="alert error automation-errors" role="alert">
                {errors.map((message, index) => (
                  <p key={index}>{message}</p>
                ))}
              </div>
            )}

            <div className="automation-actions">
              <button
                className="btn ghost small"
                type="button"
                onClick={onClose}
                disabled={busy !== null}
              >
                Cancel
              </button>
              <button className="btn primary small" type="submit" disabled={busy !== null}>
                {busy === "preview" ? "Preparing preview…" : "Preview bot"}
              </button>
            </div>
          </form>
        ) : (
          <div className="automation-review">
            <div className="automation-summary">
              <div>
                <span className="field-label">Bot</span>
                <strong>{preview?.bot ?? draft.name.trim()}</strong>
              </div>
              <div>
                <span className="field-label">Adapter</span>
                <strong>{draft.adapter}</strong>
              </div>
              <div>
                <span className="field-label">Model</span>
                <strong>
                  {draft.modelMode === "shared"
                    ? `shared (${sharedModel ?? "configured"})`
                    : draft.model.trim()}
                </strong>
              </div>
              <div>
                <span className="field-label">Container</span>
                <strong>{draft.containerName.trim() || `${draft.name.trim()}-orca`}</strong>
              </div>
              <div>
                <span className="field-label">Keys</span>
                <strong>{preview?.summary.secretsToWrite ?? 0} to write</strong>
              </div>
              <div>
                <span className="field-label">Files</span>
                <strong>{preview?.summary.files ?? 0}</strong>
              </div>
            </div>

            {preview !== null && preview.secrets.length > 0 && (
              <div className="new-bot-secret-preview">
                <span className="field-label">Secret sources (values never displayed)</span>
                <ul>
                  {preview.secrets.map((secret) => (
                    <li key={secret.name}>
                      <code>{secret.name}</code> → <code>{secret.source}</code> ·{" "}
                      {secret.willWrite
                        ? `write (sha256 ${secret.sha256?.slice(0, 12) ?? "—"})`
                        : secret.sourceExists
                          ? "existing source kept"
                          : "no value staged (warning)"}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {preview !== null && preview.findings.length > 0 && (
              <div className="alert warning" role="alert">
                {preview.findings.map((finding, index) => (
                  <p key={index}>
                    {finding.severity}: {finding.message}
                  </p>
                ))}
              </div>
            )}

            <p className="muted small">
              Writes the bot spec, charter prompt and per-bot secret files; history records paths
              and hashes only.
            </p>
            <div className="automation-diff-block">
              <span className="field-label">Bot spec · {specFile?.path ?? `bots/${draft.name.trim()}.yaml`}</span>
              <DiffView patch={specFile?.patch ?? null} emptyMessage="No spec preview." />
            </div>
            <div className="automation-diff-block">
              <span className="field-label">Charter · {charterFile?.path ?? "SOUL.md"}</span>
              <DiffView patch={charterFile?.patch ?? null} emptyMessage="No charter preview." />
            </div>

            {errors.length > 0 && (
              <div className="alert error automation-errors" role="alert">
                {errors.map((message, index) => (
                  <p key={index}>{message}</p>
                ))}
              </div>
            )}

            <div className="automation-actions">
              <button
                className="btn ghost small"
                type="button"
                onClick={backToEdit}
                disabled={busy !== null}
              >
                Back to edit
              </button>
              <button
                className="btn ghost small"
                type="button"
                onClick={onClose}
                disabled={busy !== null}
              >
                Cancel
              </button>
              <button
                className="btn primary small"
                type="button"
                onClick={() => void confirmCreate()}
                disabled={busy !== null || preview === null}
              >
                {busy === "create" ? "Provisioning…" : "Confirm provision"}
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}


