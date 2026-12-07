import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** Resolve the .git directory (supports `.git` files of worktrees/submodules). */
function gitDir(root: string): string | null {
  const p = join(root, ".git");
  if (!existsSync(p)) return null;
  if (statSync(p).isDirectory()) return p;
  const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(p, "utf8"));
  return m ? join(root, m[1]!.trim()) : null;
}

/** Current HEAD commit hash, read from files without spawning git. */
export function headCommit(root: string): string | undefined {
  const dir = gitDir(root);
  if (!dir) return undefined;
  const head = readFileSync(join(dir, "HEAD"), "utf8").trim();
  const ref = /^ref:\s*(.+)$/.exec(head)?.[1];
  if (!ref) return head || undefined;
  const loose = join(dir, ref);
  if (existsSync(loose)) return readFileSync(loose, "utf8").trim();
  const packed = join(dir, "packed-refs");
  if (existsSync(packed)) {
    for (const line of readFileSync(packed, "utf8").split("\n")) {
      const [hash, name] = line.split(" ");
      if (name === ref) return hash;
    }
  }
  return undefined;
}
