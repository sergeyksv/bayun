import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { Marked } from "marked";
import {
  decideDream,
  findWorkspace,
  listDreams,
  loreItems,
  parseMdLenient,
  readEntry,
  registeredWorkspaces,
  wsFile,
  type Dream,
  type DreamDecision,
  type Workspace,
} from "@bayun/core";

/**
 * The bayun web UI as a plain node request handler, so it can be mounted anywhere:
 * `bayun ui` serves it on 127.0.0.1, an agent plugin (dsh) can register it under a prefix
 * of its own web server and show it in a tab. Server-rendered HTML, no client build.
 *
 * Pages: open dreams across workspaces, a workspace (recap, lore, dreams), a lore file,
 * a dream with decision buttons, and a memory entry, which every `[↗]` link opens.
 */

export interface UiOptions {
  /** Path prefix the handler is mounted under, e.g. "/bayun". */
  base?: string;
  /**
   * Access check, run first; return true if the request was rejected (response sent).
   * `bayun ui` uses a token cookie; a host like dsh passes its own check.
   */
  gate?: (req: IncomingMessage, res: ServerResponse) => boolean;
}

export type UiHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

const DECISIONS: DreamDecision[] = ["accept", "reject", "done", "reopen"];
const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function createUiHandler(opts: UiOptions = {}): UiHandler {
  const base = (opts.base ?? "").replace(/\/$/, "");
  const url = (p: string) => base + p;

  /** Markdown with raw HTML escaped and links rewritten to UI pages. */
  const md = (text: string, ctx: { ws?: Workspace; dir?: "lore" | "dreams" } = {}) => {
    const m = new Marked({ gfm: true });
    m.use({
      renderer: {
        html: ({ text }) => esc(text),
        link({ href, title, tokens }) {
          const inner = this.parser.parseInline(tokens);
          const to = rewrite(href, ctx);
          if (!to) return inner;
          const ext = /^https?:/.test(to);
          return `<a href="${esc(to)}"${title ? ` title="${esc(title)}"` : ""}${ext ? ' target="_blank" rel="noopener"' : ""}>${inner}</a>`;
        },
        image: ({ text }) => esc(text),
      },
    });
    return m.parse(text, { async: false }) as string;
  };

  const rewrite = (href: string, ctx: { ws?: Workspace; dir?: string }): string | null => {
    const mem = /^(?:~|.*)\/\.bayun\/memory\/([^#\s]+#t\d+)$/.exec(href) ?? /^(\d{4}-\d{2}\/[^#\s]+\.md#t\d+)$/.exec(href);
    if (mem) return url(`/m?ref=${encodeURIComponent(mem[1]!)}`);
    if (/^https?:\/\//.test(href)) return href;
    if (/^[a-z]+:/i.test(href)) return null; // javascript:, data:, file:, …
    const rel = /^(?:\.\/)?([\w.-]+\.md)(#.*)?$/.exec(href);
    if (rel && ctx.ws && ctx.dir) {
      const f = rel[1]!;
      if (ctx.dir === "dreams" && /^D\d{4}-/.test(f)) return url(`/w/${ctx.ws.id}/dreams/${f.slice(0, 5)}`);
      return url(`/w/${ctx.ws.id}/lore/${encodeURIComponent(f)}`);
    }
    return null;
  };

  const page = (title: string, body: string, crumbs: [string, string?][] = []) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · bayun</title><style>${CSS}</style></head><body>
<nav><a href="${url("/")}" class="brand">bayun</a>${crumbs.map(([t, h]) => ` / ${h ? `<a href="${esc(h)}">${esc(t)}</a>` : esc(t)}`).join("")}</nav>
<main>${body}</main></body></html>`;

  const wsById = (id: string) => registeredWorkspaces().find((w) => w.id === id);
  const short = (ws: Workspace) => ws.root.replace(process.env.HOME ?? "\0", "~");
  const badge = (s: string | undefined, kind: string) => (s ? `<span class="badge ${kind}-${esc(s)}">${esc(s)}</span>` : "");

  const dreamRow = (ws: Workspace, d: Dream, showWs: boolean) =>
    `<tr><td><a href="${url(`/w/${ws.id}/dreams/${d.id}`)}">${esc(d.id)}</a></td><td>${badge(d.status, "st")}</td><td>${badge(d.action, "act")}</td>` +
    `<td><a href="${url(`/w/${ws.id}/dreams/${d.id}`)}">${esc(d.title)}</a>${showWs ? `<div class="muted">${esc(short(ws))}</div>` : ""}</td><td>${badge(d.confidence, "conf")}</td></tr>`;

  const dreamTable = (rows: string[]) =>
    rows.length ? `<table class="list"><tbody>${rows.join("")}</tbody></table>` : `<p class="muted">Nothing here.</p>`;

  function home(q: URLSearchParams): [number, string] {
    const status = q.get("status") ?? "new";
    const all = registeredWorkspaces().filter((ws) => existsSync(wsFile(ws, "")));
    const rows: string[] = [];
    const wsRows: string[] = [];
    for (const ws of all) {
      const ds = listDreams(ws);
      for (const d of ds) if (status === "all" || d.status === status) rows.push(dreamRow(ws, d, true));
      const open = ds.filter((d) => d.status === "new").length;
      const lore = loreItems(ws).length;
      const recap = existsSync(wsFile(ws, "recap.md"));
      if (open || lore || recap)
        wsRows.push(`<tr><td><a href="${url(`/w/${ws.id}`)}">${esc(short(ws))}</a></td><td>${open ? `<b>${open}</b> open` : ""}</td><td>${lore ? `${lore} lore` : ""}</td><td>${recap ? "recap" : ""}</td></tr>`);
    }
    const tabs = ["new", "accepted", "rejected", "done", "all"]
      .map((s) => (s === status ? `<b>${s}</b>` : `<a href="${url(`/?status=${s}`)}">${s}</a>`))
      .join(" · ");
    return [200, page("Dreams", `<h1>Dreams</h1><p class="tabs">${tabs}</p>${dreamTable(rows)}<h2>Workspaces</h2><table class="list"><tbody>${wsRows.join("")}</tbody></table>`)];
  }

  function workspace(ws: Workspace): [number, string] {
    const recap = existsSync(wsFile(ws, "recap.md")) ? readFileSync(wsFile(ws, "recap.md"), "utf8").replace(/^<!--[\s\S]*?-->\s*/, "") : "";
    const lore = loreItems(ws);
    const ds = listDreams(ws);
    const body =
      `<h1>${esc(short(ws))}</h1>` +
      `<section><h2>Dreams</h2>${dreamTable(ds.filter((d) => d.status === "new").map((d) => dreamRow(ws, d, false)))}` +
      (ds.some((d) => d.status !== "new") ? `<details><summary>decided (${ds.filter((d) => d.status !== "new").length})</summary>${dreamTable(ds.filter((d) => d.status !== "new").map((d) => dreamRow(ws, d, false)))}</details>` : "") +
      `</section><section><h2>Lore</h2>${lore.length ? `<ul class="lore">${lore.map((l) => `<li><a href="${url(`/w/${ws.id}/lore/${encodeURIComponent(l.file)}`)}">${esc(l.title)}</a> <span class="muted">${esc(l.summary)}</span></li>`).join("")}</ul>` : `<p class="muted">No lore yet.</p>`}</section>` +
      `<section><h2>Recap</h2><div class="md">${recap ? md(recap, { ws }) : `<p class="muted">No recap yet.</p>`}</div></section>`;
    return [200, page(short(ws), body, [[short(ws)]])];
  }

  function lore(ws: Workspace, file: string): [number, string] {
    if (!/^[\w.-]+\.md$/.test(file)) return [404, page("Not found", "<p>Not found.</p>")];
    const p = join(ws.root, ".bayun", "lore", file);
    if (!existsSync(p)) return [404, page("Not found", "<p>Not found.</p>")];
    const { data, body } = parseMdLenient<Record<string, any>>(readFileSync(p, "utf8"));
    const html = `<h1>${esc(data.title ?? file)}</h1><p class="muted">${esc(data.summary ?? "")}${data.updated ? ` · updated ${esc(data.updated)}` : ""}</p><div class="md">${md(body, { ws, dir: "lore" })}</div>`;
    return [200, page(String(data.title ?? file), html, [[short(ws), url(`/w/${ws.id}`)], ["lore"], [file]])];
  }

  function dream(ws: Workspace, id: string, notice = ""): [number, string] {
    const d = listDreams(ws).find((x) => x.id === id);
    if (!d) return [404, page("Not found", "<p>No such dream.</p>")];
    const decisions = Array.isArray(d.data.decisions) ? d.data.decisions : [];
    const buttons = (d.status === "new" ? ["accept", "reject"] : d.status === "accepted" ? ["done", "reject", "reopen"] : ["reopen"])
      .map((x) => `<button name="decision" value="${x}" class="b-${x}">${x}</button>`)
      .join(" ");
    const html =
      `<h1>${esc(d.id)} · ${esc(d.title)}</h1>` +
      `<p>${badge(d.status, "st")} ${badge(d.action, "act")} ${d.confidence ? `confidence ${badge(d.confidence, "conf")}` : ""} <span class="muted">${esc(d.data.created ?? "")}</span></p>` +
      (notice ? `<p class="notice">${esc(notice)}</p>` : "") +
      `<div class="md">${md(d.body, { ws, dir: "dreams" })}</div>` +
      (decisions.length ? `<h2>Decisions</h2><ul>${decisions.map((x: any) => `<li>${esc(x.date)}: ${badge(x.status, "st")} ${esc(x.note ?? "")}</li>`).join("")}</ul>` : "") +
      `<form method="post" class="decide"><textarea name="note" rows="2" placeholder="note; required to reject: the reason, sleep will take it into account"></textarea><div>${buttons}</div></form>` +
      `<p class="muted">Deciding only records your decision; carrying a dream out is up to you or an agent.</p>`;
    return [200, page(`${d.id} ${d.title}`, html, [[short(ws), url(`/w/${ws.id}`)], ["dreams"], [d.id]])];
  }

  function memory(q: URLSearchParams): [number, string] {
    const ref = q.get("ref") ?? "";
    const around = Math.min(50, Math.max(0, Number(q.get("around") ?? 3)));
    let text: string;
    try {
      text = readEntry(ref, around, 200_000);
    } catch (e) {
      return [404, page("Not found", `<p>${esc((e as Error).message)}</p>`)];
    }
    const anchor = ref.split("#")[1]!;
    const [head, ...rest] = text.split("\n");
    let html = md(rest.join("\n"));
    html = html.replace(/<h2>(t\d+) ·/g, (_m, a) => `<h2 id="${a}"${a === anchor ? ' class="target"' : ""}>${a} ·`);
    const more = `<p class="tabs"><a href="${url(`/m?ref=${encodeURIComponent(ref)}&around=${around + 10}#${anchor}`)}">show more around</a></p>`;
    return [200, page(ref, `<h1 class="mono">${esc(ref)}</h1><p class="muted">${esc(head)} · memory is the source: what the human wrote and saw</p>${more}<div class="md memory">${html}</div>${more}`, [["memory"], [ref]])];
  }

  return async (req, res) => {
    try {
      if (opts.gate?.(req, res)) return;
      const u = new URL(req.url ?? "/", "http://x");
      let path = u.pathname;
      if (base && path.startsWith(base)) path = path.slice(base.length) || "/";
      let out: [number, string];
      const w = /^\/w\/([\w-]+)(?:\/(lore|dreams)\/([^/]+))?\/?$/.exec(path);
      if (req.method === "POST") {
        const d = /^\/w\/([\w-]+)\/dreams\/(D\d{4})$/.exec(path);
        const ws = d && wsById(d[1]!);
        if (!d || !ws) return send(res, 404, page("Not found", "<p>Not found.</p>"));
        const form = new URLSearchParams(await body(req));
        const decision = form.get("decision") as DreamDecision;
        if (!DECISIONS.includes(decision)) return send(res, 400, page("Bad request", "<p>Unknown decision.</p>"));
        try {
          decideDream(ws, d[2]!, decision, form.get("note") ?? "");
        } catch (e) {
          return send(res, 400, dream(ws, d[2]!, (e as Error).message)[1]);
        }
        res.writeHead(303, { location: url(`/w/${ws.id}/dreams/${d[2]}`) });
        return void res.end();
      }
      if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "method not allowed");
      if (path === "/here") {
        // Entry point for an agent's panel: the workspace the session's cwd belongs to.
        const cwd = u.searchParams.get("cwd") ?? "";
        const ws = cwd.startsWith("/") ? findWorkspace(cwd) : null;
        if (ws) {
          res.writeHead(303, { location: url(`/w/${ws.id}`) });
          return void res.end();
        }
        out = [200, page("No workspace", `<h1>No bayun workspace here yet</h1><p class="muted">${esc(cwd)}</p><p>A workspace appears once sessions in this folder have been harvested (every 5 minutes). <a href="${url("/")}">All dreams</a></p>`)];
      } else if (path === "/") out = home(u.searchParams);
      else if (path === "/m") out = memory(u.searchParams);
      else if (w) {
        const ws = wsById(w[1]!);
        if (!ws) out = [404, page("Not found", "<p>No such workspace.</p>")];
        else if (!w[2]) out = workspace(ws);
        else if (w[2] === "lore") out = lore(ws, decodeURIComponent(w[3]!));
        else out = dream(ws, w[3]!);
      } else out = [404, page("Not found", "<p>Not found.</p>")];
      send(res, out[0], out[1]);
    } catch (e) {
      send(res, 500, page("Error", `<pre>${esc((e as Error).stack ?? e)}</pre>`));
    }
  };
}

function send(res: ServerResponse, status: number, html: string) {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'self'",
    "referrer-policy": "no-referrer",
  });
  res.end(html);
}

function body(req: IncomingMessage, max = 64_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let d = "";
    req.on("data", (c) => {
      d += c;
      if (d.length > max) reject(new Error("body too large"));
    });
    req.on("end", () => resolve(d));
    req.on("error", reject);
  });
}

/**
 * Serve the UI on 127.0.0.1 behind a random token: the first visit carries `?t=<token>` and
 * gets an HttpOnly cookie. Host is checked against DNS rebinding, Origin on POST against CSRF.
 */
export function serveUi(port = 0): Promise<{ server: Server; url: string }> {
  const token = randomBytes(18).toString("base64url");
  const ok = (v: string | undefined) => !!v && v.length === token.length && timingSafeEqual(Buffer.from(v), Buffer.from(token));
  let origin = "";
  const handler = createUiHandler({
    gate(req, res) {
      const host = req.headers.host ?? "";
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return reject(res, 421);
      if (req.method === "POST" && req.headers.origin !== origin) return reject(res, 403);
      const u = new URL(req.url ?? "/", "http://x");
      const cookie = /(?:^|;\s*)bayun_ui=([\w-]+)/.exec(req.headers.cookie ?? "")?.[1];
      if (ok(cookie)) return false;
      if (ok(u.searchParams.get("t") ?? undefined)) {
        u.searchParams.delete("t");
        res.writeHead(303, { "set-cookie": `bayun_ui=${token}; HttpOnly; SameSite=Strict; Path=/`, location: u.pathname + u.search });
        res.end();
        return true;
      }
      return reject(res, 401);
    },
  });
  const server = createServer((req, res) => void handler(req, res));
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      const p = (server.address() as { port: number }).port;
      origin = `http://127.0.0.1:${p}`;
      resolve({ server, url: `${origin}/?t=${token}` });
    });
  });
}

