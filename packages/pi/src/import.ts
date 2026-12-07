import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  ensureWorkspace,
  toolCallEntry,
  toolResultEntry,
  writeSession,
  type Entry,
  type SessionMeta,
  type Workspace,
  type WriteOutcome,
} from "@bayun/core";

/**
 * Harvests pi sessions into bayun memory. pi writes one JSONL file per session under
 * `~/.pi/agent/sessions/--<cwd>--/<timestamp>_<id>.jsonl` (or `$PI_CODING_AGENT_DIR/sessions`).
 * The file only grows: entries form a tree through `id`/`parentId`, and going back with `/tree` adds
 * a new branch at the end of the same file instead of editing it. So file order is append-only, and
 * the memory file is appended to as well, abandoned branches included: they are part of what happened.
 * A jump back is marked with an event, so a reader knows the next message does not follow the last.
 *
 * What is kept follows the policy of the other agents: the human's messages, the agent's replies, tool
 * calls with their status, and commands the human ran with `!`. Thinking is dropped (the operator does
 * not see it), and so are system messages and extension messages: bayun's own recap reaches pi as a
 * system-prompt section, and collecting it back into memory would feed memory with its own retelling.
 */

export function piAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

/** Every session log, oldest folder first. */
export function listPiLogs(agentDir = piAgentDir()): string[] {
  const root = join(agentDir, "sessions");
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const dir of readdirSync(root).sort()) {
    const d = join(root, dir);
    if (!statSync(d).isDirectory()) continue;
    for (const f of readdirSync(d).sort()) if (f.endsWith(".jsonl")) out.push(join(d, f));
  }
  return out;
}

type Resolve = (cwd: string) => Workspace | null;

interface Header {
  id: string;
  cwd: string;
  timestamp: string;
  parentSession?: string;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((c) => (c?.type === "text" && typeof c.text === "string" ? c.text : c?.type === "image" ? "[image]" : ""))
    .filter(Boolean)
    .join("\n");
}

export interface PiSession {
  meta: Omit<SessionMeta, "workspaces">;
  entries: Entry[];
}

/** Parse a pi session log. A line being written right now is skipped and read on the next harvest. */
export function parsePiLog(path: string): PiSession | null {
  let header: Header | undefined;
  const entries: Entry[] = [];
  let lastId: string | undefined;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let o: Record<string, any>;
    try {
      o = JSON.parse(line);
    } catch {
      break; // a partial last line: everything after it is not there yet either
    }
    if (o.type === "session") {
      header = { id: String(o.id), cwd: String(o.cwd ?? ""), timestamp: String(o.timestamp), parentSession: o.parentSession };
      continue;
    }
    const time = new Date(o.timestamp ?? Date.now());
    // The previous entry in the file is the parent unless the human went back in the tree.
    const branched = lastId !== undefined && o.parentId != null && o.parentId !== lastId && entries.length > 0;
    if (typeof o.id === "string") lastId = o.id;
    if (o.type === "branch_summary") {
      const summary = typeof o.summary === "string" ? o.summary.trim() : "";
      entries.push({ kind: "event", time, text: `went back to an earlier point of the session (/tree)${summary ? `; pi's summary of the branch left:\n\n${summary}` : ""}` });
      continue;
    }
    if (o.type !== "message" || !o.message) continue;
    const m = o.message as Record<string, any>;
    const before = entries.length;
    switch (m.role) {
      case "user": {
        const text = textOf(m.content).trim();
        if (text) entries.push({ kind: "user", time, text });
        break;
      }
      case "assistant": {
        for (const c of Array.isArray(m.content) ? m.content : []) {
          if (c?.type === "text" && typeof c.text === "string" && c.text.trim()) entries.push({ kind: "assistant", time, text: c.text.trim() });
          else if (c?.type === "toolCall") entries.push(toolCallEntry(time, String(c.name ?? "?"), c.id, c.arguments));
        }
        if (m.stopReason === "error" && typeof m.errorMessage === "string") entries.push({ kind: "event", time, text: `model error: ${m.errorMessage}` });
        break;
      }
      case "toolResult":
        entries.push(
          toolResultEntry({ time, tool: String(m.toolName ?? "?"), callId: m.toolCallId, output: textOf(m.content), isError: Boolean(m.isError), ref: `entry ${o.id}` }),
        );
        break;
      case "bashExecution": {
        // `!command` typed by the human: their own action, kept like a tool call they made.
        entries.push(toolCallEntry(time, "human_bash", undefined, { command: m.command }));
        entries.push(
          toolResultEntry({
            time,
            tool: "human_bash",
            output: String(m.output ?? ""),
            isError: Boolean(m.cancelled),
            exitCode: typeof m.exitCode === "number" ? m.exitCode : undefined,
            ref: `entry ${o.id}`,
          }),
        );
        break;
      }
      default:
        break; // system prompts, extension messages, summaries: not the session's own words
    }
    if (branched && entries.length > before)
      entries.splice(before, 0, { kind: "event", time, text: "went back to an earlier point of the session (/tree); what follows continues from there, not from the entry above" });
  }
  if (!header?.cwd) return null;
  return {
    meta: {
      agent: "pi",
      session: header.id,
      cwd: header.cwd,
      started: new Date(header.timestamp).toISOString(),
      ...(header.parentSession ? { parent: basename(header.parentSession, ".jsonl").replace(/^.*_/, "") } : {}),
    },
    entries,
  };
}

/** Import one session log (idempotent: only what is new gets appended). */
export function importPiLog(path: string, resolve: Resolve = ensureWorkspace): WriteOutcome | "empty" | "no-directory" {
  const s = parsePiLog(path);
  if (!s) return "empty";
  // A workspace for a folder that no longer exists would recreate it and collect nothing useful.
  if (!existsSync(s.meta.cwd)) return "no-directory";
  const ws = resolve(s.meta.cwd);
  if (!ws) return "no-directory";
  if (!s.entries.length) return "empty";
  return writeSession({ ...s.meta, workspaces: [ws.id] }, s.entries).outcome;
}
