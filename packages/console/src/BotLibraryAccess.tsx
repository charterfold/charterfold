import { useState } from "react";
import { apiFetch } from "./api.ts";
import type { SkillRow } from "./LibraryPage.tsx";

interface BotLibraryAccessProps {
  botName: string;
  capabilityTools: string[];
  mcpServers: Array<{ name: string; source: string; env: Array<{ key: string; secret?: string; value?: string }> }>;
  secretNames: string[];
  skills: SkillRow[];
  onSave: (nextSkills: SkillRow[]) => Promise<void>;
}

export default function BotLibraryAccess({
  botName,
  capabilityTools,
  mcpServers,
  secretNames,
  skills,
  onSave,
}: BotLibraryAccessProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  function accessFor(skill: SkillRow): "none" | "read-only" | "read-write" {
    return skill.grants.find((grant) => grant.bot === botName)?.access ?? "none";
  }

  function setAccess(skillName: string, access: "none" | "read-only" | "read-write") {
    setError(null);
    setMessage(null);
    void (async () => {
      setBusy(true);
      try {
        const next = skills.map((skill) => {
          if (skill.name !== skillName) return skill;
          const others = skill.grants.filter((grant) => grant.bot !== botName);
          return {
            ...skill,
            grants:
              access === "none" ? others : [...others, { bot: botName, access }],
          };
        });
        const response = await apiFetch("/api/skills", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ confirm: true, skills: next }),
        });
        const data = (await response.json().catch(() => null)) as
          | { ok?: boolean; error?: string }
          | null;
        if (!response.ok || data === null) {
          throw new Error(data?.error ?? `Save failed (${response.status})`);
        }
        setMessage("Library access saved.");
        await onSave(next);
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : String(caught));
      } finally {
        setBusy(false);
      }
    })();
  }

  return (
    <div className="bot-library-access">
      <span className="field-label">CLI CAPABILITIES</span>
      <div className="bot-library-chips">
        {capabilityTools.length === 0 ? (
          <span className="muted small">No runtime capabilities selected.</span>
        ) : (
          capabilityTools.map((tool) => (
            <span key={tool} className="library-badge builtin">
              {tool}
            </span>
          ))
        )}
      </div>

      <span className="field-label">SHARED SKILLS</span>
      <p className="muted small">Opt in per skill. Grants apply on next apply.</p>
      {skills.length === 0 ? (
        <p className="muted small">No shared skills in the library.</p>
      ) : (
        <div className="bot-library-skills">
          {skills.map((skill) => {
            const access = accessFor(skill);
            return (
              <div key={skill.name} className="bot-library-skill-row">
                <label className="automation-check">
                  <input
                    type="checkbox"
                    checked={access !== "none"}
                    disabled={busy}
                    onChange={(event) =>
                      setAccess(skill.name, event.target.checked ? "read-only" : "none")
                    }
                  />
                  <span>{skill.name}</span>
                </label>
                <select
                  aria-label={`${skill.name} access`}
                  disabled={busy || access === "none"}
                  value={access === "none" ? "read-only" : access}
                  onChange={(event) =>
                    setAccess(
                      skill.name,
                      event.target.value as "read-only" | "read-write",
                    )
                  }
                >
                  <option value="read-only">Read-only</option>
                  <option value="read-write">Read-write</option>
                </select>
              </div>
            );
          })}
        </div>
      )}

      <span className="field-label">MCP PRESETS</span>
      {mcpServers.length === 0 ? (
        <p className="muted small">No MCP servers effective for this bot.</p>
      ) : (
        <div className="bot-library-mcp">
          {mcpServers.map((server) => (
            <div key={server.name} className="bot-library-mcp-row">
              <span>
                <strong>{server.name}</strong>{" "}
                <span className="muted small">· {server.source === "bot" ? "bot override" : "library default"}</span>
              </span>
              {server.env
                .filter((entry) => entry.secret !== undefined)
                .map((entry) => (
                  <span key={entry.key} className="secret-placeholder-chip">
                    {entry.key} · fill on bot
                  </span>
                ))}
            </div>
          ))}
        </div>
      )}

      <span className="field-label">PER-BOT KEYS</span>
      {secretNames.length === 0 ? (
        <p className="muted small">No declared secrets.</p>
      ) : (
        <p className="muted small">{secretNames.join(", ")}</p>
      )}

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
    </div>
  );
}
