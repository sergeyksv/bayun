import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  ensureWorkspace,
  locateWorkspace,
  resolveWithin,
  type Located,
  toolCallEntry,
  toolResultEntry,
  splitOwnership,
  writeSession,
  type Entry,
  type SessionMeta,
  type Workspace,
  type WriteOutcome,
} from "@bayun/core";

/**
 * Harvests Claude Code session logs (`~/.claude/projects/<slug>/<session>.jsonl`, subagents in
 * `<slug>/<session>/subagents/*.jsonl`) into bayun memory. Read-only on Claude's files.
 * Same memory policy as other agents: what the human wrote and saw.
 */

export function claudeHome(): string {
  return process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
}

export interface ClaudeLog {
  path: string;
  subagent: boolean;
}

export function listClaudeLogs(home = claudeHome()): ClaudeLog[] {
  const root = join(home, "projects");
  if (!existsSync(root)) return [];
  const out: ClaudeLog[] = [];
  for (const proj of readdirSync(root)) {
    const pdir = join(root, proj);
    if (!statSync(pdir).isDirectory()) continue;
    for (const f of readdirSync(pdir)) {
      const p = join(pdir, f);
      if (f.endsWith(".jsonl")) out.push({ path: p, subagent: false });
      else if (statSync(p).isDirectory() && existsSync(join(p, "subagents")))
        for (const s of readdirSync(join(p, "subagents"))) if (s.endsWith(".jsonl")) out.push({ path: join(p, "subagents", s), subagent: true });
    }
  }
  return out;
}

type Block = { type: string; text?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; content?: unknown; is_error?: boolean };

const INJECTED_PREFIXES = ["<task-notification", "<system-reminder>", "<local-command", "Another Claude session", "This session is being continued"];

function stripReminders(s: string): string {
  return s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as Block[]).filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n\n");
}

/** A user record typed by the human (not a tool result, reminder, notification or summary). */
function humanText(o: any): string | null {
  if (o.isMeta || o.isCompactSummary || o.isVisibleInTranscriptOnly) return null;
  const c = o.message?.content;
  if (Array.isArray(c) && c.some((b: Block) => b?.type === "tool_result")) return null;
  const kind = o.origin?.kind;
  if (kind && kind !== "human") return null;
  const raw = textOf(c);
  if (!kind && INJECTED_PREFIXES.some((p) => raw.startsWith(p))) return null;
  const text = stripReminders(raw);
  return text || null;
}

function slashCommand(text: string): string | null {
  const m = /^<command-name>([^<]+)<\/command-name>/.exec(text);
  if (!m) return null;
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim();
  return `command ${m[1]}${args ? ` ${args}` : ""}`;
}

export interface ParsedSession {
  meta: SessionMeta;
  entries: Entry[];
}

/** Translate one Claude Code log into memory metadata and entries. */
/**
 * `locate` maps a directory to its workspace root without creating anything; `resolve` creates (or
 * finds) the workspace and is called only for the roots that own the session (see splitOwnership).
 */
