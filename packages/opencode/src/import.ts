import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
 * Harvests opencode (v2) sessions into bayun memory. opencode keeps them in one sqlite database
 * (`~/.local/share/opencode/opencode.db`): a row per session, message and message part. Read
 * read-only: a WAL database gives a consistent snapshot to readers, so a session that is running
 * right now is imported as far as it got.
 *
 * What is kept is what the human wrote and saw, the same policy as the other agents: the human's
 * messages, the agent's replies, tool calls with their status and output. Reasoning parts are
 * dropped (as Claude Code's thinking is), because the operator does not see them.
 */

export interface OpencodeHome {
  /** Database path. */
  db: string;
  /** Write-ahead log: opencode lands messages here first, so its mtime is part of "did anything change". */
  wal: string;
}

export function opencodeHome(dataHome = process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share")): OpencodeHome {
  const dir = join(dataHome, "opencode");
  return { db: join(dir, "opencode.db"), wal: join(dir, "opencode.db-wal") };
}

export interface OpencodeSession {
  id: string;
  directory: string;
  parent?: string;
  title?: string;
  created: number;
}

export interface ImportSummary {
  sessions: number;
  outcomes: Record<WriteOutcome | "empty" | "no-directory" | "error", number>;
}

type Resolve = (cwd: string) => Workspace | null;

interface MessageRow {
  id: string;
  type: string;
  seq: number;
  time_created: number;
  data: string;
}

interface PartRow {
  ordinal: number;
  type: string;
  call_id: string | null;
  data: string;
}

const parse = (s: string): Record<string, any> => {
  try {
    return JSON.parse(s) as Record<string, any>;
  } catch {
    return {}; // a part being written right now
  }
};

function textOfContent(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter((c): c is { type: string; text: string } => c?.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n");
}

/** One session's entries, in the order the session happened. */
function entriesOf(db: DatabaseSync, session: OpencodeSession): Entry[] {
  const messages = db
    .prepare("select id, type, seq, time_created, data from session_message where session_id = ? order by seq, time_created")
    .all(session.id) as unknown as MessageRow[];
  const parts = db.prepare("select ordinal, type, call_id, data from session_part where message_id = ? order by ordinal");

  const entries: Entry[] = [];
  for (const m of messages) {
    const data = parse(m.data);
    const at = new Date(typeof data.time?.created === "number" ? data.time.created : m.time_created);
    if (m.type === "user") {
      const text = typeof data.text === "string" ? data.text.trim() : "";
      if (!text) continue;
      entries.push(session.parent ? { kind: "event", time: at, text: `task from the parent agent:\n\n${text}` } : { kind: "user", time: at, text });
      continue;
    }
    if (m.type !== "assistant") continue; // idle markers and other control messages carry no work
    for (const p of parts.all(m.id) as unknown as PartRow[]) {
      const part = parse(p.data);
      if (p.type === "text") {
        const text = typeof part.text === "string" ? part.text.trim() : "";
        if (text) entries.push({ kind: "assistant", time: at, text });
        continue;
      }
      if (p.type !== "tool") continue; // reasoning: the human does not see it
      const callId = typeof part.id === "string" ? part.id : p.call_id ?? undefined;
      const tool = typeof part.name === "string" ? part.name : "?";
      const state = (part.state ?? {}) as Record<string, any>;
      const started = typeof part.time?.created === "number" ? new Date(part.time.created) : at;
      entries.push(toolCallEntry(started, tool, callId, state.input));
      if (!state.status) continue; // a call the agent never ran
      const finished = typeof part.time?.completed === "number" ? new Date(part.time.completed) : started;
      const exit = state.metadata?.exit;
      entries.push(
        toolResultEntry({
          time: finished,
          tool,
          callId,
          output: textOfContent(state.content),
          isError: state.status === "error",
          exitCode: typeof exit === "number" ? exit : undefined,
          ref: `seq ${m.seq}`,
        }),
      );
    }
  }
  return entries;
}

/** Import one session (idempotent: only what is new gets appended). */
export function importOpencodeSession(
  db: DatabaseSync,
  session: OpencodeSession,
  resolve: Resolve = ensureWorkspace,
): { outcome: WriteOutcome | "empty" | "no-directory"; bodyReplaced?: boolean } {
  // A workspace for a folder that no longer exists would recreate it and collect nothing useful.
  if (!session.directory || !existsSync(session.directory)) return { outcome: "no-directory" };
  const ws = resolve(session.directory);
  if (!ws) return { outcome: "no-directory" };
  const entries = entriesOf(db, session);
  if (!entries.length) return { outcome: "empty" };
  const meta: SessionMeta = {
    agent: "opencode",
    session: session.id,
    cwd: session.directory,
    started: new Date(session.created).toISOString(),
    workspaces: [ws.id],
    ...(session.parent ? { subagent: true, parent: session.parent } : {}),
  };
  const r = writeSession(meta, entries);
  return { outcome: r.outcome, bodyReplaced: r.bodyReplaced };
}

export function listOpencodeSessions(db: DatabaseSync): OpencodeSession[] {
  const rows = db
    .prepare("select id, directory, parent_id, title, time_created from session_v2 order by time_created")
    .all() as unknown as { id: string; directory: string; parent_id: string | null; title: string | null; time_created: number }[];
  return rows.map((r) => ({
    id: r.id,
    directory: r.directory,
    created: r.time_created,
    ...(r.parent_id ? { parent: r.parent_id } : {}),
    ...(r.title ? { title: r.title } : {}),
  }));
}

/**
 * Import every session in the database. Full pass by design: a pass over the whole opencode database
 * costs milliseconds (a handful of rows per session, nothing like Claude Code's jsonl), and unlike a
 * watermark it also notices a session whose history was edited or cut — which is what a rewind does.
 */
export function importOpencodeDb(dbPath = opencodeHome().db, resolve: Resolve = ensureWorkspace): ImportSummary {
  const summary: ImportSummary = { sessions: 0, outcomes: { created: 0, appended: 0, rewritten: 0, unchanged: 0, empty: 0, "no-directory": 0, error: 0 } };
  if (!existsSync(dbPath)) return summary;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    for (const session of listOpencodeSessions(db)) {
      summary.sessions += 1;
      try {
        summary.outcomes[importOpencodeSession(db, session, resolve).outcome] += 1;
      } catch (e) {
        summary.outcomes.error += 1;
        console.error(`opencode ${session.id}: ${(e as Error).message}`);
      }
    }
  } finally {
    db.close();
  }
  return summary;
}
