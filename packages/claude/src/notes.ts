import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ensureWorkspace, findSessionFile, MemorySession, type Workspace } from "@bayun/core";
import { claudeHome } from "./index.ts";

/**
 * Claude Code's own memory: notes the agent saved for itself in
 * `~/.claude/projects/<slug>/memory/*.md`. bayun collects them as one append-only memory
 * "session" per project (agent `claude-code-notes`): every new or changed note becomes an
 * entry, a deleted note an entry too. Sleep treats them as leads: knowledge stuck in one
 * agent's private memory that should go where it belongs.
 */

export const NOTES_AGENT = "claude-code-notes";

export interface ClaudeNotesDir {
  slug: string;
  dir: string;
  /** Project folder the notes belong to, or null if it cannot be determined. */
  cwd: string | null;
}

/** Folder of a Claude project: the cwd of any of its logs, else the slug decoded against the disk. */
function projectCwd(pdir: string, slug: string): string | null {
  for (const f of readdirSync(pdir)) {
    if (!f.endsWith(".jsonl")) continue;
    const head = readFileSync(join(pdir, f), "utf8").slice(0, 200_000);
    const m = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(head);
    if (m) return JSON.parse(`"${m[1]}"`);
  }
  return decodeSlug(slug);
}

/** "-home-me-work-my-repo" → "/home/me/work/my-repo", trying "/" and "-" at every dash. */
export function decodeSlug(slug: string): string | null {
  const parts = slug.replace(/^-/, "").split("-");
  const walk = (base: string, i: number): string | null => {
    if (i === parts.length) return existsSync(base) ? base : null;
    for (let j = parts.length; j > i; j--) {
      const name = parts.slice(i, j).join("-");
      const next = `${base}/${name}`;
      if (!existsSync(next)) continue;
      const r = walk(next, j);
      if (r) return r;
    }
    return null;
  };
  return walk("", 0);
}

export function listClaudeNotes(home = claudeHome()): ClaudeNotesDir[] {
  const root = join(home, "projects");
  if (!existsSync(root)) return [];
  const out: ClaudeNotesDir[] = [];
  for (const slug of readdirSync(root)) {
    const pdir = join(root, slug);
    const dir = join(pdir, "memory");
    if (!existsSync(dir) || !statSync(dir).isDirectory()) continue;
    out.push({ slug, dir, cwd: projectCwd(pdir, slug) });
  }
  return out;
}

const sha = (s: string) => createHash("sha1").update(s).digest("hex").slice(0, 8);
const HEADER_RE = /^Claude Code memory note `([^`]+)` · (\w+)(?: · sha ([0-9a-f]{8}))?$/gm;

export type NotesOutcome = "created" | "appended" | "unchanged" | "empty" | "no-workspace";

export function harvestClaudeNotes(n: ClaudeNotesDir, resolve: (cwd: string) => Workspace | null = ensureWorkspace): NotesOutcome {
  const files = readdirSync(n.dir).filter((f) => f.endsWith(".md") && f !== "MEMORY.md").sort();
  const session = sha(n.slug);
  const existing = findSessionFile(NOTES_AGENT, session);
  if (!files.length && !existing) return "empty";
  const ws = n.cwd ? resolve(n.cwd) : null;
  if (!ws) return "no-workspace";

  // Latest known state of every note, from the entries already in memory.
  const known = new Map<string, string>();
  if (existing) for (const m of readFileSync(existing, "utf8").matchAll(HEADER_RE)) known.set(m[1]!, m[2] === "deleted" ? "deleted" : m[3]!);

  const changes: { time: Date; text: string }[] = [];
  for (const f of files) {
    const p = join(n.dir, f);
    const body = readFileSync(p, "utf8").trim();
    const h = sha(body);
    const prev = known.get(f);
    if (prev === h) continue;
    const kind = !prev || prev === "deleted" ? "new" : "updated";
    changes.push({ time: statSync(p).mtime, text: `Claude Code memory note \`${f}\` · ${kind} · sha ${h}\n\n${body}` });
  }
  const now = new Date();
  for (const [f, state] of known) if (state !== "deleted" && !files.includes(f)) changes.push({ time: now, text: `Claude Code memory note \`${f}\` · deleted` });
  if (!changes.length) return "unchanged";

  changes.sort((a, b) => a.time.getTime() - b.time.getTime());
  const s = MemorySession.open({ agent: NOTES_AGENT, session, cwd: n.cwd!, started: changes[0]!.time.toISOString(), workspaces: [ws.id] });
  for (const c of changes) s.append({ kind: "event", time: c.time, text: c.text });
  return existing ? "appended" : "created";
}
