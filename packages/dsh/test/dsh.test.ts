import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "bayun-dsh-"));
  process.env.BAYUN_HOME = join(tmp, ".bayun");
});

const { Capture, recapContext } = await import("../src/index.ts");
const core = await import("@bayun/core");

const T = Date.parse("2026-12-06T12:00:00Z");
const ev = (seq: number, type: string, data: unknown) => ({ seq, type, time: T + seq * 1000, data });

test("capture writes a lossless session into memory", () => {
  const ws = { id: "ws-1", root: join(tmp, "proj") };
  const cap = new Capture({ resolveWorkspace: () => ws });
  const header = { id: "session-abcdef12-0000", createdAt: T, cwd: ws.root, agentPreset: "standard" };
  const events = [
    ev(1, "turn/start", { turn: 1 }),
    ev(2, "user/message", { id: "u1", role: "user", content: [{ type: "text", text: "flash the board" }] }),
    ev(3, "assistant/message", { turn: 1, step: 1, message: { role: "assistant", content: [
      { type: "reasoning", text: "need cc flasher" },
      { type: "text", text: "Starting." },
      { type: "tool-call", id: "c1", name: "bash", arguments: "{}" },
    ] } }),
    ev(4, "tool/call", { turn: 1, step: 1, callId: "c1", name: "bash", arguments: '{"command":"cc-flasher -p /dev/ttyUSB0"}' }),
    ev(5, "tool/result", { turn: 1, step: 1, message: { role: "tool", toolCallId: "c1", content: [{ type: "text", text: "OK" }] } }),
    ev(6, "step/end", { turn: 1, step: 1 }),
    ev(7, "turn/end", { turn: 1, reason: { kind: "completed" } }),
  ];
  for (const e of events) cap.handle(header, e);

  const rows = core.scanMemory();
  assert.equal(rows.length, 1);
  const r = rows[0]!;
  assert.equal(r.agent, "dsh");
  assert.deepEqual(r.workspaces, ["ws-1"]);
  assert.equal(r.entries, 4, "user, assistant, tool_call, turn end; the result is an inline status");

  const text = readFileSync(join(core.memoryDir(), r.file), "utf8");
  assert.match(text, /· tool_call · bash\n\ncall: `c1`\n\n```yaml\ncommand: cc-flasher -p \/dev\/ttyUSB0\n```/);
  assert.match(text, /\n→ bash ok · 0\.0 KB · seq 5\n/, "status right after its call omits the call id");
  assert.doesNotMatch(text, /```\nOK\n```/);
  assert.doesNotMatch(text, /need cc flasher/, "reasoning is not kept");
});

test("user-role messages injected by dsh are dropped", async () => {
  const { toEntries } = await import("../src/index.ts");
  const human = toEntries(ev(1, "user/message", { content: [{ type: "text", text: "do it" }], source: { kind: "user" } }), new Map());
  const inj = toEntries(ev(2, "user/message", { content: [{ type: "text", text: "job done" }], source: { kind: "tool-jobs" } }), new Map());
  assert.equal(human[0]!.kind, "user");
  assert.deepEqual(inj, []);
});

test("tool results become status lines; errors keep a tail; human answers are kept", async () => {
  const { toEntries, ERROR_TAIL } = await import("../src/index.ts");
  const names = new Map([["c1", "bash"], ["c2", "bash"], ["c3", "ask_user_question"], ["c4", "web_fetch"]]);
  const res = (seq: number, id: string, text: string, extra = {}) => toEntries(ev(seq, "tool/result", { message: { toolCallId: id, content: [{ type: "text", text }], ...extra } }), names)[0]!;

  const ok = res(10, "c1", "x".repeat(5000) + "\n[exit code: 0]");
  assert.equal(ok.inline, true);
  assert.equal(ok.output, undefined);
  assert.match(ok.text!, /^ok · 4\.9 KB · seq 10$/);

  const fail = res(11, "c2", "line\n".repeat(500) + "Permission denied: /dev/ttyUSB0\n[exit code: 1]");
  assert.equal(fail.isError, true);
  assert.match(fail.text!, /^error · exit 1 · /);
  assert.ok(fail.output!.length <= ERROR_TAIL + 2);
  assert.match(fail.output!, /Permission denied: \/dev\/ttyUSB0/);

  const human = res(12, "c3", '{"answers":[{"selected":["Adventurer 5M"]}]}');
  assert.equal(human.inline, undefined);
  assert.equal(human.text, "human answer");
  assert.match(human.output!, /Adventurer 5M/);

  const flagged = res(13, "c4", "Error: fetch failed", { isError: true });
  assert.match(flagged.text!, /^error · /);
});

