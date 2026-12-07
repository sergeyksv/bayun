import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "bayun-nap-"));
  process.env.BAYUN_HOME = join(tmp, ".bayun");
});
const core = await import("../src/index.ts");

function fakeLlm(answer: (prompt: string) => string) {
  const prompts: string[] = [];
  return {
    prompts,
    llm: { model: "fake", async chat(req: any) { const p = req.messages.at(-1).content; prompts.push(p); return { text: answer(p), toolCalls: [], usage: { input: 100, output: 20 } }; } },
  };
}

function setup() {
  const root = join(tmp, "proj");
  mkdirSync(root, { recursive: true });
  const ws = core.ensureWorkspace(root)!;
  const s = core.MemorySession.open({ agent: "dsh", session: "s-1", cwd: root, started: "2026-12-06T10:00:00.000Z", workspaces: [ws.id] });
  s.append({ kind: "user", time: new Date("2026-12-06T10:00:01Z"), text: "let us describe the stable layout for OTA v4" });
  s.append({ kind: "assistant", time: new Date("2026-12-06T10:00:02Z"), text: "Described it in docs/ota.md" });
  const other = core.MemorySession.open({ agent: "dsh", session: "s-other", cwd: "/elsewhere", started: "2026-12-06T09:00:00.000Z", workspaces: ["other-ws"] });
  other.append({ kind: "user", time: new Date("2026-12-06T09:00:01Z"), text: "foreign" });
  return { ws, s };
}

const GOOD = (file: string) =>
  `<recap>\n## What we worked on\n- Stable layout for OTA v4 [↗](~/.bayun/memory/${file}#t001) and a broken one [↗](~/.bayun/memory/${file}#t999)\n</recap>\n<session n="1">Describing the OTA v4 stable layout</session>`;

test("nap writes recap and session lines, advances cursors, skips when nothing new", async () => {
  const { ws, s } = setup();
  const file = s.path.slice(core.memoryDir().length + 1);
  const f = fakeLlm(() => GOOD(file));
  const r = await core.nap(ws, { llm: f.llm });
  assert.equal(r.calls, 1);
  assert.equal(r.sessions, 1);
  assert.doesNotMatch(f.prompts[0]!, /foreign/, "only this workspace's memory");
  assert.match(f.prompts[0]!, /stable layout for OTA v4/);

  const recap = readFileSync(join(ws.root, ".bayun", "recap.md"), "utf8");
  assert.match(recap, /#t001\)/, "valid link kept");
  assert.doesNotMatch(recap, /t999/, "broken link removed");
  assert.match(readFileSync(join(ws.root, ".bayun", "sessions.md"), "utf8"), /Describing the OTA v4 stable layout/);

  assert.equal((await core.nap(ws, { llm: f.llm })).skipped, "nothing new in memory");

  s.append({ kind: "user", time: new Date("2026-12-06T11:00:00Z"), text: "now cc flasher" });
  await core.nap(ws, { llm: f.llm });
  assert.match(f.prompts[1]!, /now cc flasher/);
  assert.doesNotMatch(f.prompts[1]!, /let us describe/, "already processed entries are not resent");
  assert.match(f.prompts[1]!, /Previous recap:\n## What we worked on/);
  assert.match(f.prompts[1]!, /previous line: Describing the OTA v4 stable layout/);
});

test("invalid model output changes nothing", async () => {
  const { ws } = setup();
  for (const bad of ["no tags", "<recap>short</recap>", "<recap>\n## What we worked on\n- key sk-abcdefghijklmnopqrstuvwxyz123456\n</recap>"]) {
    await assert.rejects(core.nap(ws, { llm: fakeLlm(() => bad).llm }), core.NapError);
  }
  assert.equal(existsSync(join(ws.root, ".bayun", "recap.md")), false);
  assert.equal(core.pendingChunks(ws).length, 1, "cursor not advanced");
});

test("a malformed answer is retried once with a format reminder", async () => {
  const { ws, s } = setup();
  const file = s.path.slice(core.memoryDir().length + 1);
  let n = 0;
  const f = fakeLlm(() => (++n === 1 ? "Here is the digest: ..." : GOOD(file)));
  const r = await core.nap(ws, { llm: f.llm });
  assert.equal(r.calls, 2);
  assert.ok(existsSync(join(ws.root, ".bayun", "recap.md")));
});

test("large backlog is processed in several batches cut at entry boundaries", async () => {
  const { ws, s } = setup();
  for (let i = 0; i < 50; i++) s.append({ kind: "assistant", time: new Date(), text: "x".repeat(200) });
  const file = s.path.slice(core.memoryDir().length + 1);
  const f = fakeLlm(() => GOOD(file));
  const r = await core.nap(ws, { llm: f.llm, maxChars: 3000 });
  assert.ok(r.calls > 2);
  for (const p of f.prompts.slice(1)) assert.match(p, /continued/);
  assert.equal(core.pendingChunks(ws).length, 0);
});

test("cursors survive a change of the session's frontmatter (owners added or removed)", async () => {
  const root = join(tmp, "proj2");
  mkdirSync(root, { recursive: true });
  const ws = core.ensureWorkspace(root)!;
  const s = core.MemorySession.open({ agent: "dsh", session: "s-hdr", cwd: root, started: "2026-12-06T10:00:00.000Z", workspaces: [ws.id] });
  s.append({ kind: "user", time: new Date("2026-12-06T10:00:01Z"), text: "first" });
  const file = core.scanMemory().find((r) => r.session === "s-hdr")!.file;
  const abs = join(core.memoryDir(), file);
  const end = readFileSync(abs).length;
  const st = core.readState(ws);
  st.nap.cursors[file] = end;
  core.writeState(ws, st);
  assert.match(readFileSync(join(root, ".bayun", "STATE.md"), "utf8"), /cursorBase: body/);
  // Owners change: the header grows, the body stays.
  s.addWorkspace("another-workspace-id-0000-0000-000000000000");
  assert.ok(readFileSync(abs).length > end, "header grew");
  assert.equal(core.readState(ws).nap.cursors[file], readFileSync(abs).length, "cursor still at the end of the body");
});
