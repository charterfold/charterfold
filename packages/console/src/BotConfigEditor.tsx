import { useEffect, useState } from "react";
import {
  MODEL_CREDENTIAL_ENV,
  defaultModelKeyName,
  modelCredentialBinding,
  modelCredentialSecretName,
} from "./aiProvider.ts";
import { apiFetch } from "./api.ts";
import { defaultImageRecipe } from "./botConfigForm.ts";
import type { CapabilityRow, McpPresetRow, SkillRow } from "./LibraryPage.tsx";

interface EditableConfig {
  name: string;
  metadata: {
    repo?: string;
    forge?: string;
    gitHost?: string;
    identity?: string;
    githubIdentity?: string;
  };
  runtime: {
    adapter: string;
    placement?: string;
    botName?: string;
    image?: { recipe: string; override?: { base?: string; tools?: string[] } };
    container?: Record<string, unknown>;
    ports?: unknown[];
    volumes?: unknown[];
    env?: Record<string, string>;
    secrets?: string[];
    secretBindings?: Array<Record<string, unknown>>;
  };
  modelPolicy: "shared" | { model: string; effort?: string };
  mcpServers: Array<{
    name: string;
    enabled: boolean;
    command?: string;
    args: string[];
    env: Array<{ key: string; value?: string; secret?: string }>;
  }>;
  skills: Array<{ name: string; access: "read-only" | "read-write" }>;
  specSha256: string;
}

interface UpdateRequest {
  metadata: EditableConfig["metadata"];
  runtime: EditableConfig["runtime"];
  modelPolicy: EditableConfig["modelPolicy"];
  mcpServers: EditableConfig["mcpServers"];
  skills?: Array<{ name: string; access: "read-only" | "read-write" }>;
  secretValues?: Array<{ name: string; value: string }>;
  expectedSpecSha256?: string;
}

interface PreviewResult {
  ok: boolean;
  preview: true;
  bot: string;
  changed: boolean;
  files: Array<{ path: string; kind: string; changed: boolean; patch: string | null; oldSha256: string | null; newSha256: string }>;
  secrets: Array<{ name: string; source: string; willWrite: boolean; sha256: string | null }>;
  findings: Array<{ code: string; severity: string; message: string }>;
  specSha256: string;
  error?: string;
}

interface BotConfigEditorProps {
  botName: string;
  capabilities: CapabilityRow[];
  mcpPresets: McpPresetRow[];
  skills: SkillRow[];
  modelIds: string[];
  effortIds: string[];
  sharedModel?: string | null;
  onClose: () => void;
  onSaved: () => Promise<void> | void;
}

type Section = "aiProvider" | "identity" | "runtime" | "mcp" | "keys" | "skills";

interface McpModalState {
  originalName: string | null;
  name: string;
  command: string;
  argsText: string;
  envText: string;
}

interface KeyModalState {
  originalName: string | null;
  name: string;
  value: string;
  usage: "none" | "env" | "wrapper" | "ssh";
  envName: string;
  wrapperKind: "gh" | "git" | "gh-git";
}

interface CredentialModalState {
  originalName: string | null;
  name: string;
  value: string;
}

function capabilityBase(ref: string): string {
  const at = ref.indexOf("@");
  return at >= 0 ? ref.slice(0, at) : ref;
}

function parseEnvText(text: string): Array<{ key: string; secret?: string; value?: string }> {
  const result: Array<{ key: string; secret?: string; value?: string }> = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (line === "") continue;
    const eq = line.indexOf("=");
    if (eq <= 0) throw new Error("Env lines must look like KEY=secret:name or KEY=value:text");
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (value.startsWith("secret:")) result.push({ key, secret: value.slice(7).trim() });
    else if (value.startsWith("value:")) result.push({ key, value: value.slice(6).trim() });
    else result.push({ key, value });
  }
  return result;
}

function envToText(env: Array<{ key: string; secret?: string; value?: string }>): string {
  return env
    .map((entry) =>
      entry.secret !== undefined
        ? `${entry.key}=secret:${entry.secret}`
        : `${entry.key}=value:${entry.value ?? ""}`,
    )
    .join("\n");
}

