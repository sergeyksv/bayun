import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { stringify as toYaml } from "yaml";
import { fenceFor, parseMd, renderMd } from "./frontmatter.ts";
import { ensureHome, memoryDir } from "./paths.ts";
import { headerBytes, readState, writeState } from "./state.ts";
import { findWorkspaceById } from "./workspace.ts";

/**
 * Memory is the raw source of truth: one append-only Markdown file per agent session.
 * Every entry gets an anchor heading `## t007 · <time> · <kind>` that lore and dreams link to.
 * Nothing interpretive is ever written here.
 */

export type EntryKind = "user" | "assistant" | "thinking" | "tool_call" | "tool_result" | "event";

export interface Entry {
  kind: EntryKind;
  time: Date;
  /** Message text (user/assistant/thinking/event). */
  text?: string;
  /** Tool name for tool_call / tool_result. */
  tool?: string;
  /** Tool call id, to pair calls with results. */
  callId?: string;
  /** Tool input (tool_call), any JSON-able value. */
  input?: unknown;
  /** Tool output (tool_result). */
  output?: string;
  isError?: boolean;
  /** Render as a one-line status (`→ …`) under the previous entry instead of a new anchored entry. */
  inline?: boolean;
}

export interface SessionMeta {
  agent: string;
  session: string;
  cwd: string;
  started: string;
  workspaces: string[];
  commit?: string;
  parent?: string;
  subagent?: boolean;
  /** Workspaces the session only passed through (below the ownership share); informational. */
  touched?: string[];
}

/** Share of a session's entries a workspace needs to own the session (besides where it started). */
export const OWNERSHIP_SHARE = 0.2;

/**
 * Folders inside the starting workspace never get here as separate workspaces
 * (see resolveWithin): this split is about genuinely other projects a session went into.
 * Split workspaces into owners (where the session started, plus any with at least
 * OWNERSHIP_SHARE of the entries) and the rest, which were merely touched.
 * `startedInFirst: false` says the session started where no workspace can be (the home directory):
 * then the first folder it went into is not its start, and owns it only by share like the rest.
 */
export function splitOwnership(order: string[], counts: Map<string, number>, startedInFirst = true): { workspaces: string[]; touched: string[] } {
  const total = [...counts.values()].reduce((a, b) => a + b, 0) || 1;
  const workspaces: string[] = [];
  const touched: string[] = [];
  order.forEach((id, i) => (((startedInFirst && i === 0) || (counts.get(id) ?? 0) / total >= OWNERSHIP_SHARE) ? workspaces : touched).push(id));
  return { workspaces, touched };
}

const ENTRY_RE = /^## t(\d+) · \d{4}-\d{2}-\d{2}T[\d:.]+Z? · /gm;

function shortId(id: string): string {
  const part = (x: string) => x.replace(/^(session|agent)-/, "").replace(/[^A-Za-z0-9-]/g, "").slice(0, 8);
  // Subagent sessions are "<parent>/<agent>": keep both parts so names never collide with the parent.
  return id.split("/").map(part).join("-");
}

function fileName(meta: SessionMeta, n = 1): string {
  const ts = meta.started.slice(0, 16).replace(/:/g, "");
  return `${ts}_${meta.agent}_${shortId(meta.session)}${n > 1 ? `_${n}` : ""}.md`;
}

/**
 * A path for a new session file that does not overwrite another session's. A short id is not unique for
 * every agent: opencode ids start with a timestamp, so two sessions started in the same minute share the
 * name; the second one gets `_2`, and so on.
 */
function newSessionPath(meta: SessionMeta): string {
  ensureHome();
  const dir = join(memoryDir(), meta.started.slice(0, 7));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (let n = 1; ; n++) {
    const path = join(dir, fileName(meta, n));
    if (!existsSync(path)) return path;
  }
}

/** Locate an existing memory file for (agent, session) across month folders. */
export function findSessionFile(agent: string, session: string): string | null {
  const root = memoryDir();
  if (!existsSync(root)) return null;
  const id = `_${agent}_${shortId(session)}`;
  const named = (f: string) => f.endsWith(`${id}.md`) || new RegExp(`${id.replace(/[^A-Za-z0-9_]/g, "\\$&")}_\\d+\\.md$`).test(f);
  for (const month of readdirSync(root).sort().reverse()) {
    const dir = join(root, month);
    if (!/^\d{4}-\d{2}$/.test(month)) continue;
    for (const f of readdirSync(dir)) {
      if (!named(f)) continue;
      const p = join(dir, f);
      const { data } = parseMd<SessionMeta>(readFileSync(p, "utf8").slice(0, 4096));
      if (data.session === session) return p;
    }
  }
  return null;
}

