import harnessMultiBot from "../../brand/charterfold-harness-multibot-web@2x.png";
import harnessMultiBotMobile from "../../brand/charterfold-harness-multibot-mobile@2x.png";
import harnessOneBot from "../../brand/charterfold-harness-one-bot-web@2x.png";
import harnessOneBotMobile from "../../brand/charterfold-harness-one-bot-mobile@2x.png";

const REPO = "https://github.com/charterfold/charterfold";
const NPM = "https://www.npmjs.com/org/charterfold";

const pillars = [
  {
    n: "01",
    title: "Provision",
    body: "Go from a workload template to an isolated bot in one previewed flow. Pick a GitHub or Forgejo contributor, a digest emailer, or a generic scheduled bot; review the spec, charter and keys; then plan and apply a dedicated container with mode-0600 secrets.",
    points: [
      "Workload templates + forge-neutral metadata",
      "Isolated containers + per-bot 0600 keys",
      "Preview → confirm → apply → verify",
    ],
  },
  {
    n: "02",
    title: "Equip",
    body: "The Library gives every bot only the tools it needs and keeps the rest out. Choose opt-in CLI capabilities, MCP presets and shared skills; grant them read-only by default and override per bot when it matters.",
    points: [
      "Opt-in CLI tools (git, node, curl, playwright-cli)",
      "MCP presets with secret placeholders, never values",
      "Shared skills with per-bot grants",
    ],
  },
  {
    n: "03",
    title: "Prompt",
    body: "Keep every bot's charter and job prompts versioned, reviewed and aligned. Change one shared model policy across the flock, diff and back up every edit, or let the prompt agent propose batch rewrites for approval before anything writes.",
    points: [
      "Versioned charters + automation prompts",
      "Review-gated bulk prompt agent",
      "One shared model policy + explicit exceptions",
    ],
  },
  {
    n: "04",
    title: "Watch",
    body: "Know when a bot stops being healthy before its work silently rots. Charterfold watches liveness, stale runs, model/key mismatches, prompt and skill drift, container isolation and secret permissions — with live Orca signals and local/Docker fixtures.",
    points: [
      "Liveness + model catalog / key checks",
      "Stale runs, prompt + skill drift",
      "Isolation and secret-permission alerts",
    ],
  },
];

const concepts = [
  ["Bot", "A named, always-on agent identity: purpose, optional repo/forge identity, runtime and prompts."],
  ["Charter", "The bot's SOUL.md — its behavioural charter and guardrails."],
  ["Jobs", "Scheduled prompts that run inside the bot's container, each with its own cadence and checks."],
  ["Fold", "A managed group of bots on one or more hosts — the flock you tend. On disk, its ordered bots/*.yaml files are the desired state."],
  ["Library", "Shared, opt-in CLI capabilities, MCP presets and skills that bots inherit or override."],
  ["Adapter", "How Charterfold talks to a runtime: local, Orca, Docker/SSH and more."],
  ["Drift", "The difference between what you declared and what is actually running."],
];

const roadmap = [
  {
    phase: "Now",
    items: [
      "Public landing + docs scaffold",
      "Core spec + fold validation",
      "Local, Orca, Docker and SSH adapters",
      "Per-bot secrets + injection bindings + runtime schema",
      "Job automation schema + per-job CRUD",
      "MCP config + presets + agent config",
      "Model policy + prompt diff/restore + prompt agent",
      "New-bot provisioning + workload templates",
      "Library: CLI capabilities, MCP presets, shared skills",
      "Opt-in tools: git, node (versioned), curl, playwright-cli",
      "Console Fold/Prompts/Review/Library views",
      "Watch checks + alerts + token auth + Docker image",
      "Official MCP server on npm/GHCR",
    ],
  },
  {
    phase: "MVP",
    items: [
      "Prompt evals + smoke runs",
      "Browser UI tests",
      "Opt-in shared todo/memory MCP servers",
    ],
  },
  { phase: "Later", items: ["GitOps reconciliation", "Kubernetes adapter", "Cost & budget alerts"] },
];

const specExample = `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: examplebot
  repo: example/examplebot
  forge: github
  identity: examplebot
runtime:
  adapter: orca
  placement: host:worker-1
modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
  jobs:
    - name: existing-issue-work
      schedule: "0 10 * * *"
      prompt: prompts/existing-issue-work.md
monitoring:
  staleRunMinutes: 360
  alerts: [webhook:ops]`;

