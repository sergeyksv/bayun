import { existsSync, openSync, readFileSync, readSync, closeSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { languageRule, SECRET_RE } from "./config.ts";
import { llmFor, type ChatMessage, type ChatResult, type Llm } from "./llm.ts";
import { scanMemory } from "./memory-index.ts";
import { bayunHome, memoryDir } from "./paths.ts";
import { readState, writeSessionsIndex, writeState, wsFile } from "./state.ts";
import type { Workspace } from "./workspace.ts";

/**
 * Light sleep: reads what was added to memory for a workspace since the last nap and
 * rewrites `recap.md` (a rolling digest of recent work) plus one line per session.
 * One model call per batch, no tools; the model never touches files. Host code validates
 * the output before anything is written, and state advances only after a valid write.
 */

export class NapError extends Error {}

export interface NapOptions {
  llm?: Llm;
  now?: Date;
  /** Max characters of new memory per model call. */
  maxChars?: number;
  log?: (msg: string) => void;
}

export interface NapResult {
  calls: number;
  sessions: number;
  bytes: number;
  input: number;
  output: number;
  skipped?: string;
}

interface Chunk {
  file: string; // relative to memory dir
  started: string;
  from: number;
  to: number;
  text: string;
}

const RECAP_MAX = 8000;

function readRange(path: string, from: number, to: number): string {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(to - from);
    readSync(fd, buf, 0, buf.length, from);
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** Byte offset just after the frontmatter. */
function bodyStart(path: string): number {
  const head = readRange(path, 0, Math.min(statSync(path).size, 8192));
  const m = /^---\n[\s\S]*?\n---\n/.exec(head);
  return m ? Buffer.byteLength(m[0]) : 0;
}

/** Pending (unprocessed) memory for the workspace, oldest first. */
export function pendingChunks(ws: Workspace): Chunk[] {
  const st = readState(ws);
  const out: Chunk[] = [];
  for (const r of scanMemory()) {
    if (!r.workspaces?.includes(ws.id)) continue;
    const abs = join(memoryDir(), r.file);
    const size = statSync(abs).size;
    const from = st.nap.cursors[r.file] ?? bodyStart(abs);
    if (size > from) out.push({ file: r.file, started: r.started, from, to: size, text: readRange(abs, from, size) });
  }
  return out.sort((a, b) => a.started.localeCompare(b.started));
}

/** Take chunks up to `max` chars; a too-large chunk is cut at an entry boundary. */
function takeBatch(chunks: Chunk[], max: number): Chunk[] {
  const batch: Chunk[] = [];
  let used = 0;
  while (chunks.length) {
    const c = chunks[0]!;
    if (used + c.text.length <= max) {
      batch.push(chunks.shift()!);
      used += c.text.length;
      continue;
    }
    const room = max - used;
    if (room < max * 0.2 && batch.length) break;
    let cut = c.text.lastIndexOf("\n## t", room);
    if (cut <= 0) cut = room; // single huge entry: cut anyway
    const text = c.text.slice(0, cut);
    const part = { ...c, to: c.from + Buffer.byteLength(text), text };
    chunks[0] = { ...c, from: part.to, text: c.text.slice(cut) };
    batch.push(part);
    break;
  }
  return batch;
}

function instructions(ws: Workspace): string {
  const parts: string[] = [];
  for (const p of [join(bayunHome(), "BAYUN.md"), wsFile(ws, "BAYUN.md")]) {
    if (existsSync(p)) parts.push(readFileSync(p, "utf8").trim());
  }
  return parts.join("\n\n");
}

const system = () => `You are the light sleep (nap) of bayun. You get the previous recap of a working folder (workspace) and new entries from memory: transcripts of a human's sessions with AI agents (the human's messages, the agent's replies, tool calls and their status).

Task 1: a new recap, a short digest of "what has been happening in this workspace lately", so that the agent in the next session does not start from scratch. Sections (headings in the output language):
## What we worked on
## Where we stopped
## Open questions and next steps
## Decisions (made by the human)

Recap rules:
- It is a rolling digest: merge the previous recap with the new entries, drop what is outdated or finished if it no longer matters for continuing the work. At most ~40 lines.
- Only what follows from the entries. Do not invent. If unsure, leave it out.
- Be concrete: files, commands, names, numbers. No filler.
- Decisions: only those the human made or confirmed.
- ${languageRule()}
- You may link to the source: [↗](~/.bayun/memory/<file>#tNNN), with <file> and tNNN exactly as in the entry headers. Link only what matters.
- Never carry over secrets (keys, tokens, passwords).

Task 2: for each session in the input, one line saying what it is about (up to 120 characters). If the session already had a line (given in the input), update it with the new entries.

Answer strictly in this format, with no text outside the tags:
<recap>
...markdown...
</recap>
<session n="1">line</session>
<session n="2">line</session>`;

function buildPrompt(ws: Workspace, recap: string, lines: Record<string, { line: string }>, batch: Chunk[], now: Date): string {
  const parts = [`Workspace: ${ws.root}`, `Now: ${now.toISOString()}`];
  const ins = instructions(ws);
  if (ins) parts.push(`Sleep instructions (from the human):\n${ins}`);
  parts.push(`Previous recap:\n${recap || "(none yet)"}`);
  batch.forEach((c, i) => {
    const prev = lines[c.file]?.line;
    parts.push(
      `=== Session n="${i + 1}" · file ${c.file} · started ${c.started}${c.from > 0 ? " · continued (the start of the session is already in the recap)" : ""}${prev ? ` · previous line: ${prev}` : ""} ===\n${c.text}`,
    );
  });
  return parts.join("\n\n");
}

/** Remove links to memory that do not resolve to an existing file and anchor. */
export function checkLinks(md: string): string {
  return md.replace(/\[([^\]]*)\]\((~\/\.bayun\/memory\/|[^)]*\/\.bayun\/memory\/)([^)#]+)#(t\d+)\)/g, (all, label, _p, file, anchor) => {
    const abs = join(memoryDir(), file);
    if (existsSync(abs) && new RegExp(`^## ${anchor} · `, "m").test(readFileSync(abs, "utf8"))) return `[${label}](~/.bayun/memory/${file}#${anchor})`;
    return label === "↗" ? "" : label;
  });
}

function parseAnswer(text: string, n: number): { recap: string; lines: Map<number, string> } {
  const recap = /<recap>\s*([\s\S]*?)\s*<\/recap>/.exec(text)?.[1]?.trim();
  if (!recap) throw new NapError("no <recap> in the model's answer");
  if (recap.length < 40) throw new NapError("recap too short");
  if (recap.length > RECAP_MAX) throw new NapError(`recap longer than ${RECAP_MAX} characters`);
  const lines = new Map<number, string>();
  for (const m of text.matchAll(/<session n="(\d+)">([\s\S]*?)<\/session>/g)) {
    const i = Number(m[1]);
    if (i >= 1 && i <= n) lines.set(i, m[2]!.replace(/\s+/g, " ").trim().slice(0, 200));
  }
  if (SECRET_RE.test(recap) || [...lines.values()].some((l) => SECRET_RE.test(l))) throw new NapError("the answer looks like it contains a secret; discarded");
  return { recap, lines };
}

export async function nap(ws: Workspace, opts: NapOptions = {}): Promise<NapResult> {
  const now = opts.now ?? new Date();
  const max = opts.maxChars ?? 300_000;
  const log = opts.log ?? (() => {});
  const res: NapResult = { calls: 0, sessions: 0, bytes: 0, input: 0, output: 0 };
  const chunks = pendingChunks(ws);
  if (!chunks.length) return { ...res, skipped: "nothing new in memory" };
  const llm = opts.llm ?? llmFor("nap");
  const touched = new Set<string>();

  while (chunks.length) {
    const batch = takeBatch(chunks, max);
    const st = readState(ws);
    const recapPath = wsFile(ws, "recap.md");
    const prev = existsSync(recapPath) ? readFileSync(recapPath, "utf8").replace(/^<!--[\s\S]*?-->\n*/, "").trim() : "";
    const prompt = buildPrompt(ws, prev, st.sessions, batch, now);
    log(`nap: ${batch.length} session(s), ${(prompt.length / 1024).toFixed(0)} KB → ${llm.model}`);
    const messages: ChatMessage[] = [{ role: "system", content: system() }, { role: "user", content: prompt }];
    let ans: ReturnType<typeof parseAnswer> | undefined;
    let r!: ChatResult;
    for (let attempt = 1; !ans; attempt++) {
      r = await llm.chat({ messages, maxTokens: 6144 });
      res.calls++;
      res.input += r.usage?.input ?? 0;
      res.output += r.usage?.output ?? 0;
      try {
        ans = parseAnswer(r.text, batch.length);
      } catch (err) {
        if (attempt < 2 && !/secret/.test((err as Error).message)) {
          log(`nap: malformed answer (${(err as Error).message}), retrying`);
          messages.push({ role: "assistant", content: r.text }, { role: "user", content: "The answer is not in the required format. Repeat it strictly as <recap>…</recap> followed by <session n=\"…\">…</session> for every session, with no text outside the tags." });
          continue;
        }
        // Keep the raw answer for diagnosis; nothing else is written.
        writeFileSync(wsFile(ws, "nap-error.md"), `<!-- ${now.toISOString()} · finish: ${r.finish ?? "?"} -->\n\n${r.text}\n`);
        throw new NapError(`${(err as Error).message} (finish: ${r.finish ?? "?"}; answer saved to .bayun/nap-error.md)`);
      }
    }

    const bytes = batch.reduce((s, c) => s + (c.to - c.from), 0);
    writeFileSync(recapPath, `<!-- bayun nap · ${now.toISOString()} · ${llm.model}. A retelling, not the source. -->\n\n${checkLinks(ans.recap)}\n`);
    batch.forEach((c, i) => {
      st.nap.cursors[c.file] = c.to;
      const line = ans.lines.get(i + 1);
      if (line) st.sessions[c.file] = { started: c.started, line: checkLinks(line) };
      touched.add(c.file);
    });
    st.nap.last = now.toISOString();
    st.runs.push({ at: now.toISOString(), kind: "nap", model: llm.model, input: r.usage?.input ?? 0, output: r.usage?.output ?? 0, sessions: batch.length, bytes });
    writeState(ws, st);
    writeSessionsIndex(ws, st);
    res.bytes += bytes;
  }
  res.sessions = touched.size;
  return res;
}

