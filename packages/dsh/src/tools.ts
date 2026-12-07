import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { decideDream, findWorkspace, formatDream, listDreams, readEntry, search, type DreamDecision } from "@bayun/core";
import type { DshContext } from "./types.ts";

/**
 * Native dsh tools over bayun: search, read (memory entries) and dreams.
 * `defineTool` is loaded from the running dsh installation so the plugin shares the host's
 * module instance and needs no dependency on dsh packages.
 */

export async function loadDefineTool(): Promise<((o: any) => any) | null> {
  try {
    const m: any = await import("@deepseek-ai/dsh-tools" as string);
    if (m.defineTool) return m.defineTool;
  } catch {}
  try {
    let dir = dirname(realpathSync(process.argv[1]!));
    for (let i = 0; i < 8 && dir !== "/"; i++, dir = dirname(dir)) {
      const lib = join(dir, "node_modules", "@deepseek-ai", "dsh-tools", "lib", "index.js");
      if (existsSync(lib)) return (await import(pathToFileURL(lib).href)).defineTool ?? null;
    }
  } catch {}
  return null;
}

const text = { schema: { type: "string" }, render: (_a: unknown, v: string) => [{ type: "text", text: v }] };

function wsOf(exec: any) {
  const cwd: string | undefined = exec?.agent?.session?.header?.cwd;
  const ws = cwd ? findWorkspace(cwd) : null;
  if (!ws) throw new Error(`no bayun workspace for ${cwd ?? "this session"}`);
  return ws;
}

export async function registerTools(ctx: DshContext): Promise<boolean> {
  const defineTool = await loadDefineTool();
  if (!defineTool || !ctx.tools) {
    ctx.logger?.warn?.("[bayun] defineTool not found: bayun tools unavailable (capture and recap still work)");
    return false;
  }

  ctx.tools.register(
    defineTool({
      name: "bayun_search",
      description:
        "Search this workspace's memory: lore (what is known) and past sessions (memory). All query words must match. " +
        "Returns snippets with <file>#tNNN links for bayun_read.",
      parameters: {
        query: { type: "string", required: true, description: "words to search for, e.g. \"stable layout cc2530\"" },
        limit: { type: "number", description: "number of results (default 12)" },
      },
      output: text,
      async execute(args: { query: string; limit?: number }, exec: any) {
        const hits = search(wsOf(exec), args.query, args.limit ?? 12);
        if (!hits.length) return `nothing found for "${args.query}"`;
        return hits.map((h) => `[${h.source}] ${h.ref}${h.time ? ` · ${h.time.slice(0, 16)}` : ""} · ${h.title}\n  ${h.snippet}`).join("\n\n");
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "bayun_read",
      description: "Read the source: a past-session entry from memory by its <file>#tNNN link (from lore, recap, dreams or bayun_search), with neighbouring entries.",
      parameters: {
        ref: { type: "string", required: true, description: "a link, e.g. 2026-12/2026-12-05T1522_dsh_c4dfd0da.md#t147 or ~/.bayun/memory/…#t147" },
        around: { type: "number", description: "how many neighbouring entries to show on each side (default 2)" },
      },
      output: text,
      async execute(args: { ref: string; around?: number }) {
        return readEntry(args.ref, args.around ?? 2);
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: "bayun_dreams",
      description:
        "Dreams: actions proposed by bayun sleep. action: list (open ones by default), show <id>. " +
        "Decisions accept / reject (reason in note) / done (note: commit or what was done) / reopen: ONLY when the human has explicitly decided so.",
      parameters: {
        action: { type: "string", required: true, description: "list | show | accept | reject | done | reopen" },
        id: { type: "string", description: "dream id, e.g. D0001" },
        status: { type: "string", description: "for list: new | accepted | rejected | done | all (default new)" },
        note: { type: "string", description: "rejection reason or what was done" },
      },
      output: text,
      async execute(args: { action: string; id?: string; status?: string; note?: string }, exec: any) {
        const ws = wsOf(exec);
        if (args.action === "list") {
          const st = args.status === "all" ? undefined : (args.status ?? "new");
          const ds = listDreams(ws, st);
          if (!ds.length) return `no dreams with status ${st ?? "any"}`;
          return ds.map((d) => `${d.id} · ${d.status} · ${d.action} · ${d.title}${d.confidence ? ` (${d.confidence})` : ""}`).join("\n");
        }
        if (!args.id) throw new Error("id is required");
        if (args.action === "show") {
          const d = listDreams(ws).find((x) => x.id === args.id);
          if (!d) throw new Error(`no dream ${args.id}`);
          return formatDream(d);
        }
        if (!["accept", "reject", "done", "reopen"].includes(args.action)) throw new Error(`unknown action ${args.action}`);
        const d = decideDream(ws, args.id, args.action as DreamDecision, args.note ?? "");
        return `${d.id}: status ${d.status}`;
      },
    }),
  );
  return true;
}
