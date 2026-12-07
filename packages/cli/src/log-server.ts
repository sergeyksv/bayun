import { appendFileSync, existsSync, mkdirSync, openSync, readdirSync, readSync, closeSync, renameSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { hostname } from "node:os";
import { join } from "node:path";

/**
 * `bayun log-server`: a small collector for operational reports from bayun installations in the office
 * network (see core/report.ts). It stores what it receives as JSON lines, one file per machine and
 * user, and serves one page: every installation with its version, last heartbeat, what its ticks did
 * in the last 24 hours and the latest errors; a machine's own page lists its recent events.
 *
 * No database and no dependencies; restart it any time. With BAYUN_LOG_TOKEN set, both sending and
 * viewing need the token (`Authorization: Bearer …`, or `?token=` in the browser).
 */

const FILE_MAX = 20_000_000;
const BODY_MAX = 2_000_000;
const TAIL_BYTES = 2_000_000;

interface Ev {
  kind: string;
  at: string;
  host: string;
  user: string;
  version: string;
  [k: string]: any;
}

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);

function tail(file: string, bytes = TAIL_BYTES): Ev[] {
  const size = statSync(file).size;
  const from = Math.max(0, size - bytes);
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(size - from);
    readSync(fd, buf, 0, buf.length, from);
    const lines = buf.toString("utf8").split("\n");
    if (from > 0) lines.shift(); // a cut first line
    return lines.flatMap((l) => {
      try {
        return l.trim() ? [JSON.parse(l) as Ev] : [];
      } catch {
        return [];
      }
    });
  } finally {
    closeSync(fd);
  }
}

function ago(iso: string | undefined, now: number): string {
  if (!iso) return "never";
  const m = Math.round((now - Date.parse(iso)) / 60_000);
  return m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
}

const PAGE = (title: string, body: string) => `<!doctype html><meta charset="utf-8"><title>${esc(title)}</title>
<style>body{font:14px system-ui,sans-serif;margin:24px;color:#222}table{border-collapse:collapse;margin:12px 0}td,th{border-bottom:1px solid #ddd;padding:4px 10px;text-align:left;vertical-align:top}
th{font-weight:600;background:#f6f6f6}.bad{color:#b00020}.ok{color:#1b7f3b}.dim{color:#888}code,pre{font:12px ui-monospace,monospace}pre{white-space:pre-wrap;background:#f6f6f6;padding:8px;margin:4px 0}</style>
<h1>${esc(title)}</h1>${body}`;

function overview(dir: string, q: string): string {
  const now = Date.now();
  const rows: string[] = [];
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".jsonl")).sort()) {
    const evs = tail(join(dir, f));
    if (!evs.length) continue;
    const last = evs.at(-1)!;
    const hb = [...evs].reverse().find((e) => e.kind === "heartbeat");
    const day = evs.filter((e) => e.kind === "tick" && now - Date.parse(e.at) < 86_400_000);
    const naps = day.reduce((s, e) => s + (e.naps?.length ?? 0), 0);
    const sleeps = day.flatMap((e) => e.sleeps ?? []);
    const errors = day.flatMap((e) => (e.errors ?? []).map((x: any) => ({ ...x, at: e.at })));
    const tokens = day.reduce((s, e) => s + [...(e.naps ?? []), ...(e.sleeps ?? [])].reduce((t: number, x: any) => t + (x.input ?? 0) + (x.output ?? 0), 0), 0);
    const stale = hb ? now - Date.parse(hb.at) > 3 * 3_600_000 : true;
    const failing = (hb?.workspaces ?? []).filter((w: any) => w.sleepFailed);
    const backlog = (hb?.workspaces ?? []).reduce((s: number, w: any) => s + (w.sleepPendingKB ?? 0), 0);
    rows.push(`<tr><td><a href="h/${esc(f.replace(/\.jsonl$/, ""))}${q}">${esc(last.user)}@${esc(last.host)}</a></td>
<td><code>${esc(last.version)}</code></td>
<td class="${stale ? "bad" : "ok"}">${esc(ago(hb?.at, now))}</td>
<td>${hb ? (hb.bwrap ? '<span class="ok">ok</span>' : '<span class="bad">no</span>') : ""}</td>
<td>${hb?.workspaces?.length ?? ""}</td><td>${backlog ? `${backlog} KB` : ""}</td>
<td>${naps}</td><td>${sleeps.length}${sleeps.length ? ` <span class="dim">(+${sleeps.reduce((s: number, x: any) => s + x.added, 0)} files)</span>` : ""}</td>
<td>${tokens ? `${(tokens / 1e6).toFixed(2)} M` : ""}</td>
<td class="${errors.length || failing.length ? "bad" : ""}">${errors.length}${failing.length ? ` · sleep failing in ${failing.map((w: any) => esc(w.ws)).join(", ")}` : ""}${errors.length ? `<br><span class="dim">${esc(errors.at(-1).ws)}: ${esc(errors.at(-1).message)}</span>` : ""}</td></tr>`);
  }
  return PAGE(
    "bayun installations",
    rows.length
      ? `<table><tr><th>who</th><th>version</th><th>heartbeat</th><th>bwrap</th><th>workspaces</th><th>sleep backlog</th><th>naps 24h</th><th>sleeps 24h</th><th>tokens 24h</th><th>errors 24h</th></tr>${rows.join("")}</table>`
      : "<p>No reports yet. On a machine: <code>bayun report enable http://this-host:port</code></p>",
  );
}

