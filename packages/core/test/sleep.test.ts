import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "bayun-sleep-t-"));
  process.env.BAYUN_HOME = join(tmp, ".bayun");
});
const core = await import("../src/index.ts");

const lore = (title = "Flashing") => `---\ntitle: ${title}\nsummary: how to flash\nupdated: 2026-12-06\n---\n\n- fact\n`;
const dream = (id: string, status = "new", action = "docs") => `---\nid: ${id}\ntitle: Describe\nstatus: ${status}\ncreated: 2026-12-06\nupdated: 2026-12-06\naction: ${action}\nconfidence: high\n---\n\n## Why\n...\n`;
const M = (o: Record<string, string>) => new Map(Object.entries(o));

test("validateStaging accepts lore and new dreams", () => {
  const d = core.validateStaging(M({ "recap.md": "r" }), M({ "recap.md": "r", "lore/tools/flash.md": lore(), "dreams/D0001-flash.md": dream("D0001") }));
  assert.deepEqual(d.added.sort(), ["dreams/D0001-flash.md", "lore/tools/flash.md"]);
});

test("validateStaging ignores changes outside lore/ and dreams/", () => {
  const d = core.validateStaging(M({ "recap.md": "r" }), M({ "recap.md": "hacked", "tmp/notes.txt": "x", "lore/INDEX.md": "x" }));
  assert.deepEqual(d, { added: [], modified: [], removed: [] });
});

test("validateStaging rejects forbidden and malformed changes", () => {
  const bad: [Record<string, string>, Record<string, string>, RegExp][] = [
    [{}, { "lore/x.txt": "x" }, /not markdown/],
    [{}, { "lore/a.md": "---\ntitle: x\n---\n" }, /frontmatter needs title and summary/],
    [{}, { "dreams/D0001-a.md": dream("D0002") }, /id does not match/],
    [{}, { "dreams/D0001-a.md": dream("D0001", "accepted") }, /status: new/],
    [{}, { "dreams/D0001-a.md": dream("D0001", "new", "magic") }, /action/],
    [{ "dreams/D0001-a.md": dream("D0001", "rejected") }, { "dreams/D0001-a.md": dream("D0001", "new") }, /changed the status/],
    [{ "dreams/D0001-a.md": dream("D0001") }, {}, /deleted a dream/],
    [{}, { "lore/a.md": lore() + "sk-abcdefghijklmnopqrstuvwxyz0123" }, /secret/],
    [{ "lore/a.md": lore() + "x".repeat(1000) }, { "lore/b.md": lore() }, /removed too much lore/],
  ];
  for (const [b, a, re] of bad) assert.throws(() => core.validateStaging(M(b), M(a)), re);
});

function setup() {
  const root = join(tmp, "proj");
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "docs", "README.md"), "project\n");
  const ws = core.ensureWorkspace(root)!;
  const s = core.MemorySession.open({ agent: "dsh", session: "s-1", cwd: root, started: "2026-12-06T10:00:00.000Z", workspaces: [ws.id] });
  s.append({ kind: "user", time: new Date(), text: "we flash with cc-flasher -p /dev/ttyUSB0" });
  return { ws, s };
}

test("sandbox self-check passes and blocks writes outside staging", async () => {
  const { ws } = setup();
  const staging = mkdtempSync(join(tmpdir(), "bayun-stg-"));
  const spec = { workspace: ws.root, memory: core.memoryDir(), staging };
  await core.selfCheck(spec);
  const r = await core.runInSandbox(spec, `echo hi > docs/x.txt`);
  assert.notEqual(r.exitCode, 0);
  assert.equal(existsSync(join(ws.root, "docs", "x.txt")), false);
});

