import { readdirSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { EntryCollector, writeSession, type WriteOutcome } from "@bayun/core";
import { Capture, type CaptureOptions } from "./capture.ts";
import { readSessionLog } from "./harvest.ts";

/** Paths of all dsh session logs (`~/.dsh/sessions/<ws>/<session>/session.v4.jsonl.zstd`). */
export function listDshLogs(dshHome = process.env.DSH_HOME ?? join(homedir(), ".dsh")): string[] {
  const root = join(dshHome, "sessions");
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const w of readdirSync(root))
    for (const s of readdirSync(join(root, w))) {
      const p = join(root, w, s, "session.v4.jsonl.zstd");
      if (existsSync(p)) out.push(p);
    }
  return out;
}

/**
 * Rebuild one session's memory from its dsh log. Idempotent: running it again only appends
 * what is new (or does nothing), so it is safe for live sessions and repeated harvests.
 */
export function importDshLog(path: string, opts: Omit<CaptureOptions, "openSink"> = {}): { id: string; outcome?: WriteOutcome } {
  const { header, events } = readSessionLog(path);
  let collector: EntryCollector | undefined;
  let meta: ReturnType<Capture["meta"]> | undefined;
  const cap: Capture = new Capture({
    ...opts,
    openSink: (m) => {
      meta = m;
      return (collector = new EntryCollector());
    },
  });
  for (const e of events) cap.handle(header, e);
  if (!collector || !meta) return { id: header.id };
  const workspaces = [...meta.workspaces, ...collector.workspaces.filter((w) => !meta!.workspaces.includes(w))];
  return { id: header.id, outcome: writeSession({ ...meta, workspaces }, collector.entries).outcome };
}
