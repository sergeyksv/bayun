import { readFileSync } from "node:fs";
import { zstdDecompressSync } from "node:zlib";
import type { SessionEvent, SessionHeader } from "./types.ts";

/** Read a dsh session log (`session.v4.jsonl.zstd`): header plus event envelopes. */
export function readSessionLog(path: string): { header: SessionHeader; events: SessionEvent[] } {
  const raw = readFileSync(path);
  const text = path.endsWith(".zstd") ? zstdDecompressSync(raw).toString("utf8") : raw.toString("utf8");
  const lines = text.split("\n").filter(Boolean);
  const header = JSON.parse(lines[0]!) as SessionHeader & { type?: string };
  const events = lines.slice(1).map((l) => JSON.parse(l) as SessionEvent);
  return { header, events };
}