function renderInline(e: Entry, showCall: boolean): string {
  const call = e.callId && showCall ? ` \`${e.callId}\`` : "";
  let out = `\n→ ${e.tool ?? e.kind}${call} ${e.text ?? ""}\n`;
  if (e.output) {
    const f = fenceFor(e.output);
    out += `\n${f}\n${e.output}\n${f}\n`;
  }
  return out;
}

function render(e: Entry, n: number): string {
  const anchor = `t${String(n).padStart(3, "0")}`;
  const label = e.tool ? `${e.kind} · ${e.tool}` : e.kind;
  const head = `\n## ${anchor} · ${e.time.toISOString()} · ${label}\n\n`;
  const parts: string[] = [];
  if (e.callId) parts.push(`call: \`${e.callId}\`${e.isError ? " · **error**" : ""}`);
  else if (e.isError) parts.push("**error**");
  if (e.text !== undefined) parts.push(e.text);
  if (e.input !== undefined) {
    // YAML keeps multi-line commands and file contents readable (block scalars, no escaping).
    const s = typeof e.input === "string" ? e.input : toYaml(e.input, { lineWidth: 0 }).trimEnd();
    const f = fenceFor(s);
    parts.push(`${f}${typeof e.input === "string" ? "" : "yaml"}\n${s}\n${f}`);
  }
  if (e.output !== undefined) {
    const f = fenceFor(e.output);
    parts.push(`${f}\n${e.output}\n${f}`);
  }
  return head + parts.join("\n\n") + "\n";
}

/** Something entries can be appended to (a memory file, or an in-memory collector). */
export interface EntrySink {
  append(e: Entry): string;
  addWorkspace(id: string): void;
}

/** Deterministic body renderer: same entries → same text. */
export class BodyRenderer {
  private count = 0;
  private lastCall?: string;
  constructor(count = 0) {
    this.count = count;
  }
  render(e: Entry): string {
    if (e.inline) {
      const out = renderInline(e, e.callId !== this.lastCall);
      this.lastCall = undefined;
      return out;
    }
    this.lastCall = e.kind === "tool_call" ? e.callId : undefined;
    this.count += 1;
    return render(e, this.count);
  }
  get anchor(): string {
    return `t${String(this.count).padStart(3, "0")}`;
  }
}

/** Collects entries in memory (used by harvesters before writing a session). */
export class EntryCollector implements EntrySink {
  entries: Entry[] = [];
  workspaces: string[] = [];
  append(e: Entry): string {
    this.entries.push(e);
    return "";
  }
  addWorkspace(id: string): void {
    if (!this.workspaces.includes(id)) this.workspaces.push(id);
  }
}

export type WriteOutcome = "created" | "appended" | "unchanged" | "rewritten";

export interface WriteResult {
  path: string;
  outcome: WriteOutcome;
  /**
   * The stored body was replaced, not extended, so byte cursors a workspace kept into it may point at
   * different text. The cursors of the owning workspaces are moved back to the first entry that differs
   * (see rewindCursors); everything after it is digested again.
   */
  bodyReplaced: boolean;
}

/**
 * Byte offset, in the new body, of the first entry that differs from the old body. Entries before it are
 * byte-identical in both versions, so whatever nap/sleep already digested there still holds. An opencode
 * rewind keeps a common prefix and replaces the tail; a changed rendering usually differs from the first
 * entry, and then this is 0.
 */
