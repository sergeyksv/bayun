import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "bayun-tick-"));
  process.env.BAYUN_HOME = join(tmp, ".bayun");
});
const core = await import("../src/index.ts");

const llm = (file: () => string) => ({
  model: "fake",
  async chat() {
    return { text: `<recap>\n## What we worked on\n- something important and long enough for a recap ${file()}\n</recap><session n="1">line</session>`, toolCalls: [] };
  },
});

function setup() {
  const root = join(tmp, "proj");
  mkdirSync(root, { recursive: true });
  const ws = core.ensureWorkspace(root)!;
  const s = core.MemorySession.open({ agent: "dsh", session: "s-1", cwd: root, started: "2026-12-06T10:00:00.000Z", workspaces: [ws.id] });
  s.append({ kind: "user", time: new Date(), text: "hello" });
  return { ws, s };
}

test("tick waits for quiet memory, then naps; nothing to do afterwards", async () => {
  const { ws, s } = setup();
  const now = Date.now();
  const fake = llm(() => s.path);
  let r = await core.tick({ now: new Date(now + 60_000), nap: { llm: fake }, noSleep: true });
  assert.equal(r[0]!.action, "idle-wait");
  r = await core.tick({ now: new Date(now + 11 * 60_000), nap: { llm: fake }, noSleep: true });
  assert.equal(r[0]!.action, "nap");
  r = await core.tick({ now: new Date(now + 12 * 60_000), nap: { llm: fake }, noSleep: true });
  assert.equal(r[0]!.action, "nothing");
  assert.equal(core.registeredWorkspaces()[0]!.id, ws.id);
});

test("a live lock skips the workspace, a stale lock is taken over", async () => {
  const { ws, s } = setup();
  const later = new Date(Date.now() + 11 * 60_000);
  writeFileSync(join(ws.root, ".bayun", ".lock"), String(process.pid));
  assert.equal((await core.tick({ now: later, nap: { llm: llm(() => s.path) }, noSleep: true }))[0]!.action, "locked");
  writeFileSync(join(ws.root, ".bayun", ".lock"), "999999999");
  assert.equal((await core.tick({ now: later, nap: { llm: llm(() => s.path) }, noSleep: true }))[0]!.action, "nap");
});

// Wednesday 2026-12-09: 02:30 UTC is DeepSeek peak, 12:00 UTC is not.
const WED_PEAK = new Date("2026-12-09T02:30:00Z");
const WED_OFF = new Date("2026-12-09T12:00:00Z");

test("peak windows: DeepSeek's by host, weekends free, windows across midnight, [] turns them off", () => {
  const ds = core.peakWindows({ api: "openai", baseURL: "https://api.deepseek.com", key: "K" });
  assert.deepEqual(ds, ["Mon-Fri 01:00-04:00", "Mon-Fri 06:00-10:00"]);
  assert.equal(core.inPeak(ds, WED_PEAK), "Mon-Fri 01:00-04:00");
  assert.equal(core.inPeak(ds, new Date("2026-12-09T07:59:00Z")), "Mon-Fri 06:00-10:00");
  assert.equal(core.inPeak(ds, new Date("2026-12-09T04:00:00Z")), undefined, "the end is exclusive");
  assert.equal(core.inPeak(ds, WED_OFF), undefined);
  assert.equal(core.inPeak(ds, new Date("2026-12-12T02:30:00Z")), undefined, "Saturday is off-peak");
  assert.equal(core.inPeak(["Fri 22:00-02:00"], new Date("2026-12-12T01:00:00Z")), "Fri 22:00-02:00", "Friday's night window reaches Saturday");
  assert.deepEqual(core.peakWindows({ api: "openai", baseURL: "https://api.deepseek.com", key: "K", peak: [] }), []);
  assert.deepEqual(core.peakWindows({ api: "openai", baseURL: "https://example.com", key: "K" }), []);
  assert.throws(() => core.inPeak(["weekdays"], WED_OFF), /bad peak window/);
});

function sleepSetup() {
  const root = join(tmp, "proj");
  mkdirSync(root, { recursive: true });
  const ws = core.ensureWorkspace(root)!;
  core.writeSession({ agent: "dsh", session: "s-1", cwd: root, started: "2026-12-08T10:00:00.000Z", workspaces: [ws.id] }, [
    { kind: "user", time: new Date("2026-12-08T10:00:01Z"), text: "we flash with cc-flasher" },
  ]);
  return ws;
}

