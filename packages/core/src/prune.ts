import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { scanMemory } from "./memory-index.ts";
import { bayunHome, ensureHome, WS_DIR } from "./paths.ts";
import { registryEntries, unregister } from "./workspace.ts";

/**
 * Workspaces that hold nothing: no session in memory is theirs, and their `.bayun/` has no lore, dreams
 * or recap. Older harvesters created one for every folder a session merely passed through (an SDK,
 * /tmp, a neighbour repo); `bayun workspaces prune` clears them away. Nothing is deleted: a pruned
 * `.bayun/` moves to `~/.bayun/archive/<date>-pruned/`, and the workspace leaves the registry.
 */

export interface EmptyWorkspace {
  id: string;
  path: string;
  /** Sessions that only passed through it (`touched`); informational. */
  touched: number;
}

function hasKnowledge(dir: string): boolean {
  const md = (sub: string) => existsSync(join(dir, sub)) && readdirSync(join(dir, sub), { recursive: true }).some((f) => String(f).endsWith(".md") && !String(f).endsWith("INDEX.md"));
  const recap = join(dir, "recap.md");
  return md("lore") || md("dreams") || (existsSync(recap) && readFileSync(recap, "utf8").trim().length > 0);
}

export function emptyWorkspaces(): EmptyWorkspace[] {
  const rows = scanMemory();
  const owned = new Set(rows.flatMap((r) => r.workspaces ?? []));
  const touched = new Map<string, number>();
  for (const r of rows) for (const id of r.touched ?? []) touched.set(id, (touched.get(id) ?? 0) + 1);
  return registryEntries()
    .filter((w) => !owned.has(w.id))
    .filter((w) => !existsSync(join(w.path, WS_DIR)) || !hasKnowledge(join(w.path, WS_DIR)))
    .map((w) => ({ id: w.id, path: w.path, touched: touched.get(w.id) ?? 0 }));
}

/** Archive the `.bayun/` of these workspaces and drop them from the registry. Returns the archive folder. */
export function pruneWorkspaces(list: EmptyWorkspace[], now = new Date()): string {
  ensureHome();
  const archive = join(bayunHome(), "archive", `${now.toISOString().slice(0, 10)}-pruned`);
  for (const w of list) {
    const dir = join(w.path, WS_DIR);
    if (!existsSync(dir)) continue;
    const to = join(archive, `${basename(w.path)}-${w.id.slice(0, 8)}`);
    mkdirSync(to, { recursive: true, mode: 0o700 });
    cpSync(dir, to, { recursive: true });
    writeFileSync(join(to, "WAS-AT.md"), `${w.path}\n`);
    rmSync(dir, { recursive: true, force: true });
  }
  unregister(list.map((w) => w.id));
  return archive;
}
