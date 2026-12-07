import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parseMd, parseMdLenient, renderMd } from "./frontmatter.ts";
import { scanMemory } from "./memory-index.ts";
import { memoryDir, WS_DIR } from "./paths.ts";
import { DREAM_STATUSES, writeOutputIndexes } from "./sleep.ts";
import type { Workspace } from "./workspace.ts";

/**
 * Operational access for working agents, shared by every integration (dsh tools, Claude Code
 * hook/MCP, CLI): what is pushed at session start, and search/read/dreams on demand.
 */

const outDir = (ws: Workspace) => join(ws.root, WS_DIR);

function read(p: string): string {
  return existsSync(p) ? readFileSync(p, "utf8") : "";
}

function mdTree(dir: string, base = dir): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? mdTree(p, base) : f.endsWith(".md") ? [relative(base, p)] : [];
  });
}

export interface LoreItem {
  file: string;
  title: string;
  summary: string;
}

export function loreItems(ws: Workspace): LoreItem[] {
  const dir = join(outDir(ws), "lore");
  return mdTree(dir)
    .filter((f) => f !== "INDEX.md")
    .sort()
    .map((f) => {
      const { data } = parseMdLenient<Record<string, any>>(read(join(dir, f)));
      return { file: f, title: String(data.title ?? f), summary: String(data.summary ?? "") };
    });
}

export interface Dream {
  id: string;
  file: string;
  title: string;
  status: string;
  action: string;
  confidence?: string;
  body: string;
  data: Record<string, any>;
}

export function listDreams(ws: Workspace, status?: string): Dream[] {
  const dir = join(outDir(ws), "dreams");
  return mdTree(dir)
    .filter((f) => /^D\d{4}-/.test(f))
    .sort()
    .map((f) => {
      const { data, body } = parseMdLenient<Record<string, any>>(read(join(dir, f)));
      return { id: String(data.id), file: f, title: String(data.title ?? ""), status: String(data.status ?? "new"), action: String(data.action ?? ""), confidence: data.confidence, body, data };
    })
    .filter((d) => !status || d.status === status);
}

/** Text pushed into the agent's context at session start. Empty when the workspace has nothing yet. */
/** How the agent reaches the access layer: native tools (dsh) or the CLI (Claude Code). */
export interface AccessNames {
  search: string;
  read: string;
  dreams: string;
}
export const TOOL_NAMES: AccessNames = { search: "bayun_search", read: "bayun_read", dreams: "bayun_dreams" };
export const CLI_NAMES: AccessNames = { search: "bayun search <words>", read: "bayun read <file#tNNN>", dreams: "bayun dreams" };

export function sessionContext(ws: Workspace, names: AccessNames = TOOL_NAMES): string {
  const dir = outDir(ws);
  const recap = read(join(dir, "recap.md")).replace(/^<!--[\s\S]*?-->\s*/, "").trim();
  const lore = loreItems(ws);
  const open = listDreams(ws, "new").length;
  if (!recap && !lore.length && !open) return "";

  const parts = [`# bayun: workspace memory \`${ws.root}\``];
  if (recap) parts.push(`## Recap: recent work\n\n${recap}`);
  if (lore.length)
    parts.push(
      `## Lore: what is known about this workspace\n\nFiles in \`${join(dir, "lore")}/\`. Open the relevant one before acting in its area.\n\n${lore.map((l) => `- ${l.title} — ${l.summary} (\`${l.file}\`)`).join("\n")}`,
    );
  if (open) parts.push(`## Dreams\n\nOpen proposals from sleep: ${open}. Do not act on them on your own; the human reviews them separately (\`${names.dreams}\`).`);
  parts.push(
    "## Rules\n\nrecap and lore are a retelling written during sleep from transcripts of past sessions (memory). Use them to get oriented. " +
      `If a fact matters for a decision or looks doubtful, check the source: \`${names.read}\` with the \`file#tNNN\` link. ` +
      `If lore does not have what you need, search past sessions: \`${names.search}\`.`,
  );
  return parts.join("\n\n");
}

export interface SearchHit {
  source: "lore" | "memory";
  /** lore: file under lore/; memory: "<file>#tNNN". */
  ref: string;
  title: string;
  snippet: string;
  time?: string;
}