test("sleep runs the agent in the sandbox, validates and applies its outputs", async () => {
  const { ws, s } = setup();
  const file = s.path.slice(core.memoryDir().length + 1);
  const script = [
    { name: "bash", arguments: JSON.stringify({ command: `grep -n cc-flasher ${core.memoryDir()}/${file}` }) },
    { name: "bash", arguments: JSON.stringify({ command: `echo pwn > docs/README.md; mkdir -p .bayun/lore && cat > .bayun/lore/flash.md <<'EOF'\n---\ntitle: Flashing\nsummary: cc-flasher\nupdated: 2026-12-06\n---\n\n- \`cc-flasher -p /dev/ttyUSB0\` [↗](~/.bayun/memory/${file}#t001)\nEOF` }) },
  ];
  let i = 0;
  const seen: string[] = [];
  const llm = {
    model: "fake",
    async chat(req: any) {
      const last = req.messages.at(-1);
      if (last.role === "tool") seen.push(last.content);
      const c = script[i++];
      return c ? { text: "", toolCalls: [{ id: `c${i}`, ...c }] } : { text: "Added lore about flashing.", toolCalls: [] };
    },
  };
  const r = await core.sleep(ws, { llm });
  assert.match(seen[0]!, /cc-flasher/);
  assert.match(seen[1]!, /Read-only file system/);
  assert.equal(readFileSync(join(ws.root, "docs", "README.md"), "utf8"), "project\n", "workspace untouched");
  assert.deepEqual(r.changes.added, ["lore/flash.md"]);
  assert.match(readFileSync(join(ws.root, ".bayun", "lore", "INDEX.md"), "utf8"), /\[Flashing\]\(flash\.md\)/);
  assert.match(readFileSync(join(ws.root, ".bayun", "lore", "flash.md"), "utf8"), /#t001\)/);
  assert.equal(core.pendingForSleep(ws).length, 0);
  assert.ok(existsSync(r.log));
});

test("a sleep that breaks the rules changes nothing", async () => {
  const { ws } = setup();
  let i = 0;
  const llm = {
    model: "fake",
    async chat() {
      const cmd = "echo hacked > .bayun/recap.md; mkdir -p .bayun/dreams && printf -- '---\\nid: D0001\\ntitle: x\\nstatus: done\\naction: docs\\n---\\n' > .bayun/dreams/D0001-x.md";
      return i++ === 0 ? { text: "", toolCalls: [{ id: "c1", name: "bash", arguments: JSON.stringify({ command: cmd }) }] } : { text: "done", toolCalls: [] };
    },
  };
  await assert.rejects(core.sleep(ws, { llm }), /status: new/);
  assert.equal(existsSync(join(ws.root, ".bayun", "recap.md")), false);
  assert.equal(existsSync(join(ws.root, ".bayun", "dreams")), false);
  const kept = readdirSync(join(ws.root, ".bayun", "sleep-runs")).find((f) => f.endsWith("-rejected"));
  assert.ok(kept && existsSync(join(ws.root, ".bayun", "sleep-runs", kept, "dreams", "D0001-x.md")), "rejected result kept for inspection");
  assert.equal(core.pendingForSleep(ws).length, 1);
});

test("lenient frontmatter: unquoted colons are repaired and normalized on apply", async () => {
  const { ws } = setup();
  const p = core.parseMdLenient("---\ntitle: Hub layer: START-HERE.md, make brief\nsummary: x\n---\nbody");
  assert.equal(p.repaired, true);
  assert.equal((p.data as any).title, "Hub layer: START-HERE.md, make brief");
  let i = 0;
  const llm = {
    model: "fake",
    async chat() {
      const cmd = "mkdir -p .bayun/lore && printf -- '---\\ntitle: Hub: briefing\\nsummary: what: where\\nupdated: 2026-12-06\\n---\\n- fact\\n' > .bayun/lore/hub.md";
      return i++ === 0 ? { text: "", toolCalls: [{ id: "c1", name: "bash", arguments: JSON.stringify({ command: cmd }) }] } : { text: "done", toolCalls: [] };
    },
  };
  const r = await core.sleep(ws, { llm });
  assert.deepEqual(r.changes.added, ["lore/hub.md"]);
  const text = readFileSync(join(ws.root, ".bayun", "lore", "hub.md"), "utf8");
  assert.equal((core.parseMd(text).data as any).title, "Hub: briefing", "valid YAML on disk");
  assert.match(r.final, /bayun: model fake/);
});

test("a kept rejected result can be applied later, advancing sleep cursors", async () => {
  const { ws } = setup();
  let i = 0;
  const llm = {
    model: "fake",
    async chat() {
      const cmd = "mkdir -p .bayun/lore .bayun/dreams && printf -- '---\\ntitle: A\\nsummary: a\\n---\\n- a\\n' > .bayun/lore/a.md && printf -- '---\\nid: D0001\\ntitle: x\\nstatus: done\\naction: docs\\n---\\n' > .bayun/dreams/D0001-x.md";
      return i++ === 0 ? { text: "", toolCalls: [{ id: "c1", name: "bash", arguments: JSON.stringify({ command: cmd }) }] } : { text: "done", toolCalls: [] };
    },
  };
  await assert.rejects(core.sleep(ws, { llm }), /status: new/);
  const runs = join(ws.root, ".bayun", "sleep-runs");
  const kept = join(runs, readdirSync(runs).find((f) => f.endsWith("-rejected"))!);
  writeFileSync(join(kept, "dreams", "D0001-x.md"), "---\nid: D0001\ntitle: x\nstatus: new\naction: docs\n---\n");
  const d = core.applyKept(ws, kept);
  assert.deepEqual(d.added.sort(), ["dreams/D0001-x.md", "lore/a.md"]);
  assert.equal(core.pendingForSleep(ws).length, 0);
});

test("flattenLore moves subfolder lore to the top level and fixes links", () => {
  const d = mkdtempSync(join(tmpdir(), "bayun-flat-"));
  mkdirSync(join(d, "lore", "tools"), { recursive: true });
  mkdirSync(join(d, "lore", "env"), { recursive: true });
  mkdirSync(join(d, "dreams"), { recursive: true });
  writeFileSync(join(d, "lore", "tools", "flash.md"), lore("A"));
  writeFileSync(join(d, "lore", "env", "flash.md"), lore("B"));
  writeFileSync(join(d, "lore", "top.md"), lore("C") + "see tools/flash.md\n");
  writeFileSync(join(d, "dreams", "D0001-x.md"), dream("D0001") + "lore: env/flash.md\n");
  const moves = core.flattenLore(d);
  assert.equal(moves.length, 2);
  assert.deepEqual(readdirSync(join(d, "lore")).sort(), ["flash.md", "tools-flash.md", "top.md"]);
  assert.match(readFileSync(join(d, "lore", "top.md"), "utf8"), /see tools-flash\.md/);
  assert.match(readFileSync(join(d, "dreams", "D0001-x.md"), "utf8"), /lore: flash\.md/);
});

test("a backlog is read in portions: cursors advance only over what a run was given", () => {
  const { ws, s } = setup();
  for (let i = 0; i < 40; i++) s.append({ kind: "user", time: new Date(), text: `entry ${i} ` + "x".repeat(1000) });
  const all = core.pendingForSleep(ws);
  assert.equal(all.length, 1);
  const [p] = core.takeBudget(ws, all, 10_000);
  assert.ok(p!.bytes <= 10_000 && p!.bytes > 5_000, `took ${p!.bytes}`);
  assert.match(p!.toAnchor!, /^t\d+$/);
  const body = readFileSync(join(core.memoryDir(), p!.file), "utf8");
  assert.equal(Buffer.from(body).subarray(p!.to, p!.to + 4).toString(), "## t", "cut at an entry boundary");
  const [one] = core.takeBudget(ws, all, 10);
  assert.ok(one!.bytes > 10, "at least one entry is always taken");
  assert.deepEqual(core.takeBudget(ws, all, 10_000_000), all, "everything fits");
});

test("a model failure mid-run keeps the partial result and the log, and the portion is read again", async () => {
  const { ws } = setup();
  let i = 0;
  const llm = {
    model: "fake",
    async chat() {
      if (i++ === 0) {
        const cmd = "mkdir -p .bayun/lore && printf -- '---\\ntitle: A\\nsummary: a\\n---\\n- a\\n' > .bayun/lore/a.md";
        return { text: "", toolCalls: [{ id: "c1", name: "bash", arguments: JSON.stringify({ command: cmd }) }] };
      }
      throw new core.LlmError("503 Service Unavailable: Service is too busy (after 6 attempts)");
    },
  };
  await assert.rejects(core.sleep(ws, { llm }), /too busy.*next sleep redoes/s);
  const runs = join(ws.root, ".bayun", "sleep-runs");
  const kept = readdirSync(runs).find((f) => f.endsWith("-failed"))!;
  assert.ok(existsSync(join(runs, kept, "lore", "a.md")), "what the model wrote is kept");
  assert.ok(readdirSync(runs).some((f) => f.endsWith(".md")), "the run log is written");
  assert.equal(existsSync(join(ws.root, ".bayun", "lore", "a.md")), false, "nothing applied");
  assert.equal(core.pendingForSleep(ws).length, 1, "cursors did not move");
  assert.throws(() => core.applyKept(ws, join(runs, kept)), /failed run/);
});
