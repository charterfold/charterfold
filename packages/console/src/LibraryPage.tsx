import { useState } from "react";
import { apiFetch } from "./api.ts";
import type { CapabilityView } from "./newBotForm.ts";

export interface CapabilityRow extends CapabilityView {
  usedBy?: number;
  usedBots?: string[];
}

export interface McpPresetRow {
  name: string;
  enabled: boolean;
  command?: string;
  args: string[];
  env: Array<{ key: string; value?: string; secret?: string }>;
  usedBy?: number;
  usedBots?: string[];
}

export interface SkillGrantRow {
  bot: string;
  access: "read-only" | "read-write";
}

export interface SkillRow {
  name: string;
  description: string;
  path: string;
  content?: string;
  grants: SkillGrantRow[];
}

interface SkillModalState {
  mode: "add" | "edit";
  originalName: string | null;
  name: string;
  description: string;
  path: string;
  content: string;
}

interface GrantDraft {
  bot: string;
  access: "none" | "read-only" | "read-write";
}

interface LibraryPageProps {
  capabilities: CapabilityRow[];
  presets: McpPresetRow[];
  skills: SkillRow[];
  bots: string[];
  onReload: () => Promise<void>;
}

interface CapabilityDraft {
  originalName: string | null;
  name: string;
  description: string;
  apt: string;
  npm: string;
  pip: string;
}

interface PresetDraft {
  originalName: string | null;
  name: string;
  command: string;
  argsText: string;
  envText: string;
  enabled: boolean;
}

function splitPackages(text: string): string[] {
  return text
    .split(/[,\s]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function capabilityToDraft(capability: CapabilityRow): CapabilityDraft {
  return {
    originalName: capability.name,
    name: capability.name,
    description: capability.description,
    apt: (capability.install?.apt ?? []).join(", "),
    npm: (capability.install?.npm ?? []).join(", "),
    pip: (capability.install?.pip ?? []).join(", "),
  };
}

function emptyCapabilityDraft(): CapabilityDraft {
  return { originalName: null, name: "", description: "", apt: "", npm: "", pip: "" };
}

function capabilityDraftToPayload(draft: CapabilityDraft): {
  name: string;
  description?: string;
  install?: { apt?: string[]; npm?: string[]; pip?: string[] };
} {
  const install: { apt?: string[]; npm?: string[]; pip?: string[] } = {};
  const apt = splitPackages(draft.apt);
  const npm = splitPackages(draft.npm);
  const pip = splitPackages(draft.pip);
  if (apt.length > 0) install.apt = apt;
  if (npm.length > 0) install.npm = npm;
  if (pip.length > 0) install.pip = pip;
  return {
    name: draft.name.trim(),
    ...(draft.description.trim() !== "" ? { description: draft.description.trim() } : {}),
    ...(Object.keys(install).length > 0 ? { install } : {}),
  };
}

function presetToDraft(preset: McpPresetRow): PresetDraft {
  return {
    originalName: preset.name,
    name: preset.name,
    command: preset.command ?? "",
    argsText: preset.args.join("\n"),
    envText: preset.env
      .map((entry) =>
        entry.secret !== undefined
          ? `${entry.key}=secret:${entry.secret}`
          : `${entry.key}=value:${entry.value ?? ""}`,
      )
      .join("\n"),
    enabled: preset.enabled,
  };
}

function emptyPresetDraft(): PresetDraft {
  return { originalName: null, name: "", command: "", argsText: "", envText: "", enabled: true };
}

function parseEnvText(text: string): Array<{ key: string; secret?: string; value?: string }> {
  const result: Array<{ key: string; secret?: string; value?: string }> = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (line === "") continue;
    const eq = line.indexOf("=");
    if (eq <= 0) throw new Error(`Env line must look like KEY=secret:name or KEY=value:text: ${line}`);
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (value.startsWith("secret:")) result.push({ key, secret: value.slice(7).trim() });
    else if (value.startsWith("value:")) result.push({ key, value: value.slice(6).trim() });
    else result.push({ key, value });
  }
  return result;
}

function presetDraftToPayload(draft: PresetDraft): McpPresetRow {
  return {
    name: draft.name.trim(),
    enabled: draft.enabled,
    command: draft.command.trim(),
    args: draft.argsText
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0),
    env: parseEnvText(draft.envText),
  };
}

