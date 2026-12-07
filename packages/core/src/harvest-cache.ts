import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseMd, renderMd } from "./frontmatter.ts";
import { bayunHome, ensureHome } from "./paths.ts";

/**
 * Which agent logs a harvest has already read, by size and modification time.
 *
 * Agent logs grow append-only, so a log that has not changed cannot contain anything new. Without this
 * cache every tick parses the whole history again: 85 MB of Claude Code logs cost ~0.8 s per tick today
 * and grow linearly, while a stat of the same files costs about a millisecond. The cache is derived
 * state, never knowledge: deleting `~/.bayun/harvest.md` is safe, the next harvest simply reads
 * everything again.
 *
 * A stamp is recorded from the file as it was *before* parsing. A log that is being written while it is
 * read therefore looks changed on the next tick and is read again — the safe direction.
 *
 * A stamp says the log is the same, not that reading it again would give the same memory: a change to a
 * harvester (rendering, ownership rules) changes what an old log turns into. So the cache is keyed by the
 * harvesters' code (see codeFingerprint); when the code changes, every log is read once more. That costs
 * one full harvest per update, and writeSession leaves unchanged sessions untouched.
 */

export interface SourceStamp {
  size: number;
  mtime: number;
}

interface CacheDoc {
  code?: string;
  sources?: Record<string, SourceStamp>;
}

/**
 * Hash of the JavaScript in the folders of the given modules (e.g. `import.meta.resolve("@bayun/claude")`).
 * Any rebuild that changes a harvester changes the fingerprint; nobody has to remember to bump a version.
 */
export function codeFingerprint(moduleUrls: readonly string[]): string {
  const hash = createHash("sha256");
  for (const dir of [...new Set(moduleUrls.map((u) => dirname(fileURLToPath(u))))].sort()) {
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".js")).sort()) {
      hash.update(`${dir}/${f}\0`);
      hash.update(readFileSync(join(dir, f)));
    }
  }
  return hash.digest("hex").slice(0, 16);
}

export const harvestCacheFile = (): string => join(bayunHome(), "harvest.md");

export class HarvestCache {
  private sources: Record<string, SourceStamp>;
  private readonly code: string | undefined;
  private dirty: boolean;

  private constructor(sources: Record<string, SourceStamp>, code: string | undefined, dirty: boolean) {
    this.sources = sources;
    this.code = code;
    this.dirty = dirty;
  }

  /** `code` is the harvesters' fingerprint: a cache written by other code is a miss for everything. */
  static load(code?: string): HarvestCache {
    const file = harvestCacheFile();
    if (!existsSync(file)) return new HarvestCache({}, code, false);
    try {
      const { data } = parseMd<CacheDoc>(readFileSync(file, "utf8"));
      if (data.code !== code) return new HarvestCache({}, code, true);
      return new HarvestCache(data.sources ?? {}, code, false);
    } catch {
      return new HarvestCache({}, code, true); // a broken cache is a cache miss for everything
    }
  }

  /** True when the file has the size and mtime it had at the last successful harvest. */
  unchanged(path: string, stat: { size: number; mtimeMs: number }): boolean {
    const was = this.sources[path];
    return Boolean(was && was.size === stat.size && was.mtime === stat.mtimeMs);
  }

  /** Record that `path` was read at this size and mtime. */
  remember(path: string, stat: { size: number; mtimeMs: number }): void {
    const was = this.sources[path];
    if (was && was.size === stat.size && was.mtime === stat.mtimeMs) return;
    this.sources[path] = { size: stat.size, mtime: stat.mtimeMs };
    this.dirty = true;
  }

  get size(): number {
    return Object.keys(this.sources).length;
  }

  /** Writes the cache if it changed; logs that no longer exist are dropped from it. */
  save(): void {
    for (const path of Object.keys(this.sources)) {
      if (existsSync(path)) continue;
      delete this.sources[path];
      this.dirty = true;
    }
    if (!this.dirty) return;
    ensureHome();
    const body = `\n# Harvest cache\n\nWhich agent logs were already read, by size and modification time. Derived state: delete this file to make the next harvest read everything again.\n`;
    writeFileSync(harvestCacheFile(), renderMd(this.code ? { code: this.code, sources: this.sources } : { sources: this.sources }, body), { mode: 0o600 });
    this.dirty = false;
  }
}