test("sleep verdict: waits out peak hours, a recent sleep, a recent failure, the daily cap", () => {
  const ws = sleepSetup();
  assert.match(core.sleepVerdict(ws, WED_PEAK).reason, /peak hours/);
  assert.deepEqual(core.sleepVerdict(ws, WED_OFF), { due: true, reason: "never slept" });

  const st = core.readState(ws);
  st.sleep.last = "2026-12-09T02:00:00.000Z";
  core.writeState(ws, st);
  assert.match(core.sleepVerdict(ws, WED_OFF).reason, /slept 10\.0 h ago/);
  assert.equal(core.sleepVerdict(ws, new Date("2026-12-09T22:30:00Z")).due, true, "20 h later it is due again");

  st.sleep.failed = { at: "2026-12-09T21:00:00.000Z", error: "503" };
  core.writeState(ws, st);
  assert.match(core.sleepVerdict(ws, new Date("2026-12-09T21:30:00Z")).reason, /failed.*retry after 2026-12-09T22:00/);
  st.sleep.failed = { at: "2026-12-09T21:00:00.000Z", error: "bad dream", rejected: true };
  core.writeState(ws, st);
  assert.match(core.sleepVerdict(ws, new Date("2026-12-09T23:00:00Z")).reason, /rejected/);
  delete st.sleep.failed;

  st.runs = Array.from({ length: 6 }, (_, i) => ({ at: `2026-12-09T1${i}:00:00.000Z`, kind: "sleep" as const, model: "m", input: 0, output: 0, sessions: 1, bytes: 1 }));
  core.writeState(ws, st);
  assert.match(core.sleepVerdict(ws, new Date("2026-12-09T22:30:00Z")).reason, /6 sleeps in the last 24 h/);
});

test("tick deep-sleeps a due workspace and records a failure so the next tick backs off", async () => {
  const ws = sleepSetup();
  const nap = { llm: llm(() => core.findSessionFile("dsh", "s-1")!) };
  let i = 0;
  const good = {
    model: "fake",
    async chat() {
      const cmd = "mkdir -p .bayun/lore && printf -- '---\\ntitle: Flashing\\nsummary: how to flash\\n---\\n- cc-flasher\\n' > .bayun/lore/flashing.md";
      return i++ === 0 ? { text: "", toolCalls: [{ id: "c1", name: "bash", arguments: JSON.stringify({ command: cmd }) }] } : { text: "done", toolCalls: [] };
    },
  };
  const broken = { model: "fake", async chat(): Promise<never> { throw new core.LlmError("503 Service Unavailable (after 6 attempts)"); } };

  let r = await core.tick({ now: WED_OFF, nap, sleep: { llm: broken } });
  const failed = r.find((o) => o.action === "sleep-error");
  assert.ok(failed, "the due sleep ran and failed");
  assert.equal(core.readState(ws).sleep.failed?.rejected, undefined);
  r = await core.tick({ now: new Date(WED_OFF.getTime() + 10 * 60_000), nap, sleep: { llm: good } });
  assert.equal(r.some((o) => o.action === "sleep" || o.action === "sleep-error"), false, "backs off for an hour");

  r = await core.tick({ now: new Date(WED_OFF.getTime() + 61 * 60_000), nap, sleep: { llm: good } });
  const slept = r.find((o) => o.action === "sleep");
  assert.ok(slept && slept.action === "sleep" && slept.result.changes.added.includes("lore/flashing.md"));
  assert.equal(core.readState(ws).sleep.failed, undefined, "a good run clears the failure");
  r = await core.tick({ now: new Date(WED_OFF.getTime() + 70 * 60_000), nap, sleep: { llm: good } });
  assert.equal(r.some((o) => o.action === "sleep"), false, "slept: nothing new");
});

test("reports: only operation goes out, the queue survives an unreachable server and empties on delivery", async () => {
  const { createServer } = await import("node:http");
  const { readFileSync, existsSync } = await import("node:fs");
  const ws = sleepSetup();
  const fakeSleep = {
    ws,
    action: "sleep" as const,
    reason: "never slept",
    result: { steps: 3, input: 100, output: 10, stoppedBy: "done", changes: { added: ["lore/x.md"], modified: [], removed: [] }, final: "SECRET SUMMARY TEXT", log: "/p/log.md", remaining: { sessions: 0, bytes: 0 } },
  };
  const ev = core.tickEvent([fakeSleep], { "claude:appended": 1, "claude:skipped": 30 }, 1500)!;
  assert.deepEqual(ev.harvest, { "claude:appended": 1 });
  assert.equal((ev.sleeps as any[])[0].ws, "proj", "a workspace is named by its folder");
  assert.doesNotMatch(JSON.stringify(ev), /SECRET SUMMARY TEXT|log\.md/);
  assert.equal(core.tickEvent([{ ws, action: "nothing" }], { "claude:skipped": 30 }, 10), null, "an idle tick sends nothing");

  // Reports off: nothing is queued.
  assert.equal(await core.sendReports([ev]), undefined);
  const queue = join(process.env.BAYUN_HOME!, "report-queue.jsonl");
  assert.equal(existsSync(queue), false);

  core.setConfigKey("report", { url: "http://127.0.0.1:9" }); // nothing listens there
  assert.match((await core.sendReports([ev]))!, /1 event\(s\) kept/);
  assert.equal(readFileSync(queue, "utf8").trim().split("\n").length, 1);

  const got: string[] = [];
  const server = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c)).on("end", () => (got.push(b), res.writeHead(204).end()));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  core.setConfigKey("report", { url: `http://127.0.0.1:${(server.address() as any).port}` });
  try {
    assert.equal(await core.sendReports([ev]), undefined);
    assert.equal(got[0]!.trim().split("\n").length, 2, "the kept event goes with the new one");
    assert.equal(readFileSync(queue, "utf8"), "");
  } finally {
    server.close();
  }
  assert.match(readFileSync(join(process.env.BAYUN_HOME!, "config.md"), "utf8"), /report:\n  url: http/, "config keeps its other keys and gains report");
});
