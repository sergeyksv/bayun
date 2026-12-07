import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { nap, pendingChunks, type NapOptions, type NapResult } from "./nap.ts";
import { memoryDir } from "./paths.ts";
import { sleepVerdict } from "./schedule.ts";
import { sleep, SleepError, type SleepOptions, type SleepResult } from "./sleep.ts";
import { readState, writeState, wsFile } from "./state.ts";
import { findWorkspaceById, registryEntries, type Workspace } from "./workspace.ts";

/**
 * One scheduler pass (run by a timer every few minutes): for every registered workspace,
 * nap when there is unprocessed memory and that memory has been quiet for `tick.idleMinutes`;
 * then deep-sleep at most one workspace whose sleep is due and allowed (see schedule.ts).
 * Stateless: everything it needs is in files. A per-workspace lock prevents overlapping runs.
 */

export function registeredWorkspaces(): Workspace[] {
  return registryEntries().flatMap((w) => {
    const ws = findWorkspaceById(w.id);
    return ws ? [ws] : [];
  });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Run `fn` holding `<ws>/.bayun/.lock`; returns null if another live process holds it. */
export async function withLock<T>(ws: Workspace, fn: () => Promise<T>): Promise<T | null> {
  const lock = wsFile(ws, ".lock");
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(lock, "wx");
      writeSync(fd, String(process.pid));
      closeSync(fd);
      try {
        return await fn();
      } finally {
        unlinkSync(lock);
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const pid = Number(readFileSync(lock, "utf8"));
      if (pid && alive(pid)) return null;
      unlinkSync(lock); // stale lock from a dead process
    }
  }
  return null;
}

export type TickOutcome =
  | { ws: Workspace; action: "idle-wait"; quietMinutes: number }
  | { ws: Workspace; action: "nothing" }
  | { ws: Workspace; action: "locked" }
  | { ws: Workspace; action: "nap"; result: NapResult }
  | { ws: Workspace; action: "sleep"; reason: string; result: SleepResult }
  | { ws: Workspace; action: "sleep-error"; reason: string; error: Error }
  | { ws: Workspace; action: "error"; error: Error };

/**
 * A deep sleep started by the timer. Its outcome is written down: a failure makes the scheduler back
 * off (an error for an hour, a rejected result until the next regular sleep) instead of paying for the
 * same failure every five minutes; a good run clears it.
 */
async function scheduledSleep(ws: Workspace, now: Date, opts: SleepOptions): Promise<SleepResult> {
  try {
    const r = await sleep(ws, { ...opts, now });
    const st = readState(ws);
    if (st.sleep.failed) {
      delete st.sleep.failed;
      writeState(ws, st);
    }
    return r;
  } catch (e) {
    const st = readState(ws);
    st.sleep.failed = { at: now.toISOString(), error: (e as Error).message.slice(0, 500), ...(e instanceof SleepError ? { rejected: true } : {}) };
    writeState(ws, st);
    throw e;
  }
}

export async function tick(opts: { now?: Date; nap?: NapOptions; sleep?: SleepOptions; force?: boolean; noSleep?: boolean } = {}): Promise<TickOutcome[]> {
  const now = opts.now ?? new Date();
  const { idleMinutes } = loadConfig().tick;
  const out: TickOutcome[] = [];
  for (const ws of registeredWorkspaces()) {
    try {
      const pending = pendingChunks(ws);
      if (!pending.length) {
        out.push({ ws, action: "nothing" });
        continue;
      }
      const lastWrite = Math.max(...pending.map((c) => statSync(join(memoryDir(), c.file)).mtimeMs));
      const quiet = (now.getTime() - lastWrite) / 60000;
      if (quiet < idleMinutes && !opts.force) {
        out.push({ ws, action: "idle-wait", quietMinutes: Math.floor(quiet) });
        continue;
      }
      const result = await withLock(ws, () => nap(ws, { ...opts.nap, now }));
      out.push(result ? { ws, action: "nap", result } : { ws, action: "locked" });
    } catch (error) {
      out.push({ ws, action: "error", error: error as Error });
    }
  }
  // Deep sleep: one workspace per tick at most, since a run takes minutes. The rest wait for later ticks.
  if (opts.noSleep || !loadConfig().tick.autoSleep) return out;
  for (const ws of registeredWorkspaces()) {
    let reason: string;
    try {
      const v = sleepVerdict(ws, now);
      if (!v.due) continue;
      reason = v.reason;
    } catch (error) {
      out.push({ ws, action: "error", error: error as Error });
      continue;
    }
    try {
      const result = await withLock(ws, () => scheduledSleep(ws, now, opts.sleep ?? {}));
      if (!result) continue; // napping or sleeping by hand right now: try another workspace
      out.push({ ws, action: "sleep", reason, result });
    } catch (error) {
      out.push({ ws, action: "sleep-error", reason, error: error as Error });
    }
    break;
  }
  return out;
}
