import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "bayun-acc-"));
  process.env.BAYUN_HOME = join(tmp, ".bayun");
});
const core = await import("../src/index.ts");

function setup() {
  const root = join(tmp, "proj");
  mkdirSync(join(root, "x"), { recursive: true });
  const ws = core.ensureWorkspace(root)!;
  const s = core.MemorySession.open({ agent: "dsh", session: "s-1", cwd: root, started: "2026-12-06T10:00:00.000Z", workspaces: [ws.id] });
  s.append({ kind: "user", time: new Date("2026-12-06T10:00:01Z"), text: "why did the stable layout not make it into OTA v4?" });
  s.append({ kind: "assistant", time: new Date("2026-12-06T10:00:02Z"), text: "The \"not a requirement\" mark was never revisited." });
  s.append({ kind: "user", time: new Date("2026-12-06T10:00:03Z"), text: "ok, cc flasher next" });
  mkdirSync(join(root, ".bayun", "lore"), { recursive: true });
  writeFileSync(join(root, ".bayun", "lore", "ota.md"), "---\ntitle: OTA\nsummary: stable layout\n---\n- Stable layout is described in mech-stable-layout v1\n");
  mkdirSync(join(root, ".bayun", "dreams"), { recursive: true });
  writeFileSync(join(root, ".bayun", "dreams", "D0001-flasher.md"), "---\nid: D0001\ntitle: Describe cc flasher\nstatus: new\naction: skill\n---\n\n## Why\nbecause\n");
  return { ws, s };
}

test("search finds lore and memory entries with anchors", () => {
  const { ws, s } = setup();
  const hits = core.search(ws, "Stable LAYOUT");
  assert.equal(hits[0]!.source, "lore");
  const mem = hits.filter((h) => h.source === "memory");
  assert.equal(mem.length, 1);
  assert.equal(mem[0]!.ref, `${s.path.slice(core.memoryDir().length + 1)}#t001`);
  assert.deepEqual(core.search(ws, "stable flasher"), []);
});

test("readEntry returns the entry with neighbours, accepts ~/.bayun paths", () => {
  const { s } = setup();
  const file = s.path.slice(core.memoryDir().length + 1);
  const t = core.readEntry(`~/.bayun/memory/${file}#t002`, 1);
  assert.match(t, /## t001 /);
  assert.match(t, /## t002 /);
  assert.match(t, /## t003 /);
  assert.throws(() => core.readEntry(`../../etc/passwd#t001`), /no such memory file/);
  assert.throws(() => core.readEntry(`${file}#t999`), /no entry/);
});

test("dream decisions update status, note and index; reject needs a reason", () => {
  const { ws } = setup();
  assert.equal(core.listDreams(ws, "new").length, 1);
  assert.throws(() => core.decideDream(ws, "D0001", "reject"), /needs a reason/);
  const d = core.decideDream(ws, "D0001", "reject", "it is in the README already", new Date("2026-12-07T00:00:00Z"));
  assert.equal(d.status, "rejected");
  const text = readFileSync(join(ws.root, ".bayun", "dreams", "D0001-flasher.md"), "utf8");
  const fm = core.parseMd<any>(text).data;
  assert.deepEqual(fm.decisions, [{ date: "2026-12-07", status: "rejected", note: "it is in the README already" }]);
  assert.match(core.formatDream(d), /- 2026-12-07: rejected \(it is in the README already\)/);
  assert.match(readFileSync(join(ws.root, ".bayun", "dreams", "INDEX.md"), "utf8"), /D0001 \| rejected/);
  assert.equal(core.sessionContext(ws).includes("Open proposals"), false);
  core.decideDream(ws, "D0001", "reopen");
  assert.equal(core.listDreams(ws, "new").length, 1);
});