export default function BotConfigEditor({
  botName,
  capabilities,
  mcpPresets,
  skills,
  modelIds,
  effortIds,
  sharedModel = null,
  onClose,
  onSaved,
}: BotConfigEditorProps) {
  const [config, setConfig] = useState<EditableConfig | null>(null);
  const [initialJson, setInitialJson] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [section, setSection] = useState<Section>("aiProvider");
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [step, setStep] = useState<"edit" | "review" | "saved">("edit");
  const [discardOpen, setDiscardOpen] = useState(false);
  const [secretValues, setSecretValues] = useState<Array<{ name: string; value: string }>>([]);
  const [mcpModal, setMcpModal] = useState<McpModalState | null>(null);
  const [keyModal, setKeyModal] = useState<KeyModalState | null>(null);
  const [credentialModal, setCredentialModal] = useState<CredentialModalState | null>(null);
  const [removeCredentialOpen, setRemoveCredentialOpen] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    apiFetch(`/api/bot/config?bot=${encodeURIComponent(botName)}`)
      .then((response) => response.json().then((data) => ({ response, data })))
      .then(({ response, data }) => {
        if (cancelled) return;
        if (!response.ok || !data?.config) {
          throw new Error(data?.error ?? `Failed to load config (${response.status})`);
        }
        const loaded = data.config as EditableConfig;
        setConfig(loaded);
        setInitialJson(JSON.stringify({ metadata: loaded.metadata, runtime: loaded.runtime, modelPolicy: loaded.modelPolicy, mcpServers: loaded.mcpServers, skills: loaded.skills }));
      })
      .catch((caught) => {
        if (!cancelled) setLoadError(caught instanceof Error ? caught.message : String(caught));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [botName]);

  const request: UpdateRequest | null = config
    ? {
        metadata: config.metadata,
        runtime: config.runtime,
        modelPolicy: config.modelPolicy,
        mcpServers: config.mcpServers,
        skills: config.skills,
        ...(secretValues.length > 0 ? { secretValues } : {}),
        expectedSpecSha256: config.specSha256,
      }
    : null;
  const currentJson = config
    ? JSON.stringify({ metadata: config.metadata, runtime: config.runtime, modelPolicy: config.modelPolicy, mcpServers: config.mcpServers, skills: config.skills })
    : "";
  const dirty = config !== null && (currentJson !== initialJson || secretValues.length > 0);
  const credentialName =
    config === null ? null : modelCredentialSecretName(config.runtime);
  const credentialPending =
    credentialName !== null && secretValues.some((entry) => entry.name === credentialName);
  const validationErrors: string[] =
    config !== null &&
    config.modelPolicy !== "shared" &&
    config.modelPolicy.model.trim() === ""
      ? ["Choose an explicit model or use the shared model policy."]
      : [];

  function updateConfig(mutator: (current: EditableConfig) => EditableConfig) {
    setConfig((current) => (current === null ? current : mutator(current)));
    setPreview(null);
    setError(null);
    setMessage(null);
  }

  function tools(): string[] {
    return config?.runtime.image?.override?.tools ?? [];
  }

  function toggleTool(name: string, versioned: boolean, defaultVersion?: string) {
    updateConfig((current) => {
      const existing = current.runtime.image?.override?.tools ?? [];
      const selected = existing.some((ref) => capabilityBase(ref) === name);
      const next = selected
        ? existing.filter((ref) => capabilityBase(ref) !== name)
        : [...existing, versioned && defaultVersion !== undefined ? `${name}@${defaultVersion}` : name];
      return {
        ...current,
        runtime: {
          ...current.runtime,
          image: {
            recipe: defaultImageRecipe(current.runtime),
            override: {
              ...(current.runtime.image?.override ?? {}),
              tools: next,
            },
          },
        },
      };
    });
  }

  function setToolVersion(name: string, version: string) {
    updateConfig((current) => {
      const existing = current.runtime.image?.override?.tools ?? [];
      const ref = version.trim() === "" ? name : `${name}@${version.trim()}`;
      const next = existing.map((entry) => (capabilityBase(entry) === name ? ref : entry));
      return {
        ...current,
        runtime: {
          ...current.runtime,
          image: {
            recipe: defaultImageRecipe(current.runtime),
            override: { ...(current.runtime.image?.override ?? {}), tools: next },
          },
        },
      };
    });
  }

  function toolVersion(name: string): string {
    const ref = tools().find((entry) => capabilityBase(entry) === name);
    if (ref === undefined) return "";
    const at = ref.indexOf("@");
    return at >= 0 ? ref.slice(at + 1) : "";
  }

  function presetState(name: string): "inherit" | "disabled" | "override" {
    const server = config?.mcpServers.find((entry) => entry.name === name);
    if (server === undefined) return "inherit";
    if (!server.enabled) return "disabled";
    return "override";
  }

  function setPresetState(name: string, state: "inherit" | "disabled" | "override") {
    const preset = mcpPresets.find((entry) => entry.name === name);
    if (state === "inherit") {
      updateConfig((current) => ({ ...current, mcpServers: current.mcpServers.filter((entry) => entry.name !== name) }));
      return;
    }
    if (state === "disabled") {
      updateConfig((current) => ({
        ...current,
        mcpServers: [
          ...current.mcpServers.filter((entry) => entry.name !== name),
          { name, enabled: false, args: [], env: [] },
        ],
      }));
      return;
    }
    setModalError(null);
    setMcpModal({
      originalName: name,
      name,
      command: preset?.command ?? "",
      argsText: (preset?.args ?? []).join("\n"),
      envText: envToText(preset?.env ?? []),
    });
  }

  function openNewMcpOverride() {
    setModalError(null);
    setMcpModal({ originalName: null, name: "", command: "", argsText: "", envText: "" });
  }

  function saveMcpModal() {
    if (mcpModal === null) return;
    const name = mcpModal.name.trim();
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) {
      setModalError("Preset name must be a lowercase identifier.");
      return;
    }
    let env: Array<{ key: string; value?: string; secret?: string }>;
    try {
      env = parseEnvText(mcpModal.envText);
    } catch (caught) {
      setModalError(caught instanceof Error ? caught.message : String(caught));
      return;
    }
    const server = {
      name,
      enabled: true,
      command: mcpModal.command.trim(),
      args: mcpModal.argsText.split("\n").map((line) => line.trim()).filter((line) => line.length > 0),
      env,
    };
    updateConfig((current) => ({
      ...current,
      mcpServers: [
        ...current.mcpServers.filter((entry) => entry.name !== name && entry.name !== mcpModal.originalName),
        server,
      ],
    }));
    setMcpModal(null);
    setModalError(null);
  }

  function openKeyModal(existingName?: string) {
    setModalError(null);
    if (existingName !== undefined) {
      const binding = (config?.runtime.secretBindings ?? []).find((entry) => entry.secret === existingName) as
        | Record<string, unknown>
        | undefined;
      const consumer = binding?.consumer;
      setKeyModal({
        originalName: existingName,
        name: existingName,
        value: "",
        usage: consumer === "env-at-startup" ? "env" : consumer === "wrapper" ? "wrapper" : consumer === "ssh-deploy-key" ? "ssh" : "none",
        envName: typeof binding?.envName === "string" ? binding.envName : "",
        wrapperKind:
          binding?.wrapperKind === "gh" || binding?.wrapperKind === "git" ? binding.wrapperKind : "gh-git",
      });
    } else {
      setKeyModal({
        originalName: null,
        name: "",
        value: "",
        usage: "env",
        envName: "",
        wrapperKind: "gh-git",
      });
    }
  }

  function saveKeyModal() {
    if (keyModal === null || config === null) return;
    const name = keyModal.name.trim();
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(name)) {
      setModalError("Key name must be a lowercase identifier.");
      return;
    }
    if (keyModal.value === "") {
      setModalError("A key value is required to add or rotate a key.");
      return;
    }
    const currentSecrets = config.runtime.secrets ?? [];
    const nextSecrets = currentSecrets.includes(name)
      ? currentSecrets
      : [...currentSecrets, name];
    const nextBindings = (config.runtime.secretBindings ?? []).filter(
      (entry) => entry.secret !== name && entry.secret !== keyModal.originalName,
    );
    if (keyModal.usage !== "none") {
      const binding: Record<string, unknown> = {
        secret: name,
        targetDir: "/run/secrets",
        fileName: name,
        readOnly: true,
        consumer:
          keyModal.usage === "env"
            ? "env-at-startup"
            : keyModal.usage === "wrapper"
              ? "wrapper"
              : "ssh-deploy-key",
      };
      if (keyModal.usage === "env") binding.envName = keyModal.envName.trim();
      if (keyModal.usage === "wrapper") binding.wrapperKind = keyModal.wrapperKind;
      nextBindings.push(binding);
    }
    updateConfig((current) => ({
      ...current,
      runtime: { ...current.runtime, secrets: nextSecrets, secretBindings: nextBindings },
    }));
    setSecretValues((current) => [
      ...current.filter((entry) => entry.name !== name && entry.name !== keyModal.originalName),
      { name, value: keyModal.value },
    ]);
    setKeyModal(null);
    setModalError(null);
  }

  function openCredentialModal(existingName: string | null) {
    setModalError(null);
    setCredentialModal({
      originalName: existingName,
      name: existingName ?? defaultModelKeyName(botName),
      value: "",
    });
  }

  function saveCredentialModal() {
    if (credentialModal === null || config === null) return;
    const name = (credentialModal.originalName ?? credentialModal.name).trim();
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(name)) {
      setModalError("Credential name must be a lowercase identifier.");
      return;
    }
    if (credentialModal.originalName === null) {
      const existingModelCredential = modelCredentialSecretName(config.runtime);
      if ((config.runtime.secrets ?? []).includes(name) && existingModelCredential !== name) {
        setModalError(`Key "${name}" already exists; choose another name or rotate it in Keys.`);
        return;
      }
    }
    if (credentialModal.value === "") {
      setModalError("A credential value is required to add or rotate it.");
      return;
    }
    const originalName = credentialModal.originalName;
    updateConfig((current) => {
      const currentSecrets = current.runtime.secrets ?? [];
      const nextSecrets = currentSecrets.includes(name)
        ? currentSecrets
        : [...currentSecrets, name];
      const nextBindings = (current.runtime.secretBindings ?? []).filter(
        (entry) => entry.secret !== name && entry.secret !== originalName,
      );
      nextBindings.push(modelCredentialBinding(name));
      return {
        ...current,
        runtime: { ...current.runtime, secrets: nextSecrets, secretBindings: nextBindings },
      };
    });
    setSecretValues((current) => [
      ...current.filter((entry) => entry.name !== name && entry.name !== originalName),
      { name, value: credentialModal.value },
    ]);
    setCredentialModal(null);
    setModalError(null);
  }

  function removeModelCredential() {
    if (config === null) return;
    const name = modelCredentialSecretName(config.runtime);
    if (name === null) {
      setRemoveCredentialOpen(false);
      return;
    }
    updateConfig((current) => ({
      ...current,
      runtime: {
        ...current.runtime,
        secrets: (current.runtime.secrets ?? []).filter((entry) => entry !== name),
        secretBindings: (current.runtime.secretBindings ?? []).filter(
          (entry) => entry.secret !== name,
        ),
      },
    }));
    setSecretValues((current) => current.filter((entry) => entry.name !== name));
    setRemoveCredentialOpen(false);
  }

  function skillAccess(name: string): "none" | "read-only" | "read-write" {
    return config?.skills.find((entry) => entry.name === name)?.access ?? "none";
  }

  function setSkillAccess(name: string, access: "none" | "read-only" | "read-write") {
    updateConfig((current) => ({
      ...current,
      skills:
        access === "none"
          ? current.skills.filter((entry) => entry.name !== name)
          : [...current.skills.filter((entry) => entry.name !== name), { name, access }],
    }));
  }

  async function runPreview() {
    if (request === null) return;
    if (validationErrors.length > 0) {
      setError(validationErrors[0]);
      return;
    }
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const response = await apiFetch("/api/bot/config/preview", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ bot: botName, ...request }),
      });
      const data = (await response.json().catch(() => null)) as PreviewResult | null;
      if (!response.ok || data === null) {
        throw new Error(data?.error ?? `Preview failed (${response.status})`);
      }
      setPreview(data);
      setStep("review");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function confirmSave() {
    if (request === null) return;
    setBusy(true);
    setError(null);
    try {
      const response = await apiFetch("/api/bot/config", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirm: true, bot: botName, ...request }),
      });
      const data = (await response.json().catch(() => null)) as
        | { ok?: boolean; changed?: boolean; backup?: string; error?: string }
        | null;
      if (!response.ok || data === null) {
        throw new Error(data?.error ?? `Save failed (${response.status})`);
      }
      setSecretValues([]);
      setMessage(
        data.changed
          ? `Config saved${data.backup ? ` · backup ${data.backup}` : ""}`
          : "No configuration changes.",
      );
      setStep("saved");
      await onSaved();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  function requestClose() {
    if (step === "edit" && dirty) {
      setDiscardOpen(true);
      return;
    }
    onClose();
  }

  const sections: Array<[Section, string]> = [
    ["aiProvider", "AI provider"],
    ["identity", "Identity"],
    ["runtime", "Runtime"],
    ["mcp", "MCP presets"],
    ["keys", "Keys"],
    ["skills", "Skills"],
  ];

  return (
    <div className="automation-overlay" role="presentation">
      <section className="automation-modal bot-config-modal" role="dialog" aria-modal="true">
        <div className="automation-modal-head">
          <div>
            <span className="eyebrow moss">Edit config · {botName}</span>
            <h2>Bot configuration</h2>
            <span className="muted small">
              Edit desired state with a reviewed diff. Secrets stay write-only and history stores hashes only.
            </span>
          </div>
          <button type="button" className="icon-btn" aria-label="Close config editor" onClick={requestClose} disabled={busy}>
            ×
          </button>
        </div>
        <div className="editor-divider" />

        {loading && (
          <div className="bot-config-loading">
            <strong>Loading bot config…</strong>
            <p className="muted small">Reading desired state and library grants.</p>
            <div className="library-empty"><span className="muted small">Loading skeletons…</span></div>
          </div>
        )}
        {loadError !== null && (
          <div className="alert error" role="alert">
            {loadError}
          </div>
        )}

        {!loading && loadError === null && config !== null && step === "edit" && (
          <div className="bot-config-body">
            <nav className="bot-config-nav" aria-label="Config sections">
              {sections.map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  className={section === id ? "active" : ""}
                  onClick={() => setSection(id)}
                >
                  {label}
                </button>
              ))}
            </nav>
            <div className="bot-config-form">
              {error !== null && <div className="alert error" role="alert">{error}</div>}
              {message !== null && <p className="success small" role="status">{message}</p>}
              {validationErrors.length > 0 && (
                <div className="alert error" role="alert">
                  {validationErrors.map((validationError, index) => (
                    <p key={index}>{validationError}</p>
                  ))}
                </div>
              )}

              {section === "aiProvider" && (
                <div className="bot-config-section">
                  <h3>AI provider</h3>
                  <p className="muted small">
                    Model policy and the model credential for this bot. Credential values are
                    write-only.
                  </p>
                  <div className="ai-provider-panel" role="group" aria-label="AI provider">
                    <div className="ai-provider-grid">
                      <label className="automation-field">
                        <span className="field-label">Model policy</span>
                        <select
                          aria-label="Model policy mode"
                          value={config.modelPolicy === "shared" ? "shared" : "explicit"}
                          onChange={(event) =>
                            updateConfig((current) => ({
                              ...current,
                              modelPolicy:
                                event.target.value === "shared"
                                  ? "shared"
                                  : {
                                      model: modelIds[0] ?? "",
                                      ...(effortIds[0] ? { effort: effortIds[0] } : {}),
                                    },
                            }))
                          }
                        >
                          <option value="shared">
                            shared{sharedModel ? ` (${sharedModel})` : ""}
                          </option>
                          <option value="explicit">explicit exception</option>
                        </select>
                      </label>
                      <label className="automation-field">
                        <span className="field-label">Model</span>
                        <input
                          aria-label="Model"
                          list="bot-config-models"
                          placeholder="provider/model"
                          disabled={config.modelPolicy === "shared"}
                          value={
                            config.modelPolicy === "shared"
                              ? (sharedModel ?? "shared model")
                              : config.modelPolicy.model
                          }
                          onChange={(event) =>
                            updateConfig((current) => ({
                              ...current,
                              modelPolicy:
                                current.modelPolicy === "shared"
                                  ? { model: event.target.value }
                                  : { ...current.modelPolicy, model: event.target.value },
                            }))
                          }
                        />
                        <datalist id="bot-config-models">
                          {modelIds.map((id) => (
                            <option key={id} value={id} />
                          ))}
                        </datalist>
                      </label>
                      {config.modelPolicy !== "shared" && (
                        <label className="automation-field">
                          <span className="field-label">Effort (optional)</span>
                          <input
                            aria-label="Effort"
                            list="bot-config-efforts"
                            placeholder="high"
                            value={config.modelPolicy.effort ?? ""}
                            onChange={(event) =>
                              updateConfig((current) => ({
                                ...current,
                                modelPolicy:
                                  current.modelPolicy === "shared"
                                    ? "shared"
                                    : {
                                        model: current.modelPolicy.model,
                                        ...(event.target.value.trim() !== ""
                                          ? { effort: event.target.value.trim() }
                                          : {}),
                                      },
                              }))
                            }
                          />
                          <datalist id="bot-config-efforts">
                            {effortIds.map((id) => (
                              <option key={id} value={id} />
                            ))}
                          </datalist>
                        </label>
                      )}
                    </div>
                    <div className="automation-field">
                      <span className="field-label">
                        Model credential · {MODEL_CREDENTIAL_ENV}
                      </span>
                      {credentialName !== null ? (
                        <>
                          <div className="ai-provider-credential-row">
                            <span>
                              <strong>{credentialName}</strong>
                              <span className="muted small">
                                {" "}
                                → {MODEL_CREDENTIAL_ENV} · value write-only
                                {credentialPending ? " · pending write" : ""}
                              </span>
                            </span>
                            <span className="ai-provider-actions">
                              <span
                                className={`pill ${credentialPending ? "ok-pill" : "moss-pill"}`}
                              >
                                {credentialPending ? "staged" : "present"}
                              </span>
                              <button
                                type="button"
                                className="link-btn"
                                onClick={() => openCredentialModal(credentialName)}
                              >
                                Rotate…
                              </button>
                              <button
                                type="button"
                                className="link-btn danger"
                                onClick={() => setRemoveCredentialOpen(true)}
                              >
                                Remove
                              </button>
                            </span>
                          </div>
                          <span className="muted small">
                            Stored as a 0600 file under &lt;secretsDir&gt;/bots/{botName}/.
                            Rotation is write-only; runtime stays until apply.
                          </span>
                        </>
                      ) : (
                        <>
                          <div className="ai-provider-credential-row">
                            <span className="muted small">No model credential declared</span>
                            <button
                              type="button"
                              className="link-btn"
                              onClick={() => openCredentialModal(null)}
                            >
                              + Add credential
                            </button>
                          </div>
                          <div className="ai-provider-warning" role="note">
                            Adding writes {defaultModelKeyName(botName)} and binds{" "}
                            {MODEL_CREDENTIAL_ENV} for this bot. Preview warns until the credential
                            is present.
                          </div>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {section === "identity" && (
                <div className="bot-config-section">
                  <h3>Identity</h3>
                  <label className="automation-check">
                    <input
                      type="checkbox"
                      checked={Boolean(config.metadata.repo || config.metadata.forge || config.metadata.gitHost || config.metadata.identity)}
                      onChange={(event) =>
                        updateConfig((current) => ({
                          ...current,
                          metadata: event.target.checked
                            ? { ...current.metadata, repo: current.metadata.repo ?? "" }
                            : {},
                        }))
                      }
                    />
                    <span>Uses a git repository or forge</span>
                  </label>
                  {(config.metadata.repo !== undefined ||
                    config.metadata.forge !== undefined ||
                    config.metadata.gitHost !== undefined ||
                    config.metadata.identity !== undefined) && (
                    <div className="library-editor-grid">
                      {(["repo", "forge", "gitHost", "identity"] as const).map((field) => (
                        <label key={field} className="automation-field">
                          <span className="field-label">{field}</span>
                          <input
                            aria-label={`Metadata ${field}`}
                            value={config.metadata[field] ?? ""}
                            onChange={(event) =>
                              updateConfig((current) => ({
                                ...current,
                                metadata: { ...current.metadata, [field]: event.target.value },
                              }))
                            }
                          />
                        </label>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {section === "runtime" && (
                <div className="bot-config-section">
                  <h3>Runtime & capabilities</h3>
                  <div className="library-editor-grid">
                    <label className="automation-field">
                      <span className="field-label">Adapter</span>
                      <input
                        aria-label="Adapter"
                        value={config.runtime.adapter}
                        onChange={(event) =>
                          updateConfig((current) => ({
                            ...current,
                            runtime: { ...current.runtime, adapter: event.target.value },
                          }))
                        }
                      />
                    </label>
                    <label className="automation-field">
                      <span className="field-label">Placement</span>
                      <input
                        aria-label="Placement"
                        value={config.runtime.placement ?? ""}
                        onChange={(event) =>
                          updateConfig((current) => ({
                            ...current,
                            runtime: { ...current.runtime, placement: event.target.value },
                          }))
                        }
                      />
                    </label>
                  </div>
                  <span className="field-label">Capabilities (opt-in)</span>
                  <div className="new-bot-capability-grid">
                    {capabilities.map((capability) => {
                      const selected = tools().some((ref) => capabilityBase(ref) === capability.name);
                      return (
                        <div key={capability.name} className="new-bot-capability-item">
                          <label className="automation-check">
                            <input
                              type="checkbox"
                              checked={selected}
                              onChange={() =>
                                toggleTool(capability.name, capability.versioned === true, capability.defaultVersion)
                              }
                            />
                            <span>{capability.name}</span>
                          </label>
                          {capability.versioned && selected && (
                            <input
                              aria-label={`${capability.name} version`}
                              className="new-bot-version-input"
                              value={toolVersion(capability.name)}
                              placeholder={capability.defaultVersion}
                              onChange={(event) => setToolVersion(capability.name, event.target.value)}
                            />
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {section === "mcp" && (
                <div className="bot-config-section">
                  <div className="bot-config-section-head">
                    <h3>MCP presets</h3>
                    <button type="button" className="btn ghost small" onClick={openNewMcpOverride}>
                      + Add override
                    </button>
                  </div>
                  <p className="muted small">Inherit from Library, disable for this bot, or override per bot.</p>
                  {mcpPresets.map((preset) => (
                    <div key={preset.name} className="bot-config-row">
                      <strong>{preset.name}</strong>
                      <select
                        aria-label={`${preset.name} mode`}
                        value={presetState(preset.name)}
                        onChange={(event) =>
                          setPresetState(preset.name, event.target.value as "inherit" | "disabled" | "override")
                        }
                      >
                        <option value="inherit">Inherit</option>
                        <option value="disabled">Disabled</option>
                        <option value="override">Override…</option>
                      </select>
                    </div>
                  ))}
                  {config.mcpServers
                    .filter((server) => !mcpPresets.some((preset) => preset.name === server.name))
                    .map((server) => (
                      <div key={server.name} className="bot-config-row">
                        <strong>{server.name}</strong>
                        <span className="muted small">{server.command ?? "—"}</span>
                        <button
                          type="button"
                          className="link-btn danger"
                          onClick={() =>
                            updateConfig((current) => ({
                              ...current,
                              mcpServers: current.mcpServers.filter((entry) => entry.name !== server.name),
                            }))
                          }
                        >
                          Remove
                        </button>
                      </div>
                    ))}
                </div>
              )}

              {section === "keys" && (
                <div className="bot-config-section">
                  <div className="bot-config-section-head">
                    <h3>Keys</h3>
                    <button type="button" className="btn ghost small" onClick={() => openKeyModal()}>
                      + Add key
                    </button>
                  </div>
                  <p className="muted small">
                    Other keys stay here — the model credential is configured under AI provider.
                    Values are write-only; existing keys can be rotated without showing the old
                    value.
                  </p>
                  {(config.runtime.secrets ?? []).filter((name) => name !== credentialName).length === 0 && (
                    <p className="muted small">No other per-bot keys declared.</p>
                  )}
                  {(config.runtime.secrets ?? [])
                    .filter((name) => name !== credentialName)
                    .map((name) => {
                      const pending = secretValues.find((entry) => entry.name === name);
                      const binding = (config.runtime.secretBindings ?? []).find((entry) => entry.secret === name);
                      return (
                        <div key={name} className="bot-config-row">
                          <span>
                            <strong>{name}</strong>
                            <span className="muted small">
                              {" "}
                              · {binding ? `${String(binding.consumer)}${binding.envName ? ` (${String(binding.envName)})` : ""}` : "no binding"}
                              {pending ? " · pending write" : ""}
                            </span>
                          </span>
                          <span className="library-actions">
                            <button type="button" className="link-btn" onClick={() => openKeyModal(name)}>
                              Rotate…
                            </button>
                            <button
                              type="button"
                              className="link-btn danger"
                              onClick={() =>
                                updateConfig((current) => ({
                                  ...current,
                                  runtime: {
                                    ...current.runtime,
                                    secrets: (current.runtime.secrets ?? []).filter((entry) => entry !== name),
                                    secretBindings: (current.runtime.secretBindings ?? []).filter((entry) => entry.secret !== name),
                                  },
                                }))
                              }
                            >
                              Remove
                            </button>
                          </span>
                        </div>
                      );
                    })}
                </div>
              )}

              {section === "skills" && (
                <div className="bot-config-section">
                  <h3>Shared skills</h3>
                  <p className="muted small">Opt in per skill. Read-only unless read-write is explicit.</p>
                  {skills.length === 0 && <p className="muted small">No shared skills in the library.</p>}
                  {skills.map((skill) => (
                    <div key={skill.name} className="bot-config-row">
                      <label className="automation-check">
                        <input
                          type="checkbox"
                          checked={skillAccess(skill.name) !== "none"}
                          onChange={(event) =>
                            setSkillAccess(skill.name, event.target.checked ? "read-only" : "none")
                          }
                        />
                        <span>{skill.name}</span>
                      </label>
                      <select
                        aria-label={`${skill.name} access`}
                        disabled={skillAccess(skill.name) === "none"}
                        value={skillAccess(skill.name) === "none" ? "read-only" : skillAccess(skill.name)}
                        onChange={(event) =>
                          setSkillAccess(skill.name, event.target.value as "read-only" | "read-write")
                        }
                      >
                        <option value="read-only">Read-only</option>
                        <option value="read-write">Read-write</option>
                      </select>
                    </div>
                  ))}
                </div>
              )}

            </div>
          </div>
        )}

        {!loading && config !== null && step === "review" && preview !== null && (
          <div className="bot-config-review">
            <h3>Review before saving</h3>
            <p className="muted small">
              {preview.changed
                ? "Desired-state files will be written atomically after backup. Nothing has been written yet."
                : "No configuration changes."}
            </p>
            {error !== null && <div className="alert error" role="alert">{error}</div>}
            {preview.findings.map((finding, index) => (
              <p key={index} className="muted small">{finding.severity}: {finding.message}</p>
            ))}
            {preview.files.map((file) => (
              <div key={file.path} className="config-diff-block">
                <strong>{file.path}</strong>{" "}
                <span className="muted small">{file.changed ? "changed" : "unchanged"}</span>
                {file.patch !== null && <pre className="config-diff">{file.patch}</pre>}
              </div>
            ))}
            {preview.secrets.length > 0 && (
              <div className="config-diff-block">
                <strong>Secret sources</strong>
                <ul className="muted small">
                  {preview.secrets.map((secret) => (
                    <li key={secret.name}>
                      {secret.name} → {secret.source} · {secret.willWrite ? `write (sha256 ${secret.sha256?.slice(0, 12) ?? "—"})` : "unchanged"}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        {step === "saved" && (
          <div className="bot-config-saved">
            <h3>Saved</h3>
            <p className="success" role="status">{message ?? "Config saved."}</p>
            <p className="muted small">Bot detail reflects desired state; apply from Review to reconcile runtime.</p>
          </div>
        )}

        {!loading && config !== null && (
          <div className="bot-config-footer">
            <span className="muted small">
              {step === "review" ? "Review before writing" : step === "saved" ? "Done" : dirty ? "Unsaved changes" : "No unsaved changes"}
            </span>
            <div className="automation-actions">
              {step === "edit" && (
                <>
                  <button type="button" className="btn ghost small" onClick={requestClose} disabled={busy}>
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn primary small"
                    onClick={() => void runPreview()}
                    disabled={busy || config === null || validationErrors.length > 0}
                  >
                    {busy ? "Preparing…" : "Review changes"}
                  </button>
                </>
              )}
              {step === "review" && (
                <>
                  <button type="button" className="btn ghost small" onClick={() => setStep("edit")} disabled={busy}>
                    Back
                  </button>
                  <button type="button" className="btn primary small" onClick={() => void confirmSave()} disabled={busy || preview === null || !preview.changed}>
                    {busy ? "Saving…" : "Save config"}
                  </button>
                </>
              )}
              {step === "saved" && (
                <button type="button" className="btn primary small" onClick={onClose}>
                  Done
                </button>
              )}
            </div>
          </div>
        )}

        {mcpModal !== null && (
          <div className="automation-overlay" role="presentation">
            <section className="automation-modal skills-modal" role="dialog" aria-modal="true">
              <div className="automation-modal-head">
                <div>
                  <span className="eyebrow">{mcpModal.originalName ? "MCP preset" : "Per-bot MCP server"}</span>
                  <h2>{mcpModal.originalName ? `Override ${mcpModal.originalName}` : "Add MCP server"}</h2>
                  <span className="muted small">Override the library preset for this bot only.</span>
                </div>
                <button type="button" className="icon-btn" onClick={() => setMcpModal(null)}>×</button>
              </div>
              <div className="library-editor">
                <label className="automation-field">
                  <span className="field-label">Name</span>
                  <input
                    aria-label="MCP preset name"
                    value={mcpModal.name}
                    disabled={mcpModal.originalName !== null}
                    onChange={(event) => setMcpModal({ ...mcpModal, name: event.target.value })}
                  />
                </label>
                <label className="automation-field">
                  <span className="field-label">Command</span>
                  <input
                    aria-label="MCP command"
                    value={mcpModal.command}
                    onChange={(event) => setMcpModal({ ...mcpModal, command: event.target.value })}
                  />
                </label>
                <label className="automation-field">
                  <span className="field-label">Arguments (one per line)</span>
                  <textarea
                    aria-label="MCP args"
                    rows={2}
                    value={mcpModal.argsText}
                    onChange={(event) => setMcpModal({ ...mcpModal, argsText: event.target.value })}
                  />
                </label>
                <label className="automation-field">
                  <span className="field-label">Env (KEY=secret:name or KEY=value:text)</span>
                  <textarea
                    aria-label="MCP env"
                    rows={2}
                    value={mcpModal.envText}
                    onChange={(event) => setMcpModal({ ...mcpModal, envText: event.target.value })}
                  />
                </label>
                <p className="muted small">Secret placeholders are filled on the bot, never stored in the preset.</p>
                {modalError !== null && <div className="alert error" role="alert">{modalError}</div>}
                <div className="automation-actions">
                  <button type="button" className="btn ghost small" onClick={() => setMcpModal(null)}>Cancel</button>
                  <button type="button" className="btn primary small" onClick={saveMcpModal}>Save override</button>
                </div>
              </div>
            </section>
          </div>
        )}

        {keyModal !== null && (
          <div className="automation-overlay" role="presentation">
            <section className="automation-modal skills-modal" role="dialog" aria-modal="true">
              <div className="automation-modal-head">
                <div>
                  <span className="eyebrow">Per-bot key</span>
                  <h2>{keyModal.originalName ? "Rotate key" : "Add key"}</h2>
                  <span className="muted small">Values are write-only and never shown again.</span>
                </div>
                <button type="button" className="icon-btn" onClick={() => setKeyModal(null)}>×</button>
              </div>
              <div className="library-editor">
                <label className="automation-field">
                  <span className="field-label">Secret name</span>
                  <input
                    aria-label="Secret name"
                    value={keyModal.name}
                    disabled={keyModal.originalName !== null}
                    onChange={(event) => setKeyModal({ ...keyModal, name: event.target.value })}
                  />
                </label>
                <label className="automation-field">
                  <span className="field-label">New value</span>
                  <input
                    aria-label="Secret value"
                    type="password"
                    autoComplete="new-password"
                    value={keyModal.value}
                    onChange={(event) => setKeyModal({ ...keyModal, value: event.target.value })}
                  />
                  <span className="muted small">
                    Written as a 0600 file under &lt;secretsDir&gt;/bots/{botName}/. Never backed up or logged.
                  </span>
                </label>
                <label className="automation-field">
                  <span className="field-label">Binding</span>
                  <select
                    aria-label="Key binding"
                    value={keyModal.usage}
                    onChange={(event) => setKeyModal({ ...keyModal, usage: event.target.value as KeyModalState["usage"] })}
                  >
                    <option value="none">No binding</option>
                    <option value="env">Environment at startup</option>
                    <option value="wrapper">Git/gh wrapper</option>
                    <option value="ssh">SSH deploy key</option>
                  </select>
                </label>
                {keyModal.usage === "env" && (
                  <label className="automation-field">
                    <span className="field-label">Environment variable</span>
                    <input
                      aria-label="Environment variable name"
                      placeholder="API_TOKEN"
                      value={keyModal.envName}
                      onChange={(event) => setKeyModal({ ...keyModal, envName: event.target.value })}
                    />
                  </label>
                )}
                {keyModal.usage === "wrapper" && (
                  <label className="automation-field">
                    <span className="field-label">Wrapper kind</span>
                    <select
                      aria-label="Wrapper kind"
                      value={keyModal.wrapperKind}
                      onChange={(event) =>
                        setKeyModal({ ...keyModal, wrapperKind: event.target.value as KeyModalState["wrapperKind"] })
                      }
                    >
                      <option value="gh-git">gh-git</option>
                      <option value="gh">gh</option>
                      <option value="git">git</option>
                    </select>
                  </label>
                )}
                <p className="muted small">
                  Rotation updates the desired secret source and plan emits write-secret update. Existing runtime stays until apply.
                </p>
                {modalError !== null && <div className="alert error" role="alert">{modalError}</div>}
                <div className="automation-actions">
                  <button type="button" className="btn ghost small" onClick={() => setKeyModal(null)}>Cancel</button>
                  <button type="button" className="btn primary small" onClick={saveKeyModal}>Save key</button>
                </div>
              </div>
            </section>
          </div>
        )}

        {credentialModal !== null && (
          <div className="automation-overlay" role="presentation">
            <section className="automation-modal skills-modal" role="dialog" aria-modal="true">
              <div className="automation-modal-head">
                <div>
                  <span className="eyebrow">AI provider credential · {botName}</span>
                  <h2>
                    {credentialModal.originalName ? "Rotate model credential" : "Add model credential"}
                  </h2>
                  <span className="muted small">Values are write-only and never shown again.</span>
                </div>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="Close credential modal"
                  onClick={() => setCredentialModal(null)}
                >
                  ×
                </button>
              </div>
              <div className="library-editor">
                <label className="automation-field">
                  <span className="field-label">Secret</span>
                  <input
                    aria-label="Credential secret name"
                    value={credentialModal.name}
                    disabled={credentialModal.originalName !== null}
                    onChange={(event) =>
                      setCredentialModal({ ...credentialModal, name: event.target.value })
                    }
                  />
                </label>
                <label className="automation-field">
                  <span className="field-label">Binding</span>
                  <input
                    aria-label="Credential binding"
                    value={`env-at-startup · ${MODEL_CREDENTIAL_ENV}`}
                    readOnly
                    disabled
                  />
                </label>
                <label className="automation-field">
                  <span className="field-label">New value</span>
                  <input
                    aria-label="Model credential value"
                    type="password"
                    autoComplete="new-password"
                    value={credentialModal.value}
                    onChange={(event) =>
                      setCredentialModal({ ...credentialModal, value: event.target.value })
                    }
                  />
                  <span className="muted small">
                    Written as a 0600 file under &lt;secretsDir&gt;/bots/{botName}/. Never backed up
                    or logged.
                  </span>
                </label>
                <p className="muted small">
                  Rotation updates the desired secret source and plan emits write-secret update.
                  Existing runtime stays until apply.
                </p>
                {modalError !== null && (
                  <div className="alert error" role="alert">
                    {modalError}
                  </div>
                )}
                <div className="automation-actions">
                  <button
                    type="button"
                    className="btn ghost small"
                    onClick={() => setCredentialModal(null)}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn primary small"
                    onClick={saveCredentialModal}
                  >
                    Save key
                  </button>
                </div>
              </div>
            </section>
          </div>
        )}

        {removeCredentialOpen && credentialName !== null && (
          <div className="automation-overlay" role="presentation">
            <section className="automation-modal skills-modal" role="dialog" aria-modal="true">
              <div className="automation-modal-head">
                <div>
                  <span className="eyebrow danger-eyebrow">Confirm · AI provider credential</span>
                  <h2>Remove model credential?</h2>
                  <span className="muted small">
                    The bot keeps its model policy but has no {MODEL_CREDENTIAL_ENV} binding.
                    Other keys are unchanged. You can add the credential again later.
                  </span>
                </div>
              </div>
              <div className="automation-actions">
                <button
                  type="button"
                  className="btn ghost small"
                  onClick={() => setRemoveCredentialOpen(false)}
                >
                  Keep credential
                </button>
                <button
                  type="button"
                  className="btn primary small danger-btn"
                  onClick={removeModelCredential}
                >
                  Remove credential
                </button>
              </div>
            </section>
          </div>
        )}

        {discardOpen && (
          <div className="automation-overlay" role="presentation">
            <section className="automation-modal skills-modal" role="dialog" aria-modal="true">
              <div className="automation-modal-head">
                <div>
                  <span className="eyebrow danger-eyebrow">Confirm</span>
                  <h2>Discard unsaved config changes?</h2>
                  <span className="muted small">Leaving now discards those edits.</span>
                </div>
              </div>
              <div className="automation-actions">
                <button type="button" className="btn ghost small" onClick={() => setDiscardOpen(false)}>
                  Keep editing
                </button>
                <button
                  type="button"
                  className="btn primary small danger-btn"
                  onClick={() => {
                    setDiscardOpen(false);
                    onClose();
                  }}
                >
                  Discard changes
                </button>
              </div>
            </section>
          </div>
        )}
      </section>
    </div>
  );
}