const ENTRY_SPLIT = /^(?=## t\d+ · )/m;

function snippet(text: string, terms: string[], width = 320): string {
  const low = text.toLowerCase();
  const at = Math.max(0, Math.min(...terms.map((t) => low.indexOf(t)).filter((i) => i >= 0)));
  const from = Math.max(0, at - width / 3);
  return (from > 0 ? "…" : "") + text.slice(from, from + width).replace(/\s+/g, " ").trim() + (from + width < text.length ? "…" : "");
}

/** Case-insensitive search over the workspace's lore and its sessions in memory. All terms must match. */
export function search(ws: Workspace, query: string, limit = 12): SearchHit[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const has = (t: string) => {
    const low = t.toLowerCase();
    return terms.every((x) => low.includes(x));
  };
  const hits: SearchHit[] = [];
  const loreDir = join(outDir(ws), "lore");
  for (const l of loreItems(ws)) {
    const text = read(join(loreDir, l.file));
    if (has(text)) hits.push({ source: "lore", ref: l.file, title: l.title, snippet: snippet(parseMd(text).body, terms) });
  }
  const mem: SearchHit[] = [];
  for (const r of scanMemory()) {
    if (!r.workspaces?.includes(ws.id) && !(r as any).touched?.includes(ws.id)) continue;
    const text = read(join(memoryDir(), r.file));
    for (const e of parseMd(text).body.split(ENTRY_SPLIT)) {
      if (!has(e)) continue;
      const m = /^## (t\d+) · (\S+) · (.*)$/m.exec(e);
      if (!m) continue;
      mem.push({ source: "memory", ref: `${r.file}#${m[1]}`, title: `${r.agent} · ${m[3]}`, snippet: snippet(e.replace(/^## .*\n/, ""), terms), time: m[2] });
    }
  }
  mem.sort((a, b) => (b.time ?? "").localeCompare(a.time ?? ""));
  return [...hits, ...mem].slice(0, limit);
}

/**
 * Read a memory entry with surrounding entries. `ref` is "<file>#tNNN"; the file may be given
 * relative to the memory dir or as "~/.bayun/memory/<file>".
 */
export function readEntry(ref: string, around = 2, maxChars = 12_000): string {
  const m = /^(?:.*\/\.bayun\/memory\/)?([^#]+)#(t\d+)$/.exec(ref.trim());
  if (!m) throw new Error(`a reference must look like <file>#tNNN, got: ${ref}`);
  const [, file, anchor] = m;
  const abs = join(memoryDir(), file!);
  if (!abs.startsWith(memoryDir() + "/") || !existsSync(abs)) throw new Error(`no such memory file: ${file}`);
  const { data, body } = parseMd<Record<string, any>>(read(abs));
  const entries = body.split(ENTRY_SPLIT);
  const i = entries.findIndex((e) => e.startsWith(`## ${anchor} · `));
  if (i < 0) throw new Error(`no entry ${anchor} in ${file}`);
  const slice = entries.slice(Math.max(0, i - around), i + around + 1).join("");
  const head = `[${data.agent} · session ${data.session} · cwd ${data.cwd}]\n`;
  return head + (slice.length > maxChars ? slice.slice(0, maxChars) + "\n…[truncated]" : slice);
}

export type DreamDecision = "accept" | "reject" | "done" | "reopen";

const DECISION_STATUS: Record<DreamDecision, (typeof DREAM_STATUSES)[number]> = { accept: "accepted", reject: "rejected", done: "done", reopen: "new" };

/** Record a human decision on a dream (status + a dated note in frontmatter `decisions`), then refresh the index. */
export function decideDream(ws: Workspace, id: string, decision: DreamDecision, note = "", now = new Date()): Dream {
  const d = listDreams(ws).find((x) => x.id === id);
  if (!d) throw new Error(`no dream ${id}`);
  if (decision === "reject" && !note.trim()) throw new Error("rejecting needs a reason: sleep will take it into account next time");
  const status = DECISION_STATUS[decision];
  const day = now.toISOString().slice(0, 10);
  const decisions = Array.isArray(d.data.decisions) ? [...d.data.decisions] : [];
  decisions.push({ date: day, status, ...(note.trim() ? { note: note.trim() } : {}) });
  const data = { ...d.data, status, updated: day, decisions };
  const body = d.body.trimEnd();
  writeFileSync(join(outDir(ws), "dreams", d.file), renderMd(data, `${body.startsWith("\n") ? "" : "\n"}${body}\n`));
  writeOutputIndexes(outDir(ws));
  return listDreams(ws).find((x) => x.id === id)!;
}

export function formatDream(d: Dream): string {
  const decisions = Array.isArray(d.data.decisions)
    ? `\nDecisions:\n${d.data.decisions.map((x: any) => `- ${x.date}: ${x.status}${x.note ? ` (${x.note})` : ""}`).join("\n")}\n`
    : "";
  return `# ${d.id} · ${d.title}\n\nstatus: ${d.status} · action: ${d.action}${d.confidence ? ` · confidence: ${d.confidence}` : ""}\n${d.body}${decisions}`;
}
