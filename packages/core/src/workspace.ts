import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse as parsePath, resolve } from "node:path";
import { parseMd, renderMd } from "./frontmatter.ts";
import { bayunHome, ensureHome, registryFile, WS_DIR } from "./paths.ts";

export interface Workspace {
  id: string;
  root: string;
  remote?: string;
}

interface WorkspaceMeta {
  id: string;
  path: string;
  remote?: string;
  created: string;
}

/** Walk up from `dir` to the nearest directory containing `.bayun/WORKSPACE.md`. */
export function findWorkspace(dir: string): Workspace | null {
  let cur = resolve(dir);
  for (;;) {
    const meta = join(cur, WS_DIR, "WORKSPACE.md");
    if (existsSync(meta)) {
      const { data } = parseMd<WorkspaceMeta>(readFileSync(meta, "utf8"));
      if (data.id) return { id: data.id, root: cur, remote: data.remote };
    }
    const up = dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
}

/** Nearest git root above `dir`, or null. */
export function gitRoot(dir: string): string | null {
  let cur = resolve(dir);
  for (;;) {
    if (existsSync(join(cur, ".git"))) return cur;
    const up = dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
}

/** URL of the `origin` remote, read from .git/config without spawning git. */
export function gitRemote(root: string): string | undefined {
  const cfg = join(root, ".git", "config");
  if (!existsSync(cfg)) return undefined;
  const text = readFileSync(cfg, "utf8");
  const m = /\[remote "origin"\][^[]*?url\s*=\s*(\S+)/.exec(text);
  return m?.[1];
}

/** Directories where a workspace must never be created implicitly. */
function isForbiddenRoot(dir: string): boolean {
  const d = resolve(dir);
  return d === resolve(homedir()) || d === parsePath(d).root || d.startsWith(resolve(bayunHome()));
}

/** Where a directory's workspace is or would be: its root, and the workspace if it already exists. */
export interface Located {
  root: string;
  ws: Workspace | null;
}

/**
 * The workspace `cwd` belongs to, without creating anything: the existing one, or the root a new one
 * would get (the git root, else `cwd`). Null for the home directory, filesystem root and the store.
 * Harvesters locate first and create only for the workspaces that own a session, so a folder a session
 * merely passed through (an SDK, /tmp, a neighbour repo) does not get a `.bayun/`.
 */
export function locateWorkspace(cwd: string): Located | null {
  const found = findWorkspace(cwd);
  const git = gitRoot(cwd);
  // A workspace above this git repository (e.g. a parent folder of many projects) does not own it.
  if (found && !(git && found.root.length < git.length)) return { root: found.root, ws: found };
  const root = git ?? resolve(cwd);
  if (isForbiddenRoot(root)) return null;
  return { root, ws: null };
}

/**
 * Find the workspace for `cwd`, creating `.bayun/` at the git root (or at `cwd`)
 * if none exists. Returns null for the home directory, filesystem root and the store itself.
 */
export function ensureWorkspace(cwd: string): Workspace | null {
  const at = locateWorkspace(cwd);
  if (!at) return null;
  if (at.ws) return at.ws;
  const root = at.root;

  const dir = join(root, WS_DIR);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".gitignore"), "*\n");
  const meta: WorkspaceMeta = {
    id: randomUUID(),
    path: root,
    remote: gitRemote(root),
    created: new Date().toISOString(),
  };
  if (!meta.remote) delete meta.remote;
  writeFileSync(
    join(dir, "WORKSPACE.md"),
    renderMd({ ...meta }, "\n# Workspace\n\nCreated by bayun. `id` links this workspace to memory in `~/.bayun`.\n"),
  );
  const ws = { id: meta.id, root, remote: meta.remote };
  register(ws);
  return ws;
}

interface Registry {
  workspaces: { id: string; path: string; remote?: string; seen: string }[];
}

/** Rows of `~/.bayun/workspaces.md`, without checking that the folders still exist. */
export function registryEntries(): { id: string; path: string; remote?: string }[] {
  const file = registryFile();
  if (!existsSync(file)) return [];
  const { data } = parseMd<Partial<Registry>>(readFileSync(file, "utf8"));
  return (data.workspaces ?? []).map((w) => ({ id: w.id, path: w.path, ...(w.remote ? { remote: w.remote } : {}) }));
}

/** A registered workspace by id, if its `.bayun/` is still on disk. */
export function findWorkspaceById(id: string): Workspace | null {
  const w = registryEntries().find((x) => x.id === id);
  if (!w || !existsSync(join(w.path, WS_DIR, "WORKSPACE.md"))) return null;
  return { id: w.id, root: w.path, ...(w.remote ? { remote: w.remote } : {}) };
}

/** Record or refresh a workspace in `~/.bayun/workspaces.md`. */
export function register(ws: Workspace): void {
  ensureHome();
  const file = registryFile();
  const data = existsSync(file) ? parseMd<Partial<Registry>>(readFileSync(file, "utf8")).data : {};
  const reg: Registry = { ...data, workspaces: data.workspaces ?? [] };
  const now = new Date().toISOString();
  const entry = reg.workspaces.find((w) => w.id === ws.id);
  if (entry) {
    entry.path = ws.root;
    entry.seen = now;
    if (ws.remote) entry.remote = ws.remote;
  } else {
    reg.workspaces.push({ id: ws.id, path: ws.root, ...(ws.remote ? { remote: ws.remote } : {}), seen: now });
  }
  writeRegistry(reg);
}

function writeRegistry(reg: Registry): void {
  const rows = reg.workspaces.map((w) => `| ${w.id} | ${w.path} | ${w.remote ?? ""} | ${w.seen} |`).join("\n");
  const body = `\n# Workspaces\n\n| id | path | remote | seen |\n|---|---|---|---|\n${rows}\n`;
  writeFileSync(registryFile(), renderMd({ ...reg }, body));
}

/** Drop workspaces from `~/.bayun/workspaces.md`; their folders are left alone. */
export function unregister(ids: Iterable<string>): void {
  const file = registryFile();
  if (!existsSync(file)) return;
  const gone = new Set(ids);
  const data = parseMd<Partial<Registry>>(readFileSync(file, "utf8")).data;
  writeRegistry({ ...data, workspaces: (data.workspaces ?? []).filter((w) => !gone.has(w.id)) });
}

/**
 * The workspace a directory belongs to within one session. A folder inside the workspace the
 * session started in stays in it: starting in a folder of related projects (e.g. ~/work2 with
 * several repos) is the human choosing that scope, so a nested repo must not take the session
 * over. Anything outside resolves on its own.
 */
export function resolveWithin<T extends { root: string }>(start: T | null | undefined, dir: string, resolve: (d: string) => T | null): T | null {
  if (start && (dir === start.root || dir.startsWith(start.root + "/"))) return start;
  return resolve(dir);
}