function machine(dir: string, id: string, q: string): string | null {
  const file = join(dir, `${safe(id)}.jsonl`);
  if (!existsSync(file)) return null;
  const evs = tail(file);
  const hb = [...evs].reverse().find((e) => e.kind === "heartbeat");
  const now = Date.now();
  const ws = hb
    ? `<h2>Workspaces <span class="dim">(heartbeat ${esc(ago(hb.at, now))}, node ${esc(hb.node)}, ${esc(hb.os)}, models ${esc(hb.models?.nap)} / ${esc(hb.models?.sleep)}, auto sleep ${hb.autoSleep ? "on" : "off"})</span></h2>
<table><tr><th>workspace</th><th>nap waits</th><th>sleep waits</th><th>last nap</th><th>last sleep</th><th>next sleep</th></tr>${(hb.workspaces ?? [])
        .map(
          (w: any) =>
            `<tr><td>${esc(w.ws)}</td><td>${w.napPendingKB ?? ""} KB</td><td>${w.sleepPendingKB ?? ""} KB</td><td>${esc(ago(w.lastNap, now))}</td><td>${esc(ago(w.lastSleep, now))}</td>
<td class="${w.sleepFailed || w.error ? "bad" : ""}">${esc(w.nextSleep ?? "")}${w.sleepFailed ? `<br>${esc(w.sleepFailed.error)}` : ""}${w.error ? esc(w.error) : ""}</td></tr>`,
        )
        .join("")}</table>`
    : "";
  const ticks = evs
    .filter((e) => e.kind === "tick")
    .slice(-200)
    .reverse()
    .map((e) => {
      const parts = [
        ...Object.entries(e.harvest ?? {}).map(([k, v]) => `${k}=${v}`),
        ...(e.naps ?? []).map((n: any) => `nap ${n.ws}: ${n.sessions} session(s), ${Math.round(n.bytes / 1024)} KB, tokens ${n.input}→${n.output}`),
        ...(e.sleeps ?? []).map((s: any) => `sleep ${s.ws} (${s.reason}): ${s.steps} steps, ${s.stoppedBy}, tokens ${s.input}→${s.output}, +${s.added} ~${s.modified} -${s.removed}${s.remainingBytes ? `, ${Math.round(s.remainingBytes / 1024)} KB left` : ""}`),
      ];
      const errs = (e.errors ?? []).map((x: any) => `<div class="bad">${esc(x.stage)} ${esc(x.ws)}: ${esc(x.message)}</div>`).join("");
      return `<tr><td>${esc(e.at.slice(0, 16).replace("T", " "))}</td><td><code>${esc(e.version)}</code></td><td>${parts.map(esc).join("<br>")}${errs}</td><td>${Math.round((e.durationMs ?? 0) / 1000)} s</td></tr>`;
    });
  return PAGE(
    `${evs.at(-1)?.user}@${evs.at(-1)?.host}`,
    `<p><a href="../${q}">all installations</a></p>${ws}<h2>Ticks that did something</h2><table><tr><th>UTC</th><th>version</th><th>what</th><th>took</th></tr>${ticks.join("")}</table>`,
  );
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((res, rej) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > BODY_MAX) {
        rej(new Error("too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => res(Buffer.concat(chunks).toString("utf8")));
    req.on("error", rej);
  });
}

export function startLogServer(opts: { dir: string; port: number; host: string; token?: string }): Promise<{ server: Server; url: string }> {
  mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const given = req.headers.authorization?.replace(/^Bearer\s+/i, "") ?? url.searchParams.get("token") ?? "";
    if (opts.token && given !== opts.token) {
      res.writeHead(401, { "content-type": "text/plain" }).end("token required\n");
      return;
    }
    const q = opts.token ? `?token=${encodeURIComponent(opts.token)}` : "";
    try {
      if (req.method === "POST" && url.pathname === "/ingest") {
        const by = new Map<string, string[]>();
        for (const line of (await readBody(req)).split("\n")) {
          if (!line.trim()) continue;
          let e: Ev;
          try {
            e = JSON.parse(line);
          } catch {
            continue;
          }
          if (typeof e.host !== "string" || typeof e.at !== "string") continue;
          const id = safe(`${e.user ?? "unknown"}@${e.host}`);
          by.set(id, [...(by.get(id) ?? []), JSON.stringify({ ...e, received: new Date().toISOString() })]);
        }
        for (const [id, lines] of by) {
          const file = join(opts.dir, `${id}.jsonl`);
          if (existsSync(file) && statSync(file).size > FILE_MAX) renameSync(file, `${file}.1`);
          appendFileSync(file, lines.join("\n") + "\n", { mode: 0o600 });
        }
        res.writeHead(204).end();
        return;
      }
      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(overview(opts.dir, q));
        return;
      }
      const m = /^\/h\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && m) {
        const page = machine(opts.dir, decodeURIComponent(m[1]!), q);
        if (page) {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page);
          return;
        }
      }
      res.writeHead(404, { "content-type": "text/plain" }).end("not found\n");
    } catch (e) {
      res.writeHead(500, { "content-type": "text/plain" }).end(`${(e as Error).message}\n`);
    }
  });
  return new Promise((resolve) =>
    server.listen(opts.port, opts.host, () => {
      const a = server.address();
      const port = typeof a === "object" && a ? a.port : opts.port;
      resolve({ server, url: `http://${opts.host === "0.0.0.0" ? hostnameForUrl() : opts.host}:${port}` });
    }),
  );
}

function hostnameForUrl(): string {
  return hostname();
}
