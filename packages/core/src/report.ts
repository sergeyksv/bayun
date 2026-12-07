import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { hostname, release, userInfo } from "node:os";
import { basename, join } from "node:path";
import { getSecret, loadConfig } from "./config.ts";
import { pendingChunks } from "./nap.ts";
import { bayunHome, ensureHome } from "./paths.ts";
import { sleepVerdict } from "./schedule.ts";
import { pendingForSleep } from "./sleep.ts";
import { readState } from "./state.ts";
import type { TickOutcome } from "./tick.ts";
import { registeredWorkspaces } from "./tick.ts";

/**
 * Operational reports to a log server in the office network, opt-in (`bayun report enable <url>`),
 * so the people running bayun can see whether it works on colleagues' machines.
 *
 * Only operation goes out: versions, counts, sizes, tokens, timings, why a sleep waits, and error
 * messages cut to ERROR_LIMIT characters. Never the text of sessions, lore, dreams, recaps or command
 * output. A workspace is named by its folder name only. `bayun report` prints exactly what would be
 * sent, so a colleague can check before agreeing.
 *
 * Delivery is best effort and never slows a tick down for long: events go to a local queue first
 * (`~/.bayun/report-queue.jsonl`), and each tick tries to post the queue with a short timeout; an
 * unreachable server just leaves the queue for the next tick. The queue is capped.
 */

export const ERROR_LIMIT = 300;
const QUEUE_MAX_BYTES = 1_000_000;
const POST_TIMEOUT_MS = 3_000;
const HEARTBEAT_MS = 3_600_000;

/** Secret (env var or secrets.md) with a token the server expects, if it was started with one. */
export const REPORT_TOKEN = "BAYUN_LOG_TOKEN";

export interface ReportEvent {
  kind: "tick" | "heartbeat";
  at: string;
  host: string;
  user: string;
  version: string;
  [k: string]: unknown;
}

const queueFile = () => join(bayunHome(), "report-queue.jsonl");
const stampFile = () => join(bayunHome(), "report-heartbeat");

const cut = (s: string) => (s.length > ERROR_LIMIT ? `${s.slice(0, ERROR_LIMIT)}…` : s);
const ws = (root: string) => basename(root);

