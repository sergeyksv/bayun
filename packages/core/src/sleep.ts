import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { runAgent, type AgentStep } from "./agent.ts";
import { parseMd, parseMdLenient, renderMd } from "./frontmatter.ts";
import { llmFor, type Llm } from "./llm.ts";
import { languageRule, loadConfig, SECRET_RE } from "./config.ts";
import { scanMemory } from "./memory-index.ts";
import { checkLinks } from "./nap.ts";
import { bayunHome, memoryDir, WS_DIR } from "./paths.ts";
import { runInSandbox, selfCheck, type SandboxSpec } from "./sandbox.ts";
import { cursorsFromBody, cursorsToBody, readState, writeState, wsFile } from "./state.ts";
import type { Workspace } from "./workspace.ts";

/**
 * Deep sleep: an agent with one tool (bash in the OS sandbox) reads new memory in the
 * context of everything known (lore, dreams, recap, workspace sources, older memory) and
 * writes lore (durable knowledge) and dreams (proposed actions) into a staging copy.
 * Host code validates the staging copy and only then applies it. Worst case: a wasted run.
 */

export class SleepError extends Error {}

export const DREAM_STATUSES = ["new", "accepted", "rejected", "done"] as const;
export const DREAM_ACTIONS = ["docs", "skill", "agents-md", "lore-to-docs", "rule", "bayun-md", "question", "code"] as const;

export interface SleepOptions {
  llm?: Llm;
  /** Memory bytes per run (default: config sleep.maxBytes); the rest waits for the next run. */
  maxBytes?: number;
  now?: Date;
  maxSteps?: number;
  onStep?: (s: AgentStep) => void;
}

export interface SleepResult {
  steps: number;
  input: number;
  output: number;
  stoppedBy: string;
  changes: { added: string[]; modified: string[]; removed: string[] };
  final: string;
  skipped?: string;
  log: string;
  /** Sessions and bytes still waiting after this run (backlog). */
  remaining?: { sessions: number; bytes: number };
}

interface Pending {
  file: string;
  started: string;
  fromAnchor: string;
  /** Last entry included (when a run takes only part of the session). */
  toAnchor?: string;
  to: number;
  bytes: number;
}

export const SLEEP_MAX_BYTES = 300_000;

/**
 * Take the oldest pending memory up to `budget` bytes, cutting sessions at entry boundaries,
 * so that a backlog is read in several runs instead of being marked done unread.
 */
export function takeBudget(_ws: Workspace, pending: Pending[], budget: number): Pending[] {
  const out: Pending[] = [];
  let left = budget;
  for (const p of pending) {
    if (left <= 0) break;
    if (p.bytes <= left) {
      out.push(p);
      left -= p.bytes;
      continue;
    }
    const buf = readFileSync(join(memoryDir(), p.file));
    const from = p.to - p.bytes;
    const heads = [...buf.subarray(from).toString("latin1").matchAll(/^## (t\d+) /gm)].map((m) => ({ anchor: m[1]!, at: from + m.index! }));
    // Cut at the last entry boundary within the budget; always take at least one entry.
    const fits = heads.filter((h, i) => i > 0 && h.at - from <= left);
    const cut = fits.at(-1) ?? heads[1];
    if (!cut) {
      out.push(p);
      break;
    }
    const prev = heads[heads.indexOf(cut) - 1]!;
    out.push({ ...p, to: cut.at, bytes: cut.at - from, toAnchor: prev.anchor });
    break;
  }
  return out;
}

function bodyStart(text: string): number {
  const m = /^---\n[\s\S]*?\n---\n/.exec(text);
  return m ? Buffer.byteLength(m[0]) : 0;
}

export function pendingForSleep(ws: Workspace): Pending[] {
  const st = readState(ws);
  const out: Pending[] = [];
  for (const r of scanMemory()) {
    if (!r.workspaces?.includes(ws.id)) continue;
    const abs = join(memoryDir(), r.file);
    const buf = readFileSync(abs);
    const from = st.sleep.cursors[r.file] ?? bodyStart(buf.toString("utf8"));
    if (buf.length <= from) continue;
    const rest = buf.subarray(from).toString("utf8");
    const anchor = /^## (t\d+) · /m.exec(rest)?.[1] ?? "t001";
    out.push({ file: r.file, started: r.started, fromAnchor: anchor, to: buf.length, bytes: buf.length - from });
  }
  return out.sort((a, b) => a.started.localeCompare(b.started));
}

/** All markdown files under a dir, relative paths. */
function mdFiles(dir: string, base = dir): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) out.push(...mdFiles(p, base));
    else out.push(relative(base, p));
  }
  return out.sort();
}

