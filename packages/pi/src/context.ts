import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

/** A slow first prompt must not stall; bayun context reads a few small files and exits. */
const TIMEOUT_MS = 10_000;

/**
 * Where the CLI may be. `install.sh` puts it in `~/.local/bin`, which a shell may have on PATH
 * while an agent started from a desktop launcher may not; `bayun` first also lets a wrapper or a nix profile win.
 */
export const CANDIDATES: readonly string[] = ["bayun", join(homedir(), ".local", "bin", "bayun")];

/**
 * Session context for a workspace, exactly as `bayun context` renders it: recap, lore index, open
 * dreams and the rules. Empty when bayun is not installed, the folder has no workspace, or the CLI
 * fails — the session then runs without memory, as it did before bayun.
 *
 * The CLI is the interface on purpose. The extension runs inside pi's own runtime, which cannot
 * resolve bayun's packages from wherever they were installed, and the rendered block is already the
 * one contract shared by the Claude Code hook and dsh.
 */
export function contextText(directory: string, bins: readonly string[] = CANDIDATES): string {
  for (const bin of bins) {
    const run = spawnSync(bin, ["context", "--dir", directory], {
      encoding: "utf8",
      timeout: TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (run.status === 0 && run.stdout) return run.stdout.trim();
  }
  return "";
}