let versionCache: string | undefined;
/** bayun's commit, from the checkout the CLI runs in. */
export function bayunVersion(): string {
  if (versionCache) return versionCache;
  try {
    const root = new URL("../../../", import.meta.url).pathname;
    versionCache = execFileSync("git", ["-C", root, "rev-parse", "--short", "HEAD"], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    versionCache = "unknown";
  }
  return versionCache;
}

function base(kind: ReportEvent["kind"], now: Date): ReportEvent {
  let user = "?";
  try {
    user = userInfo().username;
  } catch {}
  return { kind, at: now.toISOString(), host: hostname(), user, version: bayunVersion() };
}

/** What a tick did, or null when it did nothing worth reporting. */
export function tickEvent(results: TickOutcome[], harvest: Record<string, number>, durationMs: number, now = new Date()): ReportEvent | null {
  const naps = results.flatMap((r) =>
    r.action === "nap" && !r.result.skipped
      ? [{ ws: ws(r.ws.root), sessions: r.result.sessions, bytes: r.result.bytes, calls: r.result.calls, input: r.result.input, output: r.result.output }]
      : [],
  );
  const sleeps = results.flatMap((r) =>
    r.action === "sleep"
      ? [
          {
            ws: ws(r.ws.root),
            reason: r.reason,
            steps: r.result.steps,
            stoppedBy: r.result.stoppedBy,
            input: r.result.input,
            output: r.result.output,
            added: r.result.changes.added.length,
            modified: r.result.changes.modified.length,
            removed: r.result.changes.removed.length,
            remainingBytes: r.result.remaining?.bytes ?? 0,
          },
        ]
      : [],
  );
  const errors = results.flatMap((r) =>
    r.action === "error" || r.action === "sleep-error" ? [{ ws: ws(r.ws.root), stage: r.action === "error" ? "nap" : "sleep", message: cut(r.error.message) }] : [],
  );
  const collected = Object.fromEntries(Object.entries(harvest).filter(([k]) => /created|appended|rewritten|error/.test(k)));
  if (!naps.length && !sleeps.length && !errors.length && !Object.keys(collected).length) return null;
  return { ...base("tick", now), durationMs, harvest: collected, naps, sleeps, errors };
}

function bwrapStarts(): boolean {
  const r = spawnSync("bwrap", ["--ro-bind", "/", "/", "--unshare-all", "--die-with-parent", "true"], { stdio: "ignore", timeout: 5000 });
  return r.status === 0;
}

/** The state of this installation: once an hour, so a silent machine is visibly silent. */
export function heartbeatEvent(now = new Date()): ReportEvent {
  const cfg = loadConfig();
  const workspaces = registeredWorkspaces().map((w) => {
    try {
      const st = readState(w);
      const nap = pendingChunks(w);
      const sleep = pendingForSleep(w);
      return {
        ws: ws(w.root),
        napPendingKB: Math.round(nap.reduce((s, c) => s + (c.to - c.from), 0) / 1024),
        sleepPendingKB: Math.round(sleep.reduce((s, p) => s + p.bytes, 0) / 1024),
        lastNap: st.nap.last ?? null,
        lastSleep: st.sleep.last ?? null,
        nextSleep: sleep.length ? sleepVerdict(w, now, cfg).reason : null,
        sleepFailed: st.sleep.failed ? { at: st.sleep.failed.at, rejected: Boolean(st.sleep.failed.rejected), error: cut(st.sleep.failed.error) } : null,
      };
    } catch (e) {
      return { ws: ws(w.root), error: cut((e as Error).message) };
    }
  });
  return {
    ...base("heartbeat", now),
    node: process.version,
    os: `${process.platform} ${release()}`,
    bwrap: bwrapStarts(),
    autoSleep: cfg.tick.autoSleep,
    models: { nap: `${cfg.nap.provider}/${cfg.nap.model}`, sleep: `${cfg.sleep.provider}/${cfg.sleep.model}` },
    workspaces,
  };
}

/** True when the last heartbeat is an hour old (or there was none); remembers this one. */
export function heartbeatDue(now = new Date()): boolean {
  const f = stampFile();
  if (existsSync(f) && now.getTime() - statSync(f).mtimeMs < HEARTBEAT_MS) return false;
  ensureHome();
  writeFileSync(f, now.toISOString() + "\n", { mode: 0o600 });
  return true;
}

/** Queue events and post the queue to the configured server. Returns what happened, for the tick log. */
export async function sendReports(events: ReportEvent[]): Promise<string | undefined> {
  const url = loadConfig().report?.url;
  if (!url) return undefined;
  ensureHome();
  const q = queueFile();
  if (events.length) appendFileSync(q, events.map((e) => JSON.stringify(e) + "\n").join(""), { mode: 0o600 });
  if (!existsSync(q)) return undefined;
  let text = readFileSync(q, "utf8");
  if (text.length > QUEUE_MAX_BYTES) text = text.slice(text.indexOf("\n", text.length - QUEUE_MAX_BYTES) + 1); // keep the newest
  if (!text.trim()) return undefined;
  const token = getSecret(REPORT_TOKEN);
  try {
    const res = await fetch(url.replace(/\/$/, "") + "/ingest", {
      method: "POST",
      headers: { "content-type": "application/x-ndjson", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: text,
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    });
    if (!res.ok) {
      writeFileSync(q, text, { mode: 0o600 });
      return `report: server answered ${res.status}; ${text.split("\n").length - 1} event(s) kept`;
    }
    writeFileSync(q, "", { mode: 0o600 });
    return undefined;
  } catch (e) {
    writeFileSync(q, text, { mode: 0o600 });
    return `report: ${(e as Error).message}; ${text.split("\n").length - 1} event(s) kept for the next tick`;
  }
}