function snapshot(dir: string): Map<string, string> {
  return new Map(mdFiles(dir).map((f) => [f, readFileSync(join(dir, f), "utf8")]));
}

function nextDreamId(dreamsDir: string): string {
  let max = 0;
  for (const f of mdFiles(dreamsDir)) {
    const m = /^D(\d{4})/.exec(f);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `D${String(max + 1).padStart(4, "0")}`;
}

function readIf(p: string): string {
  return existsSync(p) ? readFileSync(p, "utf8").trim() : "";
}

const system = () => `You are the deep sleep of bayun. You go through transcripts of a human's working sessions with AI agents (memory) for one working folder (workspace) and turn what happened into two kinds of results:

1. **lore**: durable knowledge about this workspace that will help in future sessions:
   environments and test benches (what runs where, addresses, devices), how to get access (but NOT the secrets themselves),
   tools and procedures (how to flash, build, deploy, test, with concrete commands),
   project conventions and rules, the human's decisions and their reasons, traps and non-obvious pitfalls, a glossary.
2. **dreams**: proposed actions that need the human's decision:
   - the knowledge is in the sessions but not in the repository's documentation (docs, README, CLAUDE.md, AGENTS.md) → propose writing it down;
   - a change was made in the code or repository, but an important aspect is not described or not singled out (example: "OTA v4 was done, but the stable layout is not described separately");
   - the human taught the agent a procedure, but there is no skill or document → propose a skill or a docs section;
   - it looks like a working rule of the human ("it seems you always want to discuss first; make it a rule?") → action: rule;
   - a contradiction between what lore says and the new sessions → action: question.

## How to work
- There is one tool: bash. You are in a sandbox: workspace and memory are read-only, you may write ONLY inside \`.bayun/\` in the workspace. No network. No ripgrep; use grep, sed, git, find, wc, head, tail.
- Memory files are large. Do not print them whole: look at the structure (\`grep -n '^## t' file | head\`), read ranges (\`sed -n '120,220p' file\`), search (\`grep -n -i 'stable layout' file\`).
- First read the existing lore and dreams (their indexes are below), then the new memory entries, then check the workspace sources (git log, grep in docs/README/code) for what is already described and what is not. Do not propose describing what is already described.
- Do look into older memory when it helps (repetitions, the history of a decision).
- Sessions of agent \`claude-code-notes\` are not transcripts: they are notes an agent saved in its own private memory. Treat them as leads: check them against transcripts and sources, put what holds into lore with a link to the note entry, and propose a dream to move it where it belongs (repo docs, AGENTS.md, a skill, or the human's personal agent settings for personal rules).
- If the workspace is a folder holding several repositories (related projects worked on together), it is the human's local scope, not a repo: every dream must name the repository it targets (its folder) and use paths relative to the workspace, so it can be carried out in the right repo.
- When the human explicitly asked an agent to remember something, that is the highest priority: make sure it ends up in lore or in a dream.
- Use \`/tmp\` for drafts and intermediate notes (it disappears after sleep). Put only the final lore/ and dreams/ files into \`.bayun/\`; everything else is ignored.
- Do not spend all steps reading: write lore and dreams as you go, as soon as you have established something.
- Write files with a heredoc: \`cat > .bayun/lore/cc-flasher.md <<'EOF' ... EOF\`. To extend an existing lore file, rewrite it whole, keeping what was there.
- Every statement in lore and every piece of evidence in a dream links to the source: \`[↗](~/.bayun/memory/<file>#tNNN)\`, where the file and anchor exist. No link, no fact.
- Only what follows from the entries and the sources. Do not invent. Less but correct is better.
- Do not put into lore: the momentary (what was done today belongs to recap), what is obvious from the code, raw logs, secrets (keys, tokens, passwords: never).
- Do not touch recap.md, sessions.md, STATE.md, WORKSPACE.md, BAYUN.md, INDEX.md; only lore/ and dreams/. Do not delete dreams and do not change the status of dreams that are not new. The human's decisions on dreams are in their \`decisions\` frontmatter; take rejection reasons into account.
- ${languageRule()} Keep file names, frontmatter keys and enum values as specified below.
- When done, answer without tool calls with a short summary: what you added or changed and why.

## Lore format (file .bayun/lore/<topic>.md, flat, no subfolders)
The file name is a short topic in Latin letters with hyphens: \`pok020-trv.md\`, \`build-test-flash.md\`, \`dbs-register.md\`.
First look for an existing file on the topic (lore index above) and extend it; create a new file only if there is no such topic.
\`\`\`
---
title: Flashing boards with cc-flasher
summary: one line on what the file is about
updated: YYYY-MM-DD
---

- A fact or step with specifics [↗](~/.bayun/memory/2026-12/....md#t042)
\`\`\`

## Dream format (file .bayun/dreams/DNNNN-short-name.md, the number is the next free one)
\`\`\`
---
id: DNNNN
title: Describe working with cc-flasher
status: new
created: YYYY-MM-DD
updated: YYYY-MM-DD
action: skill   # docs | skill | agents-md | lore-to-docs | rule | bayun-md | question | code
confidence: high   # high | medium | low
---

## Why
...

## Evidence
- [what is seen](~/.bayun/memory/....md#t017)

## Proposed action
...
\`\`\`
(Section headings in the output language.)`;

function buildPrompt(ws: Workspace, pending: Pending[], staging: string, now: Date): string {
  const parts = [
    `Workspace: ${ws.root}${ws.remote ? ` (git remote ${ws.remote})` : ""}`,
    `Today: ${now.toISOString().slice(0, 10)}`,
    `Memory: ${memoryDir()} (read-only)`,
  ];
  const ins = [readIf(join(bayunHome(), "BAYUN.md")), readIf(wsFile(ws, "BAYUN.md"))].filter(Boolean).join("\n\n");
  if (ins) parts.push(`## Sleep instructions (from the human)\n${ins}`);
  parts.push(`## Recap (recent)\n${readIf(join(staging, "recap.md")) || "(none)"}`);
  parts.push(`## Lore index\n${readIf(join(staging, "lore", "INDEX.md")) || "(lore is empty so far)"}`);
  parts.push(`## Dreams index\n${readIf(join(staging, "dreams", "INDEX.md")) || "(no dreams yet)"}\nNext free dream number: ${nextDreamId(join(staging, "dreams"))}`);
  const list = pending
    .map((p) => `- ${join(memoryDir(), p.file)} — session started ${p.started}, new from ${p.fromAnchor}${p.toAnchor ? ` up to and including ${p.toAnchor} (the rest is for a later run)` : ""} (${(p.bytes / 1024).toFixed(0)} KB)`)
    .join("\n");
  parts.push(`## New memory entries to go through\n${list}`);
  parts.push(`## All sessions of this workspace\n${readIf(join(staging, "sessions.md")) || "(none)"}`);
  return parts.join("\n\n");
}

const FILE_MAX = 50_000;
const LORE_SHRINK_MAX = 0.3;

interface Diff {
  added: string[];
  modified: string[];
  removed: string[];
}

/** Validate the staging copy against the original; returns the diff or throws SleepError. */
export function validateStaging(beforeAll: Map<string, string>, afterAll: Map<string, string>): Diff {
  // Only lore/ and dreams/ are ever applied; anything else the agent wrote (scratch files,
  // edits to recap or state) is simply ignored. Generated INDEX.md files are ignored too.
  const scope = (m: Map<string, string>) => new Map([...m].filter(([f]) => /^(lore|dreams)\//.test(f) && !/(^|\/)INDEX\.md$/.test(f)));
  const before = scope(beforeAll);
  const after = scope(afterAll);
  const diff: Diff = { added: [], modified: [], removed: [] };
  for (const [f, text] of after) {
    if (!before.has(f)) diff.added.push(f);
    else if (before.get(f) !== text) diff.modified.push(f);
  }
  for (const f of before.keys()) if (!after.has(f)) diff.removed.push(f);

  const changed = [...diff.added, ...diff.modified];
  for (const f of changed) if (!f.endsWith(".md")) throw new SleepError(`not markdown: ${f}`);
  for (const f of diff.removed) if (f.startsWith("dreams/")) throw new SleepError(`sleep deleted a dream: ${f}`);

  for (const f of changed) {
    const text = after.get(f)!;
    if (text.length > FILE_MAX) throw new SleepError(`file too large: ${f}`);
    if (SECRET_RE.test(text)) throw new SleepError(`looks like a secret in ${f}`);
    const { data } = parseMdLenient<Record<string, any>>(text);
    if (f.startsWith("lore/")) {
      if (!data.title || !data.summary) throw new SleepError(`${f}: frontmatter needs title and summary`);
    } else {
      if (!/^dreams\/D\d{4}-[^/]+\.md$/.test(f)) throw new SleepError(`${f}: a dream file must be named DNNNN-name.md`);
      if (!/^D\d{4}$/.test(String(data.id)) || !f.startsWith(`dreams/${data.id}-`)) throw new SleepError(`${f}: id does not match the file name`);
      if (!data.title) throw new SleepError(`${f}: no title`);
      if (!DREAM_STATUSES.includes(data.status)) throw new SleepError(`${f}: invalid status`);
      if (!DREAM_ACTIONS.includes(data.action)) throw new SleepError(`${f}: invalid action ${data.action}`);
      const prev = before.get(f);
      if (prev) {
        const old = parseMdLenient<Record<string, any>>(prev).data;
        if (old.status !== "new" && old.status !== data.status) throw new SleepError(`${f}: sleep changed the status ${old.status} → ${data.status}`);
      } else if (data.status !== "new") throw new SleepError(`${f}: a new dream must have status: new`);
    }
  }
  const ids = [...after.keys()].filter((f) => f.startsWith("dreams/")).map((f) => f.split("/")[1]!.slice(0, 5));
  if (new Set(ids).size !== ids.length) throw new SleepError("duplicate dream numbers");

  const loreBytes = (m: Map<string, string>) => [...m].filter(([f]) => f.startsWith("lore/")).reduce((s, [, t]) => s + t.length, 0);
  const b = loreBytes(before);
  if (b > 0 && (b - loreBytes(after)) / b > LORE_SHRINK_MAX) throw new SleepError("sleep removed too much lore");
  return diff;
}

/** Regenerate lore/INDEX.md and dreams/INDEX.md from frontmatter (deterministic, no LLM). */
export function writeOutputIndexes(dir: string): void {
  const rows = (sub: string) =>
    mdFiles(join(dir, sub))
      .filter((f) => f !== "INDEX.md")
      .map((f) => ({ f, d: parseMdLenient<Record<string, any>>(readFileSync(join(dir, sub, f), "utf8")).data }));
  const lore = rows("lore");
  if (lore.length) {
    mkdirSync(join(dir, "lore"), { recursive: true });
    writeFileSync(
      join(dir, "lore", "INDEX.md"),
      `# Lore\n\nGenerated by bayun. What is known about this workspace (a retelling; the source is memory, linked from the files).\n\n| file | about | updated |\n|---|---|---|\n${lore.map(({ f, d }) => `| [${d.title}](${f}) | ${String(d.summary ?? "").replace(/\|/g, "\\|")} | ${d.updated ?? ""} |`).join("\n")}\n`,
    );
  }
  const dreams = rows("dreams");
  if (dreams.length) {
    const order = (s: string) => DREAM_STATUSES.indexOf(s as any);
    dreams.sort((a, b) => order(a.d.status) - order(b.d.status) || String(a.d.id).localeCompare(String(b.d.id)));
    writeFileSync(
      join(dir, "dreams", "INDEX.md"),
      `# Dreams\n\nGenerated by bayun. Actions proposed by sleep; the human decides.\n\n| id | status | action | what | confidence |\n|---|---|---|---|---|\n${dreams.map(({ f, d }) => `| ${d.id} | ${d.status} | ${d.action} | [${d.title}](${f}) | ${d.confidence ?? ""} |`).join("\n")}\n`,
    );
  }
}

/**
 * Lore is flat: move `lore/a/b.md` to `lore/b.md` (or `lore/a-b.md` on a name clash)
 * and fix links to moved files in lore and dreams. Returns the moves.
 */
export function flattenLore(dir: string): [string, string][] {
  const lore = join(dir, "lore");
  const moves: [string, string][] = [];
  for (const f of mdFiles(lore)) {
    if (!f.includes("/") ) continue;
    const base = f.split("/").pop()!;
    let target = base;
    if (existsSync(join(lore, target)) || moves.some(([, t]) => t === target)) target = f.replace(/\//g, "-");
    moves.push([f, target]);
  }
  for (const [from, to] of moves) {
    writeFileSync(join(lore, to), readFileSync(join(lore, from), "utf8"));
    rmSync(join(lore, from));
  }
  for (const d of readdirSync(lore)) if (statSync(join(lore, d)).isDirectory()) rmSync(join(lore, d), { recursive: true, force: true });
  if (moves.length)
    for (const sub of ["lore", "dreams"])
      for (const f of mdFiles(join(dir, sub))) {
        const p = join(dir, sub, f);
        let t = readFileSync(p, "utf8");
        const orig = t;
        for (const [from, to] of moves) t = t.split(from).join(to);
        if (t !== orig) writeFileSync(p, t);
      }
  return moves;
}

/** Re-render frontmatter that needed lenient parsing, so files on disk are valid YAML. */
function normalize(text: string): string {
  const p = parseMdLenient<Record<string, unknown>>(text);
  return p.repaired ? renderMd(p.data, p.body) : text;
}

/** Validate a staging/kept directory against the real outputs and apply lore/ and dreams/. */
function applyDir(ws: Workspace, dir: string): Diff {
  const real = join(ws.root, WS_DIR);
  if (existsSync(join(dir, "lore"))) flattenLore(dir);
  for (const f of mdFiles(dir)) if (/^(lore|dreams)\//.test(f)) {
    const p = join(dir, f);
    const t = readFileSync(p, "utf8");
    const fixed = normalize(checkLinks(t));
    if (fixed !== t) writeFileSync(p, fixed);
  }
  const before = snapshot(real);
  const after = new Map([...before].filter(([f]) => !/^(lore|dreams)\//.test(f)));
  for (const [f, t] of snapshot(dir)) if (/^(lore|dreams)\//.test(f)) after.set(f, t);
  const diff = validateStaging(before, after);
  for (const f of [...diff.added, ...diff.modified]) {
    mkdirSync(dirname(join(real, f)), { recursive: true });
    writeFileSync(join(real, f), after.get(f)!);
  }
  for (const f of diff.removed) rmSync(join(real, f), { force: true });
  writeOutputIndexes(real);
  return diff;
}

interface KeptRun {
  model: string;
  cursors: Record<string, number>;
  cursorBase?: string;
  sessions: number;
  bytes: number;
}

/** Apply a result kept from a rejected run (after the cause was fixed or reviewed by a human). */
export function applyKept(ws: Workspace, keptDir: string, now = new Date()): Diff {
  const meta = parseMd<KeptRun & { failed?: boolean }>(readFileSync(join(keptDir, "RUN.md"), "utf8")).data;
  // A failed run stopped half-way and its portion is read again by the next sleep: applying it as well
  // would write the same knowledge twice.
  if (meta.failed) throw new SleepError(`${keptDir} is a failed run kept for reference; the next sleep redoes its portion`);
  const diff = applyDir(ws, keptDir);
  const st = readState(ws);
  const kept = meta.cursorBase === "body" ? cursorsFromBody(meta.cursors ?? {}) : (meta.cursors ?? {});
  for (const [f, to] of Object.entries(kept)) st.sleep.cursors[f] = Math.max(st.sleep.cursors[f] ?? 0, to);
  st.sleep.last = now.toISOString();
  st.runs.push({ at: now.toISOString(), kind: "sleep", model: `${meta.model} (applied kept)`, input: 0, output: 0, sessions: meta.sessions ?? 0, bytes: meta.bytes ?? 0 });
  writeState(ws, st);
  return diff;
}

export async function sleep(ws: Workspace, opts: SleepOptions = {}): Promise<SleepResult> {
  const now = opts.now ?? new Date();
  const all = pendingForSleep(ws);
  const empty = { steps: 0, input: 0, output: 0, stoppedBy: "", changes: { added: [], modified: [], removed: [] }, final: "", log: "" };
  if (!all.length) return { ...empty, skipped: "nothing new in memory" };
  const pending = takeBudget(ws, all, opts.maxBytes ?? loadConfig().sleep.maxBytes ?? SLEEP_MAX_BYTES);
  const takenBytes = pending.reduce((s, p) => s + p.bytes, 0);
  const remaining = { sessions: all.filter((a) => !pending.some((p) => p.file === a.file && p.to === a.to)).length, bytes: all.reduce((s, p) => s + p.bytes, 0) - takenBytes };

  const real = join(ws.root, WS_DIR);
  const staging = mkdtempSync(join(tmpdir(), "bayun-sleep-"));
  try {
    cpSync(real, staging, { recursive: true, filter: (src) => !/(^|\/)(\.git|\.lock|sleep-runs)(\/|$)/.test(relative(real, src)) });
    const spec: SandboxSpec = { workspace: ws.root, memory: memoryDir(), staging };
    await selfCheck(spec);
    writeOutputIndexes(staging);

    const llm = opts.llm ?? llmFor("sleep");
    const log: string[] = [`# bayun sleep · ${now.toISOString()} · ${llm.model}\n`];
    const stamp = now.toISOString().replace(/[:.]/g, "-");
    const runLog = () => {
      const dir = join(real, "sleep-runs");
      mkdirSync(dir, { recursive: true });
      const p = join(dir, `${stamp}.md`);
      writeFileSync(p, log.join("\n"));
      return p;
    };
    const bytes = pending.reduce((s, p) => s + p.bytes, 0);
    let r: Awaited<ReturnType<typeof runAgent>>;
    try {
      r = await runAgent({
        llm,
        system: system(),
        user: buildPrompt(ws, pending, staging, now),
        maxSteps: opts.maxSteps ?? 100,
        tools: [
          {
            spec: {
              name: "bash",
              description: "Run a bash command in the sandbox (workspace and memory read-only; writes only into .bayun/; no network; 60 s timeout).",
              parameters: { type: "object", properties: { command: { type: "string", description: "bash command" } }, required: ["command"] },
            },
            run: async ({ command }: { command: string }) => {
              const res = await runInSandbox(spec, String(command ?? ""));
              return `${res.timedOut ? "[timeout]\n" : ""}${res.output}${res.exitCode ? `\n[exit ${res.exitCode}]` : ""}`;
            },
          },
        ],
        onStep: (s) => {
          if (s.tool) log.push(`## step ${s.step}\n\n\`\`\`bash\n${(s.args as any)?.command ?? ""}\n\`\`\`\n\n\`\`\`\n${(s.output ?? "").slice(0, 2000)}\n\`\`\`\n`);
          else if (s.text) log.push(`## step ${s.step} · model\n\n${s.text}\n`);
          opts.onStep?.(s);
        },
      });
    } catch (e) {
      // The model failed mid-run (after its retries). Keep what it wrote and the log, so the steps are
      // not lost from sight; the cursors stay put, so the next sleep reads this portion again.
      const keep = join(real, "sleep-runs", `${stamp}-failed`);
      for (const sub of ["lore", "dreams"]) if (existsSync(join(staging, sub))) cpSync(join(staging, sub), join(keep, sub), { recursive: true });
      mkdirSync(keep, { recursive: true });
      const msg = (e as Error).message;
      writeFileSync(join(keep, "RUN.md"), renderMd({ model: llm.model, failed: true, sessions: pending.length, bytes }, `\nFailed: ${msg}\n\nNot applied, and the cursors did not move: the next sleep reads this portion again. Kept for reference only.\n`));
      log.push(`\n## Failed\n\n${msg}\n\nPartial result kept at: ${keep}\n`);
      const p = runLog();
      throw new Error(`${msg} (log: ${p}; partial result: ${keep}; the next sleep redoes this portion)`);
    }
    const facts = `bayun: model ${llm.model}, ${r.steps} steps (${r.stoppedBy}), tokens ${r.input}→${r.output}, ${pending.length} sessions${remaining.bytes > 0 ? `, ${(remaining.bytes / 1024).toFixed(0)} KB left for later runs` : ""}`;
    let diff: Diff;
    try {
      diff = applyDir(ws, staging);
    } catch (e) {
      const keep = join(real, "sleep-runs", `${stamp}-rejected`);
      for (const sub of ["lore", "dreams"]) if (existsSync(join(staging, sub))) cpSync(join(staging, sub), join(keep, sub), { recursive: true });
      const cursors = cursorsToBody(Object.fromEntries(pending.map((p) => [p.file, p.to])));
      mkdirSync(keep, { recursive: true });
      writeFileSync(join(keep, "RUN.md"), renderMd({ model: llm.model, cursorBase: "body", cursors, sessions: pending.length, bytes: pending.reduce((s, p) => s + p.bytes, 0) }, `\nRejected: ${(e as Error).message}\n\nTo apply after fixing: \`bayun sleep --apply ${keep}\`\n`));
      log.push(`\n## Rejected\n\n${(e as Error).message}\n\nResult kept at: ${keep}\n\n${facts}\n`);
      const p = runLog();
      throw new SleepError(`${(e as Error).message} (log: ${p}; result: ${keep})`);
    }

    const st = readState(ws);
    for (const p of pending) st.sleep.cursors[p.file] = p.to;
    st.sleep.last = now.toISOString();
    st.runs.push({ at: now.toISOString(), kind: "sleep", model: llm.model, input: r.input, output: r.output, sessions: pending.length, bytes: pending.reduce((s, p) => s + p.bytes, 0) });
    writeState(ws, st);
    log.push(`\n## Summary (model text)\n\n${r.final}\n\n## Facts\n\n${facts}\nChanges: +${diff.added.length} ~${diff.modified.length} -${diff.removed.length}\n`);
    return { steps: r.steps, input: r.input, output: r.output, stoppedBy: r.stoppedBy, changes: diff, final: `${r.final}\n\n— ${facts}`, log: runLog(), remaining };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