export function firstChangedEntry(oldBody: string, newBody: string): number {
  const a = Buffer.from(oldBody);
  const b = Buffer.from(newBody);
  const n = Math.min(a.length, b.length);
  let common = 0;
  while (common < n && a[common] === b[common]) common++;
  // Entry heads are ASCII, so a match in the latin1 view sits at the same byte offset. A change in the
  // first entry (or before it) means the body start: 0, whatever separates the frontmatter from it.
  let start = 0;
  let first = true;
  for (const m of b.toString("latin1").matchAll(/^## t\d+ /gm)) {
    if (m.index > common) break;
    start = first ? 0 : m.index;
    first = false;
  }
  return start;
}

/**
 * Move nap/sleep cursors into `memoryPath` back to `bodyOffset` (bytes from the start of the body) for the
 * workspaces that own the session; cursors already before it are kept. Needed when a session's body was
 * rewritten (its history was edited: a rewind, or a changed rendering): an offset past the change points
 * into different text, and keeping it would either skip new content or hand nap a fragment cut in the
 * middle of an entry. `bodyOffset` 0 forgets the cursors: the file is digested from its first entry.
 */
export function rewindCursors(memoryPath: string, workspaceIds: readonly string[], bodyOffset = 0): void {
  const file = relative(memoryDir(), memoryPath);
  const limit = headerBytes(file) + bodyOffset; // in-memory cursors are absolute offsets
  for (const id of workspaceIds) {
    const ws = findWorkspaceById(id);
    if (!ws) continue;
    const st = readState(ws);
    let touched = false;
    for (const phase of [st.nap, st.sleep]) {
      const at = phase.cursors[file];
      if (at === undefined || at <= limit) continue;
      if (bodyOffset === 0) delete phase.cursors[file];
      else phase.cursors[file] = limit;
      touched = true;
    }
    if (touched) writeState(ws, st);
  }
}

/**
 * Write a whole session idempotently (for harvesters that re-read agent logs).
 * If the existing body is a prefix of the new one only the difference is appended,
 * so nap cursors stay valid; otherwise (history edited or mapping changed) the file is
 * rewritten and the cursors into it move back to the first entry that changed.
 */
export function writeSession(meta: SessionMeta, entries: Entry[]): WriteResult {
  const r = new BodyRenderer();
  const body = entries.map((e) => r.render(e)).join("");
  const clean = { ...meta } as Record<string, unknown>;
  for (const k of Object.keys(clean)) if (clean[k] === undefined) delete clean[k];
  const existing = findSessionFile(meta.agent, meta.session);
  if (!existing) {
    const path = newSessionPath(meta);
    writeFileSync(path, renderMd(clean, body), { mode: 0o600 });
    return { path, outcome: "created", bodyReplaced: false };
  }
  const text = readFileSync(existing, "utf8");
  const old = parseMd<SessionMeta>(text);
  const sameHead = JSON.stringify(old.data.workspaces ?? []) === JSON.stringify(meta.workspaces);
  if (old.body === body && sameHead) return { path: existing, outcome: "unchanged", bodyReplaced: false };
  if (body.startsWith(old.body)) {
    if (sameHead) appendFileSync(existing, body.slice(old.body.length));
    else writeFileSync(existing, renderMd(clean, body));
    return { path: existing, outcome: "appended", bodyReplaced: false };
  }
  writeFileSync(existing, renderMd(clean, body));
  rewindCursors(existing, meta.workspaces ?? [], firstChangedEntry(old.body, body));
  return { path: existing, outcome: "rewritten", bodyReplaced: true };
}

export class MemorySession implements EntrySink {
  readonly path: string;
  private meta: SessionMeta;
  private r: BodyRenderer;

  private constructor(path: string, meta: SessionMeta, count: number) {
    this.path = path;
    this.meta = meta;
    this.r = new BodyRenderer(count);
  }

  /** Open the memory file of a session, creating it if needed (resumed sessions reuse it). */
  static open(meta: SessionMeta): MemorySession {
    const existing = findSessionFile(meta.agent, meta.session);
    if (existing) {
      const text = readFileSync(existing, "utf8");
      const { data } = parseMd<SessionMeta>(text);
      let count = 0;
      for (const m of text.matchAll(ENTRY_RE)) count = Math.max(count, Number(m[1]));
      const s = new MemorySession(existing, data, count);
      for (const ws of meta.workspaces) s.addWorkspace(ws);
      return s;
    }
    const path = newSessionPath(meta);
    const clean = { ...meta } as Record<string, unknown>;
    if (!meta.commit) delete clean.commit;
    writeFileSync(path, renderMd(clean, ""), { mode: 0o600 });
    return new MemorySession(path, meta, 0);
  }

  get workspaces(): readonly string[] {
    return this.meta.workspaces;
  }

  /** Append an entry; returns its anchor (e.g. `t007`). */
  append(e: Entry): string {
    appendFileSync(this.path, this.r.render(e));
    return this.r.anchor;
  }

  /** Tag the session with another workspace (rewrites the frontmatter only when it changes). */
  addWorkspace(id: string): void {
    if (this.meta.workspaces.includes(id)) return;
    this.meta = { ...this.meta, workspaces: [...this.meta.workspaces, id] };
    const { body } = parseMd(readFileSync(this.path, "utf8"));
    writeFileSync(this.path, renderMd({ ...this.meta }, body));
  }
}

export interface Trimmed {
  text: string;
  trimmed: boolean;
  bytes: number;
}

/** Keep the head and tail of a long output (what an operator would typically see). */
/** Keep only the end of an output (where errors usually say what went wrong). */
export function tailOutput(s: string, limit: number): Trimmed {
  const bytes = Buffer.byteLength(s);
  if (s.length <= limit) return { text: s, trimmed: false, bytes };
  return { text: "…" + s.slice(s.length - limit).replace(/^[^\n]*\n/, "\n"), trimmed: true, bytes };
}

export function trimOutput(s: string, limit: number): Trimmed {
  const bytes = Buffer.byteLength(s);
  if (s.length <= limit) return { text: s, trimmed: false, bytes };
  const head = Math.ceil(limit * 0.6);
  const tail = limit - head;
  const cut = (x: string) => x.replace(/\n[^\n]*$/, ""); // avoid half lines at the head edge
  return { text: `${cut(s.slice(0, head))}\n…\n${s.slice(s.length - tail).replace(/^[^\n]*\n/, "")}`, trimmed: true, bytes };
}