function capabilityInstallSummary(capability: CapabilityRow): string {
  if (capability.builtin) {
    return capability.versioned
      ? `Built-in profile · version option (default ${capability.defaultVersion ?? "latest"})`
      : "Built-in profile";
  }
  const install = capability.install;
  if (install === undefined) return "Declared";
  const parts: string[] = [];
  if (install.apt && install.apt.length > 0) parts.push(`apt: ${install.apt.join(", ")}`);
  if (install.npm && install.npm.length > 0) parts.push(`npm: ${install.npm.join(", ")}`);
  if (install.pip && install.pip.length > 0) parts.push(`pip: ${install.pip.join(", ")}`);
  return parts.join(" · ") || "Declared";
}

function presetSecretSummary(preset: McpPresetRow): Array<{ key: string; secret: string }> {
  return preset.env
    .filter((entry): entry is { key: string; secret: string } => entry.secret !== undefined)
    .map((entry) => ({ key: entry.key, secret: entry.secret }));
}

export default function LibraryPage({
  capabilities,
  presets,
  skills,
  bots,
  onReload,
}: LibraryPageProps) {
  const [tab, setTab] = useState<"cli" | "mcp" | "skills">("cli");
  const [search, setSearch] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [capabilityDraft, setCapabilityDraft] = useState<CapabilityDraft | null>(null);
  const [presetDraft, setPresetDraft] = useState<PresetDraft | null>(null);
  const [skillModal, setSkillModal] = useState<SkillModalState | null>(null);
  const [skillModalError, setSkillModalError] = useState<string | null>(null);
  const [grantSkill, setGrantSkill] = useState<SkillRow | null>(null);
  const [grantDrafts, setGrantDrafts] = useState<GrantDraft[]>([]);
  const [removeSkill, setRemoveSkill] = useState<SkillRow | null>(null);
  const [selectedSkill, setSelectedSkill] = useState<string>(skills[0]?.name ?? "");

  const query = search.trim().toLowerCase();
  const customCapabilities = capabilities.filter((entry) => !entry.builtin);
  const filteredCapabilities = capabilities.filter(
    (entry) =>
      query === "" ||
      entry.name.toLowerCase().includes(query) ||
      entry.description.toLowerCase().includes(query),
  );
  const filteredPresets = presets.filter(
    (entry) =>
      query === "" ||
      entry.name.toLowerCase().includes(query) ||
      (entry.command ?? "").toLowerCase().includes(query),
  );

  function resetMessages() {
    setError(null);
    setMessage(null);
  }

  async function saveCapabilities(nextCustom: ReturnType<typeof capabilityDraftToPayload>[]) {
    setBusy(true);
    resetMessages();
    try {
      const response = await apiFetch("/api/capabilities", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirm: true, capabilities: nextCustom }),
      });
      const data = (await response.json().catch(() => null)) as
        | { ok?: boolean; changed?: boolean; error?: string }
        | null;
      if (!response.ok || data === null) {
        throw new Error(data?.error ?? `Save failed (${response.status})`);
      }
      setMessage(data.changed ? "CLI tools saved." : "No CLI tool changes.");
      setCapabilityDraft(null);
      await onReload();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function savePresets(nextPresets: McpPresetRow[]) {
    setBusy(true);
    resetMessages();
    try {
      const response = await apiFetch("/api/mcp-presets", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirm: true, servers: nextPresets }),
      });
      const data = (await response.json().catch(() => null)) as
        | { ok?: boolean; changed?: boolean; error?: string }
        | null;
      if (!response.ok || data === null) {
        throw new Error(data?.error ?? `Save failed (${response.status})`);
      }
      setMessage(data.changed ? "MCP presets saved." : "No MCP preset changes.");
      setPresetDraft(null);
      await onReload();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  function submitCapability() {
    if (capabilityDraft === null) return;
    if (capabilityDraft.name.trim() === "") {
      setError("A CLI tool needs a name.");
      return;
    }
    const edited = capabilityDraftToPayload(capabilityDraft);
    const nextCustom = customCapabilities
      .filter(
        (entry) =>
          entry.name !== capabilityDraft.originalName && entry.name !== edited.name,
      )
      .map((entry) => capabilityDraftToPayload(capabilityToDraft(entry)))
      .concat(edited);
    void saveCapabilities(nextCustom);
  }

  function removeCapability(name: string) {
    const nextCustom = customCapabilities
      .filter((entry) => entry.name !== name)
      .map((entry) => capabilityDraftToPayload(capabilityToDraft(entry)));
    void saveCapabilities(nextCustom);
  }

  function submitPreset() {
    if (presetDraft === null) return;
    if (presetDraft.name.trim() === "") {
      setError("An MCP preset needs a name.");
      return;
    }
    let payload: McpPresetRow;
    try {
      payload = presetDraftToPayload(presetDraft);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      return;
    }
    const base = presets
      .filter((entry) => entry.name !== presetDraft.originalName && entry.name !== payload.name)
      .map((entry) => ({
        name: entry.name,
        enabled: entry.enabled,
        ...(entry.command !== undefined ? { command: entry.command } : {}),
        args: entry.args,
        env: entry.env,
      }));
    void savePresets([...base, payload]);
  }

  function removePreset(name: string) {
    const next = presets
      .filter((entry) => entry.name !== name)
      .map((entry) => ({
        name: entry.name,
        enabled: entry.enabled,
        ...(entry.command !== undefined ? { command: entry.command } : {}),
        args: entry.args,
        env: entry.env,
      }));
    void savePresets(next);
  }

  async function duplicatePreset(preset: McpPresetRow) {
    setPresetDraft({
      ...presetToDraft(preset),
      originalName: null,
      name: `${preset.name}-copy`,
    });
    setTab("mcp");
  }

  async function saveSkills(next: SkillRow[]) {
    setBusy(true);
    resetMessages();
    try {
      const response = await apiFetch("/api/skills", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirm: true, skills: next }),
      });
      const data = (await response.json().catch(() => null)) as
        | { ok?: boolean; changed?: boolean; error?: string }
        | null;
      if (!response.ok || data === null) {
        throw new Error(data?.error ?? `Save failed (${response.status})`);
      }
      setMessage(data.changed ? "Skills library saved." : "No skill changes.");
      setSkillModal(null);
      setSkillModalError(null);
      setGrantSkill(null);
      setRemoveSkill(null);
      await onReload();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  function openAddSkill() {
    resetMessages();
    setSkillModalError(null);
    setSkillModal({ mode: "add", originalName: null, name: "", description: "", path: "", content: "" });
  }

  function openEditSkill(skill: SkillRow) {
    resetMessages();
    setSkillModalError(null);
    setSkillModal({
      mode: "edit",
      originalName: skill.name,
      name: skill.name,
      description: skill.description,
      path: skill.path,
      content: skill.content ?? "",
    });
  }

  function submitSkillModal() {
    if (skillModal === null) return;
    const name = skillModal.name.trim();
    if (name === "") {
      setSkillModalError("Skill name is required.");
      return;
    }
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(name)) {
      setSkillModalError("Skill name must be lowercase letters, digits, dots, dashes or underscores.");
      return;
    }
    if (skillModal.mode === "add" && skills.some((entry) => entry.name === name)) {
      setSkillModalError("That skill name already exists. Choose a different name.");
      return;
    }
    const path = skillModal.path.trim() === "" ? `skills/${name}` : skillModal.path.trim();
    const next: SkillRow[] = skillModal.mode === "add"
      ? [
          ...skills,
          {
            name,
            description: skillModal.description.trim(),
            path,
            content: skillModal.content,
            grants: [],
          },
        ]
      : skills.map((entry) =>
          entry.name === skillModal.originalName
            ? {
                ...entry,
                description: skillModal.description.trim(),
                path,
                content: skillModal.content,
              }
            : entry,
        );
    void saveSkills(next);
  }

  function openGrantModal(skill: SkillRow) {
    resetMessages();
    setGrantDrafts(
      bots.map((bot) => {
        const grant = skill.grants.find((entry) => entry.bot === bot);
        return { bot, access: grant?.access ?? "none" };
      }),
    );
    setGrantSkill(skill);
  }

  function submitGrants() {
    if (grantSkill === null) return;
    const grants: SkillGrantRow[] = grantDrafts
      .filter((entry) => entry.access !== "none")
      .map((entry) => ({
        bot: entry.bot,
        access: entry.access as "read-only" | "read-write",
      }));
    void saveSkills(
      skills.map((entry) =>
        entry.name === grantSkill.name ? { ...entry, grants } : entry,
      ),
    );
  }

  const activeSkill = skills.find((entry) => entry.name === selectedSkill) ?? skills[0];
  const filteredSkills = skills.filter(
    (entry) =>
      query === "" ||
      entry.name.toLowerCase().includes(query) ||
      entry.description.toLowerCase().includes(query),
  );

  return (
    <div className="view-stack library-page">
      <div className="library-tabs">
        <button
          type="button"
          className={`library-tab${tab === "cli" ? " active" : ""}`}
          onClick={() => {
            setTab("cli");
            resetMessages();
          }}
        >
          CLI tools <span className="library-tab-count">{capabilities.length}</span>
        </button>
        <button
          type="button"
          className={`library-tab${tab === "mcp" ? " active" : ""}`}
          onClick={() => {
            setTab("mcp");
            resetMessages();
          }}
        >
          MCP presets <span className="library-tab-count">{presets.length}</span>
        </button>
        <button
          type="button"
          className={`library-tab${tab === "skills" ? " active" : ""}`}
          onClick={() => {
            setTab("skills");
            resetMessages();
          }}
        >
          Skills <span className="library-tab-count">{skills.length}</span>
        </button>
        <div className="library-search">
          <input
            aria-label="Search library"
            placeholder="Search tools, presets, and skills…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
      </div>

      {error !== null && (
        <div className="alert error" role="alert">
          {error}
        </div>
      )}
      {message !== null && (
        <p className="success small" role="status">
          {message}
        </p>
      )}

      {tab === "cli" ? (
        <section className="panel library-card" aria-label="CLI tools">
          <div className="library-card-head">
            <div>
              <h2>CLI tools</h2>
              <span className="muted small">Installed into the runtime image when selected</span>
            </div>
            <button
              type="button"
              className="btn primary small"
              onClick={() => {
                resetMessages();
                setCapabilityDraft(emptyCapabilityDraft());
              }}
            >
              + New CLI tool
            </button>
          </div>

          {capabilityDraft !== null && (
            <div className="library-editor">
              <div className="library-editor-grid">
                <label className="automation-field">
                  <span className="field-label">Name</span>
                  <input
                    aria-label="CLI tool name"
                    placeholder="ffmpeg"
                    value={capabilityDraft.name}
                    onChange={(event) =>
                      setCapabilityDraft({ ...capabilityDraft, name: event.target.value })
                    }
                  />
                </label>
                <label className="automation-field">
                  <span className="field-label">Description</span>
                  <input
                    aria-label="CLI tool description"
                    placeholder="Video/audio tools"
                    value={capabilityDraft.description}
                    onChange={(event) =>
                      setCapabilityDraft({ ...capabilityDraft, description: event.target.value })
                    }
                  />
                </label>
                <label className="automation-field">
                  <span className="field-label">apt packages</span>
                  <input
                    aria-label="apt packages"
                    placeholder="ffmpeg"
                    value={capabilityDraft.apt}
                    onChange={(event) =>
                      setCapabilityDraft({ ...capabilityDraft, apt: event.target.value })
                    }
                  />
                </label>
                <label className="automation-field">
                  <span className="field-label">npm packages</span>
                  <input
                    aria-label="npm packages"
                    placeholder="optional"
                    value={capabilityDraft.npm}
                    onChange={(event) =>
                      setCapabilityDraft({ ...capabilityDraft, npm: event.target.value })
                    }
                  />
                </label>
                <label className="automation-field">
                  <span className="field-label">pip packages</span>
                  <input
                    aria-label="pip packages"
                    placeholder="optional"
                    value={capabilityDraft.pip}
                    onChange={(event) =>
                      setCapabilityDraft({ ...capabilityDraft, pip: event.target.value })
                    }
                  />
                </label>
              </div>
              <div className="automation-actions">
                <button
                  type="button"
                  className="btn ghost small"
                  onClick={() => setCapabilityDraft(null)}
                  disabled={busy}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn primary small"
                  onClick={submitCapability}
                  disabled={busy}
                >
                  {busy ? "Saving…" : "Save CLI tool"}
                </button>
              </div>
            </div>
          )}

          <div className="library-table">
            <div className="library-row library-row-head library-cli-grid">
              <span>TOOL</span>
              <span>DESCRIPTION</span>
              <span>INSTALL</span>
              <span>USED BY</span>
              <span>ACTIONS</span>
            </div>
            {filteredCapabilities.length === 0 && (
              <p className="muted empty-state">No CLI tools match this search.</p>
            )}
            {filteredCapabilities.map((capability) => (
              <div key={capability.name} className="library-row library-cli-grid">
                <span className="library-name">
                  <code>{capability.name}</code>
                  <span className={`library-badge ${capability.builtin ? "builtin" : "custom"}`}>
                    {capability.builtin ? "Built-in" : "Custom"}
                  </span>
                </span>
                <span className="library-desc">{capability.description || "—"}</span>
                <span className="library-mono">{capabilityInstallSummary(capability)}</span>
                <span className="library-used">{capability.usedBy ?? 0} bots</span>
                <span className="library-actions">
                  {capability.builtin ? (
                    <span className="muted small">View</span>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="link-btn"
                        onClick={() => {
                          resetMessages();
                          setCapabilityDraft(capabilityToDraft(capability));
                        }}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="link-btn danger"
                        onClick={() => removeCapability(capability.name)}
                      >
                        Remove
                      </button>
                    </>
                  )}
                </span>
              </div>
            ))}
          </div>
        </section>
      ) : tab === "mcp" ? (
        <section className="panel library-card" aria-label="MCP presets">
          <div className="library-card-head">
            <div>
              <h2>MCP presets</h2>
              <span className="muted small">
                Reusable servers · secret values are filled in per bot
              </span>
            </div>
            <button
              type="button"
              className="btn primary small"
              onClick={() => {
                resetMessages();
                setPresetDraft(emptyPresetDraft());
              }}
            >
              + New preset
            </button>
          </div>

          {presetDraft !== null && (
            <div className="library-editor">
              <div className="library-editor-grid">
                <label className="automation-field">
                  <span className="field-label">Name</span>
                  <input
                    aria-label="MCP preset name"
                    placeholder="docs"
                    value={presetDraft.name}
                    onChange={(event) =>
                      setPresetDraft({ ...presetDraft, name: event.target.value })
                    }
                  />
                </label>
                <label className="automation-field">
                  <span className="field-label">Command</span>
                  <input
                    aria-label="MCP preset command"
                    placeholder="npx"
                    value={presetDraft.command}
                    onChange={(event) =>
                      setPresetDraft({ ...presetDraft, command: event.target.value })
                    }
                  />
                </label>
              </div>
              <label className="automation-field">
                <span className="field-label">Arguments (one per line)</span>
                <textarea
                  aria-label="MCP preset arguments"
                  rows={2}
                  placeholder="-y&#10;docs-mcp"
                  value={presetDraft.argsText}
                  onChange={(event) =>
                    setPresetDraft({ ...presetDraft, argsText: event.target.value })
                  }
                />
              </label>
              <label className="automation-field">
                <span className="field-label">Env (KEY=secret:name or KEY=value:text)</span>
                <textarea
                  aria-label="MCP preset env"
                  rows={2}
                  placeholder="DOCS_TOKEN=secret:docs-token"
                  value={presetDraft.envText}
                  onChange={(event) =>
                    setPresetDraft({ ...presetDraft, envText: event.target.value })
                  }
                />
                <span className="muted small">
                  Secret refs appear as placeholders in the library; values are entered when
                  configuring a bot.
                </span>
              </label>
              <label className="automation-check">
                <input
                  type="checkbox"
                  checked={presetDraft.enabled}
                  onChange={(event) =>
                    setPresetDraft({ ...presetDraft, enabled: event.target.checked })
                  }
                />
                <span>Enabled by default</span>
              </label>
              <div className="automation-actions">
                <button
                  type="button"
                  className="btn ghost small"
                  onClick={() => setPresetDraft(null)}
                  disabled={busy}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn primary small"
                  onClick={submitPreset}
                  disabled={busy}
                >
                  {busy ? "Saving…" : "Save preset"}
                </button>
              </div>
            </div>
          )}

          <div className="library-table">
            <div className="library-row library-row-head library-mcp-grid">
              <span>PRESET</span>
              <span>COMMAND</span>
              <span>SECRETS</span>
              <span>USED BY</span>
              <span>ACTIONS</span>
            </div>
            {filteredPresets.length === 0 && (
              <p className="muted empty-state">
                No MCP presets yet. Add one to make it available to bots.
              </p>
            )}
            {filteredPresets.map((preset) => {
              const secrets = presetSecretSummary(preset);
              return (
                <div key={preset.name} className="library-row library-mcp-grid">
                  <span className="library-name">
                    <code>{preset.name}</code>
                  </span>
                  <span className="library-mono">
                    {preset.command ?? "—"}
                    {preset.args.length > 0 ? ` ${preset.args.join(" ")}` : ""}
                  </span>
                  <span className="library-secrets">
                    {secrets.length === 0 ? (
                      <span className="muted small">No keys</span>
                    ) : (
                      secrets.map((secret) => (
                        <span key={secret.key} className="secret-placeholder-chip">
                          {secret.key} · fill on bot
                        </span>
                      ))
                    )}
                  </span>
                  <span className="library-used">{preset.usedBy ?? 0} bots</span>
                  <span className="library-actions">
                    <button
                      type="button"
                      className="link-btn"
                      onClick={() => {
                        resetMessages();
                        setPresetDraft(presetToDraft(preset));
                      }}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      className="link-btn"
                      onClick={() => void duplicatePreset(preset)}
                    >
                      Duplicate
                    </button>
                    <button
                      type="button"
                      className="link-btn danger"
                      onClick={() => removePreset(preset.name)}
                    >
                      Remove
                    </button>
                  </span>
                </div>
              );
            })}
          </div>
          <p className="muted small library-note">
            Bots inherit enabled library presets. Open a bot to disable one or override its
            command, args, or env; secret values are filled on the bot, never stored in the preset.
          </p>
        </section>
      ) : (
        <div className="library-skills-layout">
          <section className="panel library-card" aria-label="Skills">
            <div className="library-card-head">
              <div>
                <h2>Skills</h2>
                <span className="muted small">
                  Shared skill bundles granted to bots · read-only by default
                </span>
              </div>
              <button type="button" className="btn primary small" onClick={openAddSkill}>
                + Add skill
              </button>
            </div>
            {skills.length === 0 && filteredSkills.length === 0 ? (
              <div className="library-empty">
                <span className="library-empty-mark">✦</span>
                <strong>No skills in this library yet</strong>
                <p className="muted small">
                  Add a skill directory under skills/ and grant it to the bots that need it.
                </p>
                <button type="button" className="btn primary small" onClick={openAddSkill}>
                  + Add your first skill
                </button>
              </div>
            ) : (
              <div className="library-table">
                <div className="library-row library-row-head library-skills-grid">
                  <span>SKILL</span>
                  <span>DESCRIPTION</span>
                  <span>GRANTS</span>
                  <span>ACTIONS</span>
                </div>
                {filteredSkills.map((skill) => {
                  const active = activeSkill?.name === skill.name;
                  const grants =
                    skill.grants.length === 0
                      ? "No bots yet"
                      : skill.grants.length === 1
                        ? `1 bot · ${skill.grants[0].access}`
                        : `${skill.grants.length} bots · ${
                            skill.grants.some((grant) => grant.access === "read-write")
                              ? "read-write"
                              : "read-only"
                          }`;
                  return (
                    <button
                      type="button"
                      key={skill.name}
                      className={`library-row library-skills-grid library-skill-row${
                        active ? " selected" : ""
                      }`}
                      onClick={() => setSelectedSkill(skill.name)}
                    >
                      <span className="library-name">
                        <code>{skill.name}</code>
                      </span>
                      <span className="library-desc">{skill.description || "—"}</span>
                      <span className="library-used">{grants}</span>
                      <span className="library-actions">
                        <span
                          className="link-btn"
                          onClick={(event) => {
                            event.stopPropagation();
                            openEditSkill(skill);
                          }}
                        >
                          Edit
                        </span>
                        <span
                          className="link-btn"
                          onClick={(event) => {
                            event.stopPropagation();
                            openGrantModal(skill);
                          }}
                        >
                          Grants
                        </span>
                        <span
                          className="link-btn danger"
                          onClick={(event) => {
                            event.stopPropagation();
                            resetMessages();
                            setRemoveSkill(skill);
                          }}
                        >
                          Remove
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </section>
          <aside className="panel library-card library-skill-detail" aria-label="Selected skill">
            {activeSkill === undefined ? (
              <p className="muted small">Select a skill to inspect its grants.</p>
            ) : (
              <>
                <span className="eyebrow">Selected skill</span>
                <h2>{activeSkill.name}</h2>
                <code className="library-path">{activeSkill.path}</code>
                <div className="editor-divider" />
                <span className="field-label">BOT GRANTS</span>
                {bots.length === 0 && <p className="muted small">No bots in this fold.</p>}
                {bots.map((bot) => {
                  const grant = activeSkill.grants.find((entry) => entry.bot === bot);
                  return (
                    <label key={bot} className="library-grant-row">
                      <input
                        type="checkbox"
                        checked={grant !== undefined}
                        onChange={() => openGrantModal(activeSkill)}
                      />
                      <span>{bot}</span>
                      <span className="muted small">{grant?.access ?? "no access"}</span>
                    </label>
                  );
                })}
                <button
                  type="button"
                  className="btn ghost small"
                  onClick={() => openGrantModal(activeSkill)}
                >
                  Edit grants
                </button>
                <small className="muted">
                  Each skill is a directory with SKILL.md under skills/. Bots need the skills
                  capability selected; grants mount only that skill read-only unless read-write is
                  explicit.
                </small>
              </>
            )}
          </aside>
        </div>
      )}

      {skillModal !== null && (
        <div className="automation-overlay" role="presentation">
          <section className="automation-modal skills-modal" role="dialog" aria-modal="true">
            <div className="automation-modal-head">
              <div>
                <span className="eyebrow moss">Library · Skills</span>
                <h2>{skillModal.mode === "add" ? "Add skill" : `Edit ${skillModal.name}`}</h2>
                <span className="muted small">
                  Add a shared skill directory. It stays private to the bots you grant.
                </span>
              </div>
              <button
                type="button"
                className="icon-btn"
                aria-label="Close skill modal"
                onClick={() => setSkillModal(null)}
              >
                ×
              </button>
            </div>
            <div className="library-editor">
              <label className="automation-field">
                <span className="field-label">Name</span>
                <input
                  aria-label="Skill name"
                  placeholder="book-summarizer-pyramid"
                  value={skillModal.name}
                  disabled={skillModal.mode === "edit"}
                  onChange={(event) =>
                    setSkillModal({
                      ...skillModal,
                      name: event.target.value,
                      path:
                        skillModal.path === "" || skillModal.path === `skills/${skillModal.name}`
                          ? `skills/${event.target.value}`
                          : skillModal.path,
                    })
                  }
                />
                {skillModalError !== null && (
                  <span className="field-error" role="alert">
                    {skillModalError}
                  </span>
                )}
              </label>
              <label className="automation-field">
                <span className="field-label">Description</span>
                <textarea
                  aria-label="Skill description"
                  rows={2}
                  value={skillModal.description}
                  onChange={(event) =>
                    setSkillModal({ ...skillModal, description: event.target.value })
                  }
                />
              </label>
              <label className="automation-field">
                <span className="field-label">Skill directory</span>
                <input
                  aria-label="Skill directory"
                  value={skillModal.path}
                  placeholder={`skills/${skillModal.name || "skill"}`}
                  onChange={(event) =>
                    setSkillModal({ ...skillModal, path: event.target.value })
                  }
                />
                <span className="muted small">
                  Missing directories are scaffolded with a starter SKILL.md when no content is provided.
                </span>
              </label>
              <label className="automation-field">
                <span className="field-label">SKILL.md content</span>
                <textarea
                  aria-label="Skill content"
                  rows={10}
                  placeholder="# skill-name&#10;&#10;Shared instructions…"
                  value={skillModal.content}
                  onChange={(event) =>
                    setSkillModal({ ...skillModal, content: event.target.value })
                  }
                />
              </label>
              <div className="automation-actions">
                <button
                  type="button"
                  className="btn ghost small"
                  onClick={() => setSkillModal(null)}
                  disabled={busy}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn primary small"
                  onClick={submitSkillModal}
                  disabled={busy || (skillModal.name.trim() === "" && false)}
                >
                  {busy ? "Saving…" : skillModal.mode === "add" ? "Add skill" : "Save skill"}
                </button>
              </div>
            </div>
          </section>
        </div>
      )}

      {grantSkill !== null && (
        <div className="automation-overlay" role="presentation">
          <section className="automation-modal skills-modal" role="dialog" aria-modal="true">
            <div className="automation-modal-head">
              <div>
                <span className="eyebrow">Grants</span>
                <h2>{grantSkill.name} · Grant skill to bots</h2>
                <span className="muted small">
                  Read-only is the default. Read-write must be turned on for a specific bot.
                </span>
              </div>
              <button
                type="button"
                className="icon-btn"
                aria-label="Close grants"
                onClick={() => setGrantSkill(null)}
              >
                ×
              </button>
            </div>
            <div className="library-grant-modal">
              {grantDrafts.length === 0 && <p className="muted small">No bots in this fold.</p>}
              {grantDrafts.map((draft, index) => (
                <div key={draft.bot} className="library-grant-modal-row">
                  <label className="automation-check">
                    <input
                      type="checkbox"
                      checked={draft.access !== "none"}
                      onChange={(event) => {
                        const next = [...grantDrafts];
                        next[index] = {
                          ...draft,
                          access: event.target.checked ? "read-only" : "none",
                        };
                        setGrantDrafts(next);
                      }}
                    />
                    <span>{draft.bot}</span>
                  </label>
                  <select
                    aria-label={`${draft.bot} access`}
                    disabled={draft.access === "none"}
                    value={draft.access === "none" ? "read-only" : draft.access}
                    onChange={(event) => {
                      const next = [...grantDrafts];
                      next[index] = {
                        ...draft,
                        access: event.target.value as GrantDraft["access"],
                      };
                      setGrantDrafts(next);
                    }}
                  >
                    <option value="read-only">Read-only</option>
                    <option value="read-write">Read-write</option>
                  </select>
                </div>
              ))}
              <p className="muted small">
                Read-write lets a granted bot edit files inside this skill directory.
              </p>
              <div className="automation-actions">
                <button
                  type="button"
                  className="btn ghost small"
                  onClick={() => setGrantSkill(null)}
                  disabled={busy}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn primary small"
                  onClick={submitGrants}
                  disabled={busy}
                >
                  {busy ? "Saving…" : "Save grants"}
                </button>
              </div>
            </div>
          </section>
        </div>
      )}

      {removeSkill !== null && (
        <div className="automation-overlay" role="presentation">
          <section className="automation-modal skills-modal" role="dialog" aria-modal="true">
            <div className="automation-modal-head">
              <div>
                <span className="eyebrow danger-eyebrow">Remove skill</span>
                <h2>Remove {removeSkill.name}?</h2>
                <span className="muted small">
                  This removes the skill from the library. Files under the skill directory are not
                  deleted.
                </span>
              </div>
              <button
                type="button"
                className="icon-btn"
                aria-label="Close remove dialog"
                onClick={() => setRemoveSkill(null)}
              >
                ×
              </button>
            </div>
            {removeSkill.grants.length > 0 && (
              <div className="library-remove-warning">
                {removeSkill.grants.length} bot{removeSkill.grants.length === 1 ? "" : "s"}{" "}
                currently have access: {removeSkill.grants.map((grant) => grant.bot).join(", ")}
              </div>
            )}
            <div className="automation-actions">
              <button
                type="button"
                className="btn ghost small"
                onClick={() => setRemoveSkill(null)}
                disabled={busy}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn primary small danger-btn"
                onClick={() => {
                  void saveSkills(skills.filter((entry) => entry.name !== removeSkill.name));
                }}
                disabled={busy}
              >
                {busy ? "Removing…" : "Remove skill"}
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
