import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const tmp = mkdtempSync(join(tmpdir(), "bayun-ui-"));
process.env.BAYUN_HOME = join(tmp, ".bayun");
const core = await import("@bayun/core");
const ui = await import("../src/index.ts");

const root = join(tmp, "proj");
mkdirSync(root, { recursive: true });
const ws = core.ensureWorkspace(root)!;
const s = core.MemorySession.open({ agent: "dsh", session: "s-1", cwd: root, started: "2026-12-06T10:00:00.000Z", workspaces: [ws.id] });
s.append({ kind: "user", time: new Date("2026-12-06T10:00:01Z"), text: "flash with cc-flasher <script>alert(1)</script>" });
const file = core.scanMemory()[0]!.file;
mkdirSync(join(root, ".bayun", "lore"), { recursive: true });
mkdirSync(join(root, ".bayun", "dreams"), { recursive: true });
writeFileSync(join(root, ".bayun", "lore", "flash.md"), `---\ntitle: Flashing\nsummary: how\n---\n\n- cc-flasher [↗](~/.bayun/memory/${file}#t001) <img src=x onerror=alert(1)> [bad](javascript:alert(1)) see [other](other.md)\n`);
writeFileSync(join(root, ".bayun", "dreams", "D0001-flash.md"), `---\nid: D0001\ntitle: Document flashing\nstatus: new\naction: docs\nconfidence: high\n---\n\n## Why\nexplained twice [↗](~/.bayun/memory/${file}#t001)\n`);

const server = createServer((req, res) => void ui.createUiHandler({ base: "/bayun" })(req, res));
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(server.address() as any).port}/bayun`;
const get = async (p: string) => { const r = await fetch(base + p); return [r.status, await r.text()] as const; };
const post = (p: string, form: Record<string, string>) => fetch(base + p, { method: "POST", body: new URLSearchParams(form), redirect: "manual" });
test.after(() => server.close());

test("dreams page lists open dreams with links under the base path", async () => {
  const [st, html] = await get("/");
  assert.equal(st, 200);
  assert.match(html, new RegExp(`href="/bayun/w/${ws.id}/dreams/D0001"`));
});

test("markdown is rendered safely and links point to UI pages", async () => {
  const [, html] = await get(`/w/${ws.id}/lore/flash.md`);
  assert.doesNotMatch(html, /<img|<script|javascript:/i);
  assert.match(html, /&lt;img src=x/);
  assert.match(html, new RegExp(`href="/bayun/m\\?ref=${encodeURIComponent(`${file}#t001`)}"`));
  assert.match(html, new RegExp(`href="/bayun/w/${ws.id}/lore/other.md"`));
  assert.equal((await get(`/w/${ws.id}/lore/..%2F..%2FWORKSPACE.md`))[0], 404);
});

test("memory entries open from links, highlighted and escaped", async () => {
  const [st, html] = await get(`/m?ref=${encodeURIComponent(`${file}#t001`)}`);
  assert.equal(st, 200);
  assert.match(html, /<h2 id="t001" class="target">/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.equal((await get(`/m?ref=${encodeURIComponent("../../etc/passwd#t001")}`))[0], 404);
});

test("decisions: reject needs a reason, accept records it in frontmatter", async () => {
  const bad = await post(`/w/${ws.id}/dreams/D0001`, { decision: "reject", note: "" });
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /reason/);
  assert.equal((await post(`/w/${ws.id}/dreams/D0001`, { decision: "delete" })).status, 400);
  const ok = await post(`/w/${ws.id}/dreams/D0001`, { decision: "accept", note: "next release" });
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.get("location"), `/bayun/w/${ws.id}/dreams/D0001`);
  const text = readFileSync(join(root, ".bayun", "dreams", "D0001-flash.md"), "utf8");
  assert.match(text, /status: accepted/);
  assert.match(text, /note: next release/);
});

test("/here opens the workspace of a session cwd, including subfolders", async () => {
  mkdirSync(join(root, "src"), { recursive: true });
  const r = await fetch(`${base}/here?cwd=${encodeURIComponent(join(root, "src"))}`, { redirect: "manual" });
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("location"), `/bayun/w/${ws.id}`);
  const [st, html] = await get(`/here?cwd=${encodeURIComponent("/nonexistent/x")}`);
  assert.equal(st, 200);
  assert.match(html, /No bayun workspace here yet/);
});
