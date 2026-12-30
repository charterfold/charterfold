interface DiffLine {
  type: "add" | "del" | "hunk" | "ctx" | "meta";
  text: string;
}

function parsePatch(patch: string | null): DiffLine[] {
  if (patch === null) return [];
  const lines: DiffLine[] = [];
  for (const raw of patch.split("\n")) {
    if (raw.startsWith("--- ") || raw.startsWith("+++ ")) continue;
    if (raw.startsWith("@@")) lines.push({ type: "hunk", text: raw });
    else if (raw.startsWith("+")) lines.push({ type: "add", text: raw });
    else if (raw.startsWith("-")) lines.push({ type: "del", text: raw });
    else if (raw.length > 0) lines.push({ type: "ctx", text: raw });
    else lines.push({ type: "ctx", text: "" });
  }
  return lines;
}

export default function DiffView({
  patch,
  emptyMessage,
}: {
  patch: string | null;
  emptyMessage: string;
}) {
  const lines = parsePatch(patch);
  if (lines.length === 0) {
    return <div className="diff-empty">{emptyMessage}</div>;
  }
  const added = lines.filter((line) => line.type === "add").length;
  const removed = lines.filter((line) => line.type === "del").length;
  return (
    <div className="diff-card">
      <div className="diff-head">
        <span className="diff-eyebrow">
          LIVE <span aria-hidden="true">→</span> DESIRED
        </span>
        <span className="diff-stat">
          {added} added · {removed} removed
        </span>
      </div>
      <div className="diff-code" role="region" aria-label="Prompt diff">
        {lines.map((line, index) => (
          <div className={`diff-line diff-${line.type}`} key={index}>
            <span className="diff-num">{index + 1}</span>
            <span className="diff-text">{line.text || " "}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