export function parseClaudeLog(
  log: ClaudeLog,
  resolve: (cwd: string) => Workspace | null = ensureWorkspace,
  locate: (cwd: string) => Located | null = locateWorkspace,
): ParsedSession | null {
  const lines = readFileSync(log.path, "utf8").split("\n");
  const entries: Entry[] = [];
  const toolNames = new Map<string, string>();
  const roots: Located[] = []; // in the order the session reached them
  const counts = new Map<string, number>(); // entries per root
  let curRoot: string | undefined;
  let cwd: string | undefined;
  let start: Located | null = null;
  let first = true;
  let startedInWs = true; // false when the session started in the home directory
  let started: string | undefined;
  let sessionId: string | undefined;

  const useCwd = (dir: string, time: Date, announce: boolean) => {
    if (dir === cwd) return;
    if (announce) entries.push({ kind: "event", time, text: `cwd → \`${dir}\`` });
    cwd = dir;
    const at = resolveWithin(start, dir, locate);
    if (first) {
      first = false;
      startedInWs = at !== null;
    }
    start ??= at;
    curRoot = at?.root;
    if (at && !roots.some((r) => r.root === at.root)) roots.push(at);
  };
  const push = (e: Entry) => {
    entries.push(e);
    if (curRoot) counts.set(curRoot, (counts.get(curRoot) ?? 0) + 1);
  };

  lines.forEach((line, i) => {
    if (!line.trim()) return;
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      return; // a partially written last line of a live session
    }
    if (o.type !== "user" && o.type !== "assistant") return;
    const time = new Date(o.timestamp ?? Date.now());
    sessionId ??= o.sessionId;
    started ??= time.toISOString();
    if (typeof o.cwd === "string") useCwd(o.cwd, time, entries.length > 0);
    const content = o.message?.content;

    if (o.type === "assistant") {
      if (!Array.isArray(content)) return;
      for (const b of content as Block[]) {
        if (b.type === "text" && b.text?.trim()) push({ kind: "assistant", time, text: b.text });
        else if (b.type === "tool_use" && b.id) {
          toolNames.set(b.id, b.name ?? "?");
          push(toolCallEntry(time, b.name ?? "?", b.id, b.input));
        }
        // thinking blocks are skipped: the operator usually does not see them
      }
      return;
    }

    if (Array.isArray(content) && content.some((b: Block) => b?.type === "tool_result")) {
      for (const b of content as Block[]) {
        if (b.type !== "tool_result" || !b.tool_use_id) continue;
        const tool = toolNames.get(b.tool_use_id) ?? "?";
        push(toolResultEntry({ time, tool, callId: b.tool_use_id, output: textOf(b.content), isError: Boolean(b.is_error), ref: `line ${i + 1}` }));
      }
      return;
    }

    const text = humanText(o);
    if (!text) return;
    const cmd = slashCommand(text);
    if (cmd) push({ kind: "event", time, text: cmd });
    else if (log.subagent) push({ kind: "event", time, text: `task from the parent agent:\n\n${text}` });
    else push({ kind: "user", time, text });
  });

  if (!entries.length || !started || !cwd) return null;
  const id = log.subagent ? `${sessionId ?? "?"}/${basename(log.path, ".jsonl")}` : (sessionId ?? basename(log.path, ".jsonl"));
  const split = splitOwnership(
    roots.map((r) => r.root),
    counts,
    startedInWs,
  );
  const byRoot = new Map(roots.map((r) => [r.root, r]));
  // Owners get a workspace (created if needed); a folder only passed through is noted when it already is one.
  const ids = (list: string[], create: boolean) =>
    [...new Set(list.flatMap((root) => {
      const at = byRoot.get(root)!;
      const ws = at.ws ?? (create ? resolve(root) : null);
      return ws ? [ws.id] : [];
    }))];
  const own = { workspaces: ids(split.workspaces, true), touched: ids(split.touched, false) };
  const meta: SessionMeta = {
    agent: "claude-code",
    session: id,
    cwd: firstCwd(lines) ?? cwd,
    started,
    workspaces: own.workspaces,
    ...(own.touched.length ? { touched: own.touched } : {}),
    // No commit: HEAD at harvest time is not the commit the session started on.
    ...(log.subagent ? { subagent: true, parent: basename(dirname(dirname(log.path))) } : {}),
  };
  return { meta, entries };
}

function firstCwd(lines: string[]): string | undefined {
  for (const l of lines) {
    const m = /"cwd":"([^"]+)"/.exec(l);
    if (m) return m[1];
  }
  return undefined;
}

/** Harvest one log into memory (idempotent). */
export function harvestClaudeLog(log: ClaudeLog, resolve?: (cwd: string) => Workspace | null): WriteOutcome | "empty" {
  const s = parseClaudeLog(log, resolve);
  if (!s) return "empty";
  return writeSession(s.meta, s.entries).outcome;
}
export * from "./notes.ts";