export default function App() {
  return (
    <div className="page">
      <header className="site-header">
        <a className="wordmark" href="#top" aria-label="Charterfold home">
          charterfold
        </a>
        <nav aria-label="Primary">
          <a href="#brief">Brief</a>
          <a href="#pillars">What it does</a>
          <a href="#harness">Harness</a>
          <a href="#docs">Docs</a>
          <a href="#roadmap">Roadmap</a>
          <a className="nav-ext" href={REPO} target="_blank" rel="noreferrer">
            GitHub ↗
          </a>
        </nav>
      </header>

      <main id="top">
        <section className="hero">
          <div className="hero-copy">
            <p className="eyebrow">Self-hosted bot operations</p>
            <h1>
              Give every bot its own container, keys, and <em>guardrails</em>.
            </h1>
            <p className="lede">
              Charterfold is the self-hosted control plane for always-on agents: scaffold from a
              template, opt into only the CLI tools, MCP servers, and skills a bot needs, review every
              prompt and model change, and catch drift before runs quietly fail — without handing your
              keys to a SaaS.
            </p>
            <div className="hero-actions">
              <a className="btn primary" href={REPO} target="_blank" rel="noreferrer">
                Follow on GitHub
              </a>
              <a className="btn ghost" href="#docs">
                Read the brief
              </a>
            </div>
            <div className="status-row">
              <span className="badge">Pre-alpha</span>
              <span>Templates, Library + shared skills, prompt agent, live adapters, watch + token-gated console live · MIT</span>
            </div>
          </div>
          <aside className="hero-panel" aria-label="Charterfold at a glance">
            <div className="panel-label">What lives in a fold</div>
            <ul>
              <li>
                <span>runtime</span>
                <strong>one isolated container per bot</strong>
              </li>
              <li>
                <span>secrets</span>
                <strong>0600 files on your host</strong>
              </li>
              <li>
                <span>library</span>
                <strong>opt-in CLI tools, MCP presets, shared skills</strong>
              </li>
              <li>
                <span>prompts</span>
                <strong>charters + job prompts, versioned</strong>
              </li>
              <li>
                <span>models</span>
                <strong>one shared policy, explicit exceptions</strong>
              </li>
              <li>
                <span>watches</span>
                <strong>liveness · runs · prompt drift</strong>
              </li>
            </ul>
          </aside>
        </section>

        <section id="brief" className="section split">
          <div>
            <p className="eyebrow">The brief</p>
            <h2>Bots are becoming long-lived coworkers. Operations haven't caught up.</h2>
          </div>
          <div className="prose">
            <p>
              A serious always-on bot is more than a prompt and a cron. It has a runtime, its own
              credentials, a charter, scheduled job instructions, a model choice, and a history of runs
              that either succeed or quietly fail.
            </p>
            <p>
              Today those pieces live in six directories, a handful of shell scripts and a dashboard
              that is only watching the last run. <strong>Charterfold makes the bot the unit of
              operations</strong>: declared in Git, provisioned by an adapter, prompted from one
              reviewed surface, and watched continuously.
            </p>
            <p>
              It is built for homelabs and small teams who want to own the machines, the keys and the
              prompts — not rent a bot platform.
            </p>
          </div>
        </section>

        <section id="pillars" className="section">
          <p className="eyebrow">Four jobs, one flock</p>
          <div className="pillars">
            {pillars.map((p) => (
              <article className="pillar" key={p.n}>
                <div className="pillar-n">{p.n}</div>
                <h3>{p.title}</h3>
                <p>{p.body}</p>
                <ul>
                  {p.points.map((pt) => (
                    <li key={pt}>{pt}</li>
                  ))}
                </ul>
              </article>
            ))}
          </div>
        </section>

        <section id="harness" className="section harness" aria-labelledby="harness-title">
          <div className="split">
            <div>
              <p className="eyebrow">How it fits together</p>
              <h2 id="harness-title">From one bot to the whole fold.</h2>
            </div>
            <div className="prose">
              <p>
                Every bot gets the same layers: Charterfold declares and reconciles it, its own
                Docker container isolates it, Orca schedules the work, OpenCode runs it with the
                bot's own key at an external provider, and the operator's local Orca pairs in as a
                desktop UI client.
              </p>
              <p>
                A fold is that stack repeated once per bot — one container, one Orca runtime, one
                OpenCode harness and one key each, reconciled from one Charterfold and paired to one
                local Orca.
              </p>
            </div>
          </div>

          <div className="harness-figures">
            <figure className="harness-figure">
              <picture className="harness-picture harness-picture--one-bot">
                <source
                  media="(max-width: 880px)"
                  srcSet={harnessOneBotMobile}
                  width={360}
                  height={896}
                />
                <img
                  src={harnessOneBot}
                  width={1216}
                  height={800}
                  alt="One bot's harness layers: Charterfold reconciles a dedicated Docker container running Orca and OpenCode; Orca starts each OpenCode run, OpenCode calls an external provider and model with the bot's own key, and the operator's local Orca pairs with the bot's Orca server."
                  loading="lazy"
                  decoding="async"
                />
              </picture>
              <figcaption>
                <strong>One bot.</strong> Five layers end to end: control plane, host runtime, Orca,
                OpenCode, and the external provider and model.
              </figcaption>
            </figure>
            <figure className="harness-figure">
              <picture className="harness-picture harness-picture--multibot">
                <source
                  media="(max-width: 880px)"
                  srcSet={harnessMultiBotMobile}
                  width={360}
                  height={1000}
                />
                <img
                  src={harnessMultiBot}
                  width={1216}
                  height={896}
                  alt="Multi-bot fold: one Charterfold fold for examplebot, secondbot and thirdbot reconciles three dedicated Docker containers, each running its own Orca runtime and OpenCode harness with its own key, port and state; the operator's local Orca pairs with every bot's Orca server and every OpenCode calls an external provider and model with that bot's own key."
                  loading="lazy"
                  decoding="async"
                />
              </picture>
              <figcaption>
                <strong>The fold.</strong> One dedicated container, Orca runtime, OpenCode harness
                and key per bot, reconciled from one Charterfold and paired to one local Orca.
              </figcaption>
            </figure>
          </div>
        </section>

        <section id="docs" className="section docs">
          <div className="docs-intro">
            <p className="eyebrow">Docs · v0 concepts</p>
            <h2>Small vocabulary, clear boundaries.</h2>
            <p className="prose">
              Charterfold keeps desired state in{" "}
              <code>bots/&lt;name&gt;.yaml</code>, a shared <code>model-policy.yaml</code>{" "}
              (<code>shared.model</code> and optional <code>shared.effort</code>, with per-bot and
              job overrides), optional <code>secrets.yaml</code>, <code>mcp.yaml</code>,
              <code>capabilities.yaml</code>, <code>skills.yaml</code>, workload templates, and plain
              Markdown prompts, then reconciles it against live runtimes through a small adapter interface.
              The console and CLI speak the same API, so an agent can drive it too.
            </p>
          </div>

          <div className="docs-grid">
            <div className="concepts">
              {concepts.map(([term, def]) => (
                <div className="concept" key={term}>
                  <dt>{term}</dt>
                  <dd>{def}</dd>
                </div>
              ))}
            </div>
            <div className="code-card">
              <div className="code-head">
                <span>bots/examplebot.yaml</span>
                <span className="code-dots" aria-hidden="true">
                  ● ● ●
                </span>
              </div>
              <pre>
                <code>{specExample}</code>
              </pre>
            </div>
          </div>

          <div className="principles">
            <div>
              <h3>Principles</h3>
              <ul>
                <li>
                  <strong>Self-hosted by default.</strong> Runs on your box, talks to your machines.
                </li>
                <li>
                  <strong>Own keys and subscriptions.</strong> Bring your own provider accounts; no
                  shared vendor key.
                </li>
                <li>
                  <strong>Review before apply.</strong> Prompt and model changes are diffed, backed up
                  and explicit.
                </li>
                <li>
                  <strong>Runtime-agnostic.</strong> Local, Orca, Docker and SSH adapters keep the core
                  honest.
                </li>
                <li>
                  <strong>Drift is a first-class signal.</strong> Desired state and live state are
                  compared, not assumed.
                </li>
              </ul>
            </div>
            <div>
              <h3>Explicitly not</h3>
              <ul>
                <li>Not a hosted bot SaaS and not a model gateway.</li>
                <li>Not a general agent framework or workflow DAG builder.</li>
                <li>Not a replacement for your coding agent or for Git.</li>
                <li>Not a secret manager — secrets stay file-based or in your vault.</li>
              </ul>
            </div>
          </div>
        </section>

        <section id="roadmap" className="section">
          <p className="eyebrow">Roadmap</p>
          <h2>From scaffold to a usable fold.</h2>
          <div className="roadmap">
            {roadmap.map((r) => (
              <div className="road-step" key={r.phase}>
                <div className="road-phase">{r.phase}</div>
                <ul>
                  {r.items.map((it) => (
                    <li key={it}>{it}</li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
          <div className="callout">
            <p>
              Charterfold is being built in the open. Watch the repo, read the design notes in the
              README, or open an issue with what you want an always-on bot to do.
            </p>
            <div className="hero-actions">
              <a className="btn primary" href={REPO} target="_blank" rel="noreferrer">
                github.com/charterfold
              </a>
              <a className="btn ghost" href={`${REPO}/issues`} target="_blank" rel="noreferrer">
                Issues
              </a>
            </div>
          </div>
        </section>
      </main>

      <footer className="site-footer">
        <div>
          <span className="wordmark small">charterfold</span>
          <span className="footer-tag">Tend your bot flock.</span>
        </div>
        <div className="footer-links">
          <a href={REPO} target="_blank" rel="noreferrer">
            GitHub
          </a>
          <a href={NPM} target="_blank" rel="noreferrer">
            npm
          </a>
          <a href={`${REPO}/blob/main/LICENSE`} target="_blank" rel="noreferrer">
            MIT
          </a>
        </div>
      </footer>
    </div>
  );
}
