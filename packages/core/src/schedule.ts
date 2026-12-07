import { statSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, type BayunConfig, type ProviderConfig } from "./config.ts";
import { memoryDir } from "./paths.ts";
import { pendingForSleep, SLEEP_MAX_BYTES } from "./sleep.ts";
import { readState } from "./state.ts";
import type { Workspace } from "./workspace.ts";

/**
 * When deep sleep runs on its own. Not at a fixed hour: a laptop that was off at night would simply
 * miss it. Instead every tick asks whether sleep is *due* and *allowed*, so a missed night is caught up
 * at the first allowed moment after the computer is back.
 *
 * Due: there is memory deep sleep has not read, and the last sleep is `tick.sleepEveryHours` old (or
 * there was none), or the backlog is larger than one run takes.
 * Allowed: the memory has been quiet for `tick.idleMinutes`; the sleep provider is not in its peak
 * hours (DeepSeek bills peak hours double, see KNOWN_PEAK); fewer than `tick.sleepRunsPerDay` sleeps in
 * the last 24 hours; and no recent failure (a rejected run waits `sleepEveryHours`, an error an hour),
 * so a broken setup does not burn tokens every five minutes.
 */

/**
 * Peak hours of providers that price by time of day, by API host, used when the provider's config has
 * no `peak` of its own. DeepSeek (api-docs.deepseek.com/quick_start/pricing, checked 2026-12-07):
 * "Off-peak rates are half of the peak rates. Peak hours are 01:00 - 04:00 and 06:00 - 10:00 UTC,
 * Monday through Friday, excluding Chinese public holidays." Holidays are not modelled: treating them
 * as peak only makes a sleep wait.
 */
export const KNOWN_PEAK: Record<string, string[]> = {
  "api.deepseek.com": ["Mon-Fri 01:00-04:00", "Mon-Fri 06:00-10:00"],
};

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** Peak windows of a provider, in UTC, as `"Mon-Fri 01:00-04:00"`; `peak: []` in config turns them off. */
export function peakWindows(p: ProviderConfig | undefined): string[] {
  if (!p) return [];
  if (p.peak) return p.peak;
  try {
    return KNOWN_PEAK[new URL(p.baseURL).host] ?? [];
  } catch {
    return [];
  }
}

function dayIndex(name: string): number {
  const i = DAYS.findIndex((d) => d.toLowerCase() === name.slice(0, 3).toLowerCase());
  if (i < 0) throw new Error(`unknown day "${name}" in a peak window`);
  return i;
}

/** Days a window covers: "Mon-Fri", "Sat,Sun", "Mon" or "*" (every day). */
function daysOf(spec: string): Set<number> {
  if (spec === "*") return new Set([0, 1, 2, 3, 4, 5, 6]);
  const out = new Set<number>();
  for (const part of spec.split(",")) {
    const [a, b] = part.split("-");
    if (!b) {
      out.add(dayIndex(a!));
      continue;
    }
    for (let d = dayIndex(a!); ; d = (d + 1) % 7) {
      out.add(d);
      if (d === dayIndex(b)) break;
    }
  }
  return out;
}

const minutes = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h! * 60 + (m ?? 0);
};

/** The window `now` falls into (UTC), or undefined. A window ending before it starts runs past midnight. */
export function inPeak(windows: readonly string[], now: Date): string | undefined {
  const day = now.getUTCDay();
  const t = now.getUTCHours() * 60 + now.getUTCMinutes();
  for (const w of windows) {
    const m = /^\s*(\S+)\s+(\d{1,2}:\d{2})-(\d{1,2}:\d{2})\s*$/.exec(w);
    if (!m) throw new Error(`bad peak window "${w}": expected e.g. "Mon-Fri 01:00-04:00" (UTC)`);
    const days = daysOf(m[1]!);
    const from = minutes(m[2]!);
    const to = minutes(m[3]!);
    if (from <= to ? days.has(day) && t >= from && t < to : (days.has(day) && t >= from) || (days.has((day + 6) % 7) && t < to)) return w;
  }
  return undefined;
}

export type SleepVerdict = { due: true; reason: string } | { due: false; reason: string };

const HOUR = 3_600_000;

/** Whether the tick should deep-sleep this workspace now, and why (or why not). */
export function sleepVerdict(ws: Workspace, now = new Date(), cfg: BayunConfig = loadConfig()): SleepVerdict {
  const t = cfg.tick;
  if (!t.autoSleep) return { due: false, reason: "automatic sleep is off (tick.autoSleep)" };
  const peak = inPeak(peakWindows(cfg.providers[cfg.sleep.provider]), now);
  if (peak) return { due: false, reason: `provider peak hours (${peak} UTC)` };

  const st = readState(ws);
  const failed = st.sleep.failed;
  if (failed) {
    const wait = (failed.rejected ? t.sleepEveryHours : 1) * HOUR;
    if (now.getTime() - Date.parse(failed.at) < wait)
      return { due: false, reason: `last sleep ${failed.rejected ? "was rejected" : "failed"} at ${failed.at}; retry after ${new Date(Date.parse(failed.at) + wait).toISOString()}` };
  }
  const day = st.runs.filter((r) => r.kind === "sleep" && now.getTime() - Date.parse(r.at) < 24 * HOUR).length;
  if (day >= t.sleepRunsPerDay) return { due: false, reason: `${day} sleeps in the last 24 h (tick.sleepRunsPerDay)` };

  // Cheap checks first: reading what deep sleep has not seen means reading memory files.
  const pending = pendingForSleep(ws);
  if (!pending.length) return { due: false, reason: "nothing new for deep sleep" };
  const bytes = pending.reduce((s, p) => s + p.bytes, 0);
  const backlog = bytes > (cfg.sleep.maxBytes ?? SLEEP_MAX_BYTES);
  const age = st.sleep.last ? (now.getTime() - Date.parse(st.sleep.last)) / HOUR : Infinity;
  if (age < t.sleepEveryHours && !backlog) return { due: false, reason: `slept ${age.toFixed(1)} h ago (tick.sleepEveryHours ${t.sleepEveryHours})` };

  const lastWrite = Math.max(...pending.map((p) => statSync(join(memoryDir(), p.file)).mtimeMs));
  const quiet = (now.getTime() - lastWrite) / 60_000;
  if (quiet < t.idleMinutes) return { due: false, reason: `memory still being written (${Math.floor(quiet)} of ${t.idleMinutes} min quiet)` };

  return { due: true, reason: backlog ? `backlog: ${(bytes / 1024).toFixed(0)} KB` : st.sleep.last ? `last sleep ${age.toFixed(1)} h ago` : "never slept" };
}