test("long tool arguments are trimmed, short ones kept", async () => {
  const { toEntries, ARG_LIMIT } = await import("../src/index.ts");
  const big = "a".repeat(ARG_LIMIT * 3);
  const [e] = toEntries(ev(1, "tool/call", { callId: "w", name: "write", arguments: JSON.stringify({ path: "/x.py", content: big }) }), new Map());
  const input = e!.input as { path: string; content: string };
  assert.equal(input.path, "/x.py");
  assert.ok(input.content.length < ARG_LIMIT + 100);
  assert.match(input.content, /\[trimmed by bayun: 6\.0 KB\]$/);
});

test("capture ignores sessions with no content and never throws", () => {
  const cap = new Capture({ resolveWorkspace: () => { throw new Error("boom"); } });
  const header = { id: "s-empty", createdAt: T, cwd: "/nowhere", agentPreset: "standard" };
  cap.handle(header, ev(1, "step/start", { turn: 1, step: 1 }));
  assert.equal(core.scanMemory().length, 0);
  cap.handle(header, ev(2, "user/message", { content: "hi" }));
  assert.deepEqual(core.scanMemory()[0]!.workspaces, []);
});

test("programmatic sessions are skipped, subagent tasks are not attributed to the human", () => {
  const cap = new Capture({ resolveWorkspace: () => null });
  const msg = ev(1, "user/message", { content: "summarize this turn", source: { kind: "user" } });
  cap.handle({ id: "s-prog", createdAt: T, cwd: "/w" }, msg);
  assert.equal(core.scanMemory().length, 0);
  cap.handle({ id: "s-sub", createdAt: T, cwd: "/w", agentPreset: "standard", origin: "subagent", delegationDepth: 1, parentSession: "s-parent" }, msg);
  const [row] = core.scanMemory();
  const text = readFileSync(join(core.memoryDir(), row!.file), "utf8");
  assert.match(text, /^subagent: true$/m);
  assert.match(text, /· event\n\ntask from the parent agent:\n\nsummarize this turn/);
});

test("recap context is empty without outputs and lists recap, lore index and dreams count when present", () => {
  const root = join(tmp, "proj");
  mkdirSync(join(root, ".bayun", "lore"), { recursive: true });
  mkdirSync(join(root, ".bayun", "dreams"), { recursive: true });
  writeFileSync(join(root, ".bayun", "WORKSPACE.md"), "---\nid: ws-1\n---\n");
  assert.equal(recapContext(root), "");
  writeFileSync(join(root, ".bayun", "recap.md"), "<!-- bayun nap -->\n\nWorked on OTA v4.");
  writeFileSync(join(root, ".bayun", "lore", "ota.md"), "---\ntitle: OTA stable layout\nsummary: why and how\n---\n- fact\n");
  writeFileSync(join(root, ".bayun", "dreams", "D0001-x.md"), "---\nid: D0001\ntitle: x\nstatus: new\naction: docs\n---\n");
  const c = recapContext(join(root, "sub"));
  assert.match(c, /Worked on OTA v4\./);
  assert.doesNotMatch(c, /<!--/);
  assert.match(c, /- OTA stable layout — why and how \(`ota\.md`\)/);
  assert.match(c, /Open proposals from sleep: 1/);
  assert.equal(recapContext("/definitely/not/a/workspace"), "");
});