function reject(res: ServerResponse, status: number): true {
  res.writeHead(status, { "content-type": "text/plain" });
  res.end(status === 401 ? "bayun ui: open the link printed by `bayun ui`" : "forbidden");
  return true;
}

const CSS = `
:root{color-scheme:light dark;--fg:#1d1d1f;--muted:#6e6e73;--bg:#fff;--line:#e5e5ea;--accent:#3b6fd8;--hl:#fff6d6}
@media (prefers-color-scheme:dark){:root{--fg:#e8e8ea;--muted:#9a9aa0;--bg:#17171a;--line:#2c2c31;--accent:#7aa2ff;--hl:#3a3420}}
*{box-sizing:border-box}body{margin:0;font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--fg);background:var(--bg)}
nav{padding:10px 20px;border-bottom:1px solid var(--line);color:var(--muted);font-size:14px}nav .brand{font-weight:600;color:var(--fg)}
main{max-width:920px;margin:0 auto;padding:16px 20px 60px}
@media (max-width:560px){main{padding:8px 12px 40px}nav{padding:8px 12px}table.list td{padding:6px 4px}h1{font-size:19px}}a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
h1{font-size:22px;margin:12px 0 8px}h2{font-size:17px;margin:24px 0 8px}.muted{color:var(--muted);font-size:13px}.mono{font-family:ui-monospace,monospace;font-size:16px;word-break:break-all}
table.list{width:100%;border-collapse:collapse}table.list td{padding:7px 8px;border-bottom:1px solid var(--line);vertical-align:top}table.list td:first-child{white-space:nowrap;width:1%}
.badge{display:inline-block;padding:0 7px;border-radius:9px;font-size:12px;border:1px solid var(--line);white-space:nowrap}
.st-new{border-color:var(--accent);color:var(--accent)}.st-accepted{background:#2e7d3222;border-color:#2e7d32}.st-rejected{color:var(--muted);text-decoration:line-through}.st-done{background:#2e7d32;color:#fff;border-color:#2e7d32}
.conf-high{font-weight:600}.conf-low{color:var(--muted)}
.tabs{color:var(--muted)}ul.lore{padding-left:18px}ul.lore li{margin:4px 0}
.md pre{background:color-mix(in srgb,var(--line) 45%,transparent);padding:10px;border-radius:6px;overflow:auto;font-size:13px}.md code{font-size:13px}
.md table{border-collapse:collapse}.md td,.md th{border:1px solid var(--line);padding:4px 8px}
.memory h2{font-size:14px;font-family:ui-monospace,monospace;color:var(--muted);border-top:1px solid var(--line);padding-top:10px}.memory h2.target{background:var(--hl);color:var(--fg);padding:6px}
form.decide{margin-top:20px;padding:12px;border:1px solid var(--line);border-radius:8px}form.decide textarea{width:100%;font:inherit;padding:6px;background:transparent;color:inherit;border:1px solid var(--line);border-radius:6px}
form.decide button{margin-top:8px;font:inherit;padding:5px 14px;border-radius:6px;border:1px solid var(--line);background:transparent;color:inherit;cursor:pointer}
.b-accept,.b-done{border-color:#2e7d32!important}.b-reject{border-color:#c62828!important}.notice{background:var(--hl);padding:8px;border-radius:6px}
`;
