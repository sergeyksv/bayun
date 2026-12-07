import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Root of the central store (memory, registry, global lore). Override with BAYUN_HOME. */
export function bayunHome(): string {
  return process.env.BAYUN_HOME ?? join(homedir(), ".bayun");
}

export const memoryDir = () => join(bayunHome(), "memory");
export const registryFile = () => join(bayunHome(), "workspaces.md");

/** Name of the per-workspace output directory. */
export const WS_DIR = ".bayun";

/** Create the central store if needed and keep it private (0700). */
export function ensureHome(): string {
  const home = bayunHome();
  if (!existsSync(home)) mkdirSync(home, { recursive: true, mode: 0o700 });
  else if ((statSync(home).mode & 0o077) !== 0) chmodSync(home, 0o700);
  const ignore = join(home, ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "secrets.md\n");
  return home;
}
