import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "bayun-cc-"));
  process.env.BAYUN_HOME = join(tmp, ".bayun");
});
const cc = await import("../src/index.ts");
const core = await import("@bayun/core");

const ws = (cwd: string) => ({ id: "ws:" + cwd, root: cwd });
const base = { sessionId: "abcd1234-0000", cwd: "/proj", type: "user" };
let t = 0;
const L = (o: object) => JSON.stringify({ ...base, timestamp: new Date(Date.UTC(2026, 11, 6, 10, 0, t++)).toISOString(), ...o });

const lines = [
  L({ origin: { kind: "human" }, message: { role: "user", content: "flash the board\n<system-reminder>noise</system-reminder>" } }),
  L({ type: "assistant", message: { content: [{ type: "thinking", thinking: "secret plan" }, { type: "text", text: "Starting." }, { type: "tool_use", id: "tu1", name: "Bash", input: { command: "cc-flasher -p /dev/ttyUSB0" } }] } }),
  L({ message: { content: [{ type: "tool_result", tool_use_id: "tu1", content: "flashed OK" }] } }),
  L({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu2", name: "AskUserQuestion", input: { q: "which board?" } }] } }),
  L({ message: { content: [{ type: "tool_result", tool_use_id: "tu2", content: "answer: CC2340" }] } }),
  L({ origin: { kind: "task-notification" }, message: { content: "<task-notification>done</task-notification>" } }),
  L({ isMeta: true, message: { content: "<local-command-stdout>x</local-command-stdout>" } }),
  L({ message: { content: "<command-name>/clear</command-name>\n<command-args></command-args>" } }),
  L({ type: "assistant", cwd: "/proj/sub", message: { content: [{ type: "tool_use", id: "tu3", name: "Bash", input: { command: "false" } }] } }),
  L({ cwd: "/proj/sub", message: { content: [{ type: "tool_result", tool_use_id: "tu3", content: "Exit code 1", is_error: true }] } }),
];

function write(name: string, ls: string[]) {
  const dir = join(tmp, "claude", "projects", "-proj");
  mkdirSync(dir, { recursive: true });
  const p = join(dir, name);
  writeFileSync(p, ls.join("\n") + "\n");
  return p;
}

test("parses a Claude Code log by the memory policy", () => {
  const path = write("abcd1234-0000.jsonl", lines);
  const s = cc.parseClaudeLog({ path, subagent: false }, ws)!;
  assert.equal(s.meta.agent, "claude-code");
  assert.deepEqual(s.meta.workspaces, ["ws:/proj"], "a folder inside the starting workspace stays in it");
  const kinds = s.entries.map((e: any) => (e.inline ? `→${e.text.split(" ")[0]}` : e.kind));
  assert.deepEqual(kinds, ["user", "assistant", "tool_call", "→ok", "tool_call", "tool_result", "event", "event", "tool_call", "→error"]);
  assert.equal((s.entries[0] as any).text, "flash the board", "reminders stripped");
  assert.equal((s.entries[5] as any).output, "answer: CC2340", "human answer kept");
  assert.match((s.entries[6] as any).text, /^command \/clear/);
  assert.match((s.entries[7] as any).text, /^cwd → `\/proj\/sub`/);
  assert.doesNotMatch(JSON.stringify(s.entries), /secret plan|task-notification|local-command/);
});

test("a workspace only passed through is 'touched', not an owner", () => {
  const many = [lines[0]!, ...Array.from({ length: 12 }, () => L({ type: "assistant", message: { content: [{ type: "text", text: "working" }] } })), L({ type: "assistant", cwd: "/other", message: { content: [{ type: "text", text: "peeked" }] } })];
  const path = write("abcd1234-0000.jsonl", many);
  const created: string[] = [];
  const make = (c: string) => (created.push(c), ws(c));
  // /other is not a workspace yet: passing through it creates nothing and notes nothing.
  const s = cc.parseClaudeLog({ path, subagent: false }, make, (c) => ({ root: c, ws: null }))!;
  assert.deepEqual(s.meta.workspaces, ["ws:/proj"]);
  assert.equal(s.meta.touched, undefined);
  assert.deepEqual(created, ["/proj"], "only the owner gets a workspace");
  // An existing workspace that was only passed through is noted as touched.
  const known = cc.parseClaudeLog({ path, subagent: false }, make, (c) => ({ root: c, ws: c === "/other" ? ws(c) : null }))!;
  assert.deepEqual(known.meta.touched, ["ws:/other"]);
});

test("a session started in the home directory owns a folder only by its share", () => {
  const home = L({ type: "assistant", cwd: "/home/u", message: { content: [{ type: "text", text: "hi" }] } });
  const peek = L({ type: "assistant", cwd: "/tmp", message: { content: [{ type: "text", text: "peek" }] } });
  const work = Array.from({ length: 10 }, () => L({ type: "assistant", cwd: "/proj", message: { content: [{ type: "text", text: "working" }] } }));
  const locate = (c: string) => (c === "/home/u" ? null : { root: c, ws: null });
  const s = cc.parseClaudeLog({ path: write("abcd1234-0001.jsonl", [home, peek, ...work]), subagent: false }, ws, locate)!;
  assert.deepEqual(s.meta.workspaces, ["ws:/proj"], "/tmp came first but is not where the session started");
});

test("harvest is idempotent and appends only new lines of a live session", () => {
  const path = write("abcd1234-0000.jsonl", lines.slice(0, 3));
  assert.equal(cc.harvestClaudeLog({ path, subagent: false }, ws), "created");
  assert.equal(cc.harvestClaudeLog({ path, subagent: false }, ws), "unchanged");
  appendFileSync(path, lines[3] + "\n" + lines[4] + "\n" + '{"type":"user","partial');
  assert.equal(cc.harvestClaudeLog({ path, subagent: false }, ws), "appended");
  const [row] = core.scanMemory();
  assert.match(readFileSync(join(core.memoryDir(), row!.file), "utf8"), /answer: CC2340/);
});

test("subagent logs get their own file and are not attributed to the human", () => {
  const parent = write("abcd1234-0000.jsonl", lines.slice(0, 1));
  const sub = join(tmp, "claude", "projects", "-proj", "abcd1234-0000", "subagents");
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(sub, "agent-ffee0011.jsonl"), L({ isSidechain: true, message: { content: "study the API" } }) + "\n");
  const logs = cc.listClaudeLogs(join(tmp, "claude"));
  assert.equal(logs.length, 2);
  for (const l of logs) cc.harvestClaudeLog(l, ws);
  const rows = core.scanMemory();
  assert.equal(rows.length, 2);
  const subRow = rows.find((r: any) => r.subagent)!;
  assert.match(subRow.file, /abcd1234-ffee0011\.md$/);
  assert.match(readFileSync(join(core.memoryDir(), subRow.file), "utf8"), /task from the parent agent:\n\nstudy the API/);
  void parent;
});

test("Claude Code memory notes become an append-only memory session", () => {
  const proj = join(tmp, "work", "my-repo");
  mkdirSync(proj, { recursive: true });
  const home = join(tmp, ".claude");
  const slug = proj.replace(/\//g, "-");
  const mem = join(home, "projects", slug, "memory");
  mkdirSync(mem, { recursive: true });
  writeFileSync(join(mem, "MEMORY.md"), "- index, skipped\n");
  writeFileSync(join(mem, "flash.md"), "Flash with cc-flasher -p /dev/ttyUSB0\n");
  writeFileSync(join(mem, "merge.md"), "Merge into develop directly\n");

  assert.equal(cc.decodeSlug(slug), proj, "slug with dashes decoded against the disk");
  const [n] = cc.listClaudeNotes(home);
  assert.equal(n!.cwd, proj);
  const resolve = (c: string) => core.ensureWorkspace(c);
  assert.equal(cc.harvestClaudeNotes(n!, resolve), "created");
  assert.equal(cc.harvestClaudeNotes(n!, resolve), "unchanged");

  writeFileSync(join(mem, "flash.md"), "Flash with cc-flasher -p /dev/ttyACM0\n");
  rmSync(join(mem, "merge.md"));
  assert.equal(cc.harvestClaudeNotes(n!, resolve), "appended");
  assert.equal(cc.harvestClaudeNotes(n!, resolve), "unchanged");

  const row = core.scanMemory().find((r) => r.agent === cc.NOTES_AGENT)!;
  const text = readFileSync(join(core.memoryDir(), row.file), "utf8");
  assert.equal((text.match(/^## t\d+ · /gm) ?? []).length, 4);
  assert.match(text, /note `flash\.md` · new · sha [0-9a-f]{8}\n\nFlash with cc-flasher -p \/dev\/ttyUSB0/);
  assert.match(text, /note `flash\.md` · updated · sha [0-9a-f]{8}\n\nFlash with cc-flasher -p \/dev\/ttyACM0/);
  assert.match(text, /note `merge\.md` · deleted/);
  assert.doesNotMatch(text, /index, skipped/);
});

test("a session started in a folder of related projects keeps nested repos in its scope", () => {
  const top = join(tmp, "work2");
  const repo = join(top, "firmware");
  mkdirSync(join(repo, ".git"), { recursive: true });
  const calls: string[] = [];
  const resolve = (c: string) => (calls.push(c), { id: "ws:" + c, root: c });
  const log = join(tmp, "s.jsonl");
  const mk = (cwd: string, text: string) => JSON.stringify({ ...base, cwd, timestamp: new Date(Date.UTC(2026, 11, 6, 11, 0, t++)).toISOString(), type: "assistant", message: { content: [{ type: "text", text }] } });
  writeFileSync(log, [mk(top, "start"), ...Array.from({ length: 9 }, (_, i) => mk(repo, `in repo ${i}`)), mk("/elsewhere", "x")].join("\n") + "\n");
  const s = cc.parseClaudeLog({ path: log, subagent: false }, resolve)!;
  assert.deepEqual(s.meta.workspaces, ["ws:" + top], "the nested repo does not become an owner");
  assert.equal(s.meta.touched, undefined, "a folder only passed through, not a workspace yet, is not noted");
  assert.ok(!calls.includes(repo), "no workspace is even created for the nested repo");
  assert.ok(!calls.includes("/elsewhere"), "nor for a folder only passed through");
});
