import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test, beforeEach } from "node:test";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "bayun-test-"));
  process.env.BAYUN_HOME = join(tmp, "home", ".bayun");
});

const core = await import("../src/index.ts");

test("ensureWorkspace creates .bayun at git root and reuses it from subdirs", () => {
  const repo = join(tmp, "repo");
  mkdirSync(join(repo, ".git", "refs", "heads"), { recursive: true });
  writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(repo, ".git", "refs", "heads", "main"), "abc123\n");
  writeFileSync(join(repo, ".git", "config"), '[remote "origin"]\n\turl = git@example.com:x/y.git\n');
  mkdirSync(join(repo, "src", "deep"), { recursive: true });

  const ws = core.ensureWorkspace(join(repo, "src", "deep"))!;
  assert.equal(ws.root, repo);
  assert.equal(ws.remote, "git@example.com:x/y.git");
  assert.equal(readFileSync(join(repo, ".bayun", ".gitignore"), "utf8"), "*\n");
  assert.equal(core.ensureWorkspace(join(repo, "src"))!.id, ws.id);
  assert.equal(core.headCommit(repo), "abc123");
  assert.match(readFileSync(core.registryFile(), "utf8"), new RegExp(ws.id));
});

test("ensureWorkspace refuses the bayun store itself", () => {
  mkdirSync(process.env.BAYUN_HOME!, { recursive: true });
  assert.equal(core.ensureWorkspace(process.env.BAYUN_HOME!), null);
});

test("memory session appends anchored entries and survives reopen", () => {
  const meta = { agent: "dsh", session: "session-1234abcd-ffff", cwd: "/w", started: "2026-12-06T15:57:00.000Z", workspaces: ["ws-a"] };
  const s = core.MemorySession.open(meta);
  assert.equal(s.append({ kind: "user", time: new Date("2026-12-06T15:57:01Z"), text: "hello" }), "t001");
  s.append({ kind: "tool_call", time: new Date("2026-12-06T15:57:02Z"), tool: "bash", callId: "c1", input: { cmd: "echo ```" } });
  s.append({ kind: "tool_result", time: new Date("2026-12-06T15:57:02Z"), tool: "bash", callId: "c0", inline: true, text: "ok" });
  s.append({ kind: "tool_result", time: new Date("2026-12-06T15:57:03Z"), tool: "bash", callId: "c1", output: "```\nhi\n```" });

  const again = core.MemorySession.open({ ...meta, workspaces: ["ws-b"] });
  assert.equal(again.path, s.path);
  assert.equal(again.append({ kind: "assistant", time: new Date("2026-12-06T15:57:04Z"), text: "done" }), "t004");
  assert.deepEqual(again.workspaces, ["ws-a", "ws-b"]);

  const text = readFileSync(s.path, "utf8");
  assert.match(text, /^## t002 · 2026-12-06T15:57:02.000Z · tool_call · bash$/m);
  assert.match(text, /^````\n```\nhi\n```\n````$/m, "output fenced with a longer fence");
  const { data } = core.parseMd<{ workspaces: string[] }>(text);
  assert.deepEqual(data.workspaces, ["ws-a", "ws-b"]);

  const idx = readFileSync(core.writeMemoryIndex(), "utf8");
  assert.match(idx, /\| dsh \| 4 \|/);
});

test("memory files are private", () => {
  const s = core.MemorySession.open({ agent: "dsh", session: "s2", cwd: "/w", started: "2026-12-06T10:00:00.000Z", workspaces: [] });
  assert.equal(statSync(s.path).mode & 0o777, 0o600);
  assert.equal(statSync(process.env.BAYUN_HOME!).mode & 0o777, 0o700);
});

test("config defaults and secret lookup (env first, then secrets.md)", () => {
  const cfg = core.loadConfig();
  assert.equal(cfg.nap.model, "deepseek-flash");
  assert.match(readFileSync(join(process.env.BAYUN_HOME!, "config.md"), "utf8"), /^nap:/m);
  core.setSecret("X_KEY", "from-file");
  assert.equal(statSync(join(process.env.BAYUN_HOME!, "secrets.md")).mode & 0o777, 0o600);
  assert.equal(readFileSync(join(process.env.BAYUN_HOME!, ".gitignore"), "utf8"), "secrets.md\n");
  assert.equal(core.getSecret("X_KEY"), "from-file");
  process.env.X_KEY = "from-env";
  assert.equal(core.getSecret("X_KEY"), "from-env");
  delete process.env.X_KEY;
});

test("appending to a session keeps cursors; rewriting it forgets them", () => {
  const root = join(tmp, "proj");
  mkdirSync(root, { recursive: true });
  const ws = core.ensureWorkspace(root)!;
  const meta = { agent: "claude-code", session: "s-rewrite", cwd: root, started: "2026-10-01T10:00:00.000Z", workspaces: [ws.id] };
  const at = (s: number) => new Date(`2026-10-01T10:00:0${s}Z`);
  const e = (s: number, text: string) => ({ kind: "user" as const, time: at(s), text });
  core.writeSession(meta, [e(1, "first message"), e(2, "second message")]);

  // What a nap and a sleep have already digested.
  const chunk = core.pendingChunks(ws)[0]!;
  const st = core.readState(ws);
  st.nap.cursors[chunk.file] = chunk.to;
  st.sleep.cursors[chunk.file] = chunk.to;
  core.writeState(ws, st);

  // The session grew: byte offsets still mean what they meant.
  const grown = core.writeSession(meta, [e(1, "first message"), e(2, "second message"), e(3, "third message")]);
  assert.equal(grown.outcome, "appended");
  assert.equal(grown.bodyReplaced, false);
  assert.equal(core.readState(ws).nap.cursors[chunk.file], chunk.to);
  assert.deepEqual(core.pendingChunks(ws).map((c) => c.text.trim()), ["## t003 · 2026-10-01T10:00:03.000Z · user\n\nthird message"]);

  // The history was edited from its first entry: nothing digested still holds, so the offsets go away.
  const edited = core.writeSession(meta, [e(2, "second message, edited")]);
  assert.equal(edited.outcome, "rewritten");
  assert.equal(edited.bodyReplaced, true);
  const after = core.readState(ws);
  assert.equal(after.nap.cursors[chunk.file], undefined);
  assert.equal(after.sleep.cursors[chunk.file], undefined);

  // The whole file is pending again, from its first entry.
  const [whole] = core.pendingChunks(ws);
  assert.match(whole!.text.trimStart(), /^## t001 · /);
  assert.match(whole!.text, /second message, edited/);
});

test("a rewind keeps what was digested before the first changed entry", () => {
  const root = join(tmp, "proj-rewind");
  mkdirSync(root, { recursive: true });
  const ws = core.ensureWorkspace(root)!;
  const meta = { agent: "opencode", session: "s-rewind", cwd: root, started: "2026-10-01T10:00:00.000Z", workspaces: [ws.id] };
  const e = (s: number, text: string) => ({ kind: "user" as const, time: new Date(`2026-10-01T10:00:0${s}Z`), text });
  core.writeSession(meta, [e(1, "first message"), e(2, "second message"), e(3, "third message")]);
  const chunk = core.pendingChunks(ws)[0]!;
  const st = core.readState(ws);
  st.nap.cursors[chunk.file] = chunk.to; // nap has read everything
  core.writeState(ws, st);

  // The last two messages are rewound and a different one follows: t001 stays byte-identical.
  const r = core.writeSession(meta, [e(1, "first message"), e(4, "another way")]);
  assert.equal(r.outcome, "rewritten");
  const [pending] = core.pendingChunks(ws);
  assert.match(pending!.text.trimStart(), /^## t002 · /, "digesting resumes at the first changed entry");
  assert.doesNotMatch(pending!.text, /first message/);
  assert.match(pending!.text, /another way/);

  // A cursor already before the change stays where it was.
  const st2 = core.readState(ws);
  const t002 = st2.nap.cursors[chunk.file]!;
  st2.sleep.cursors[chunk.file] = t002 - 5;
  core.writeState(ws, st2);
  core.writeSession(meta, [e(1, "first message"), e(5, "yet another way")]);
  assert.equal(core.readState(ws).sleep.cursors[chunk.file], t002 - 5);
  assert.equal(core.readState(ws).nap.cursors[chunk.file], t002);
});

test("sessions whose short ids collide get their own files", () => {
  // opencode ids start with a timestamp: two sessions in one minute share the first characters.
  const meta = (session: string) => ({ agent: "opencode", session, cwd: "/w", started: "2026-10-02T10:18:51.000Z", workspaces: ["ws-a"] });
  const e = (text: string) => [{ kind: "user" as const, time: new Date("2026-10-02T10:18:52Z"), text }];
  const a = core.writeSession(meta("ses_daffcc672ffeSSNUK6ABNuqEl7"), e("first session"));
  const b = core.writeSession(meta("ses_daffc942dffeYxvPjHbOCWDrz6"), e("second session"));
  assert.equal(b.outcome, "created");
  assert.notEqual(a.path, b.path);
  assert.match(b.path, /_opencode_sesdaffc_2\.md$/);
  assert.match(readFileSync(a.path, "utf8"), /first session/, "the first session is not overwritten");
  assert.equal(core.findSessionFile("opencode", "ses_daffc942dffeYxvPjHbOCWDrz6"), b.path);
  assert.equal(core.writeSession(meta("ses_daffc942dffeYxvPjHbOCWDrz6"), e("second session")).outcome, "unchanged");
  assert.equal(core.writeSession(meta("ses_daffcc672ffeSSNUK6ABNuqEl7"), e("first session")).outcome, "unchanged");
});

test("an unchanged session reports no replacement, and a new one has nothing to invalidate", () => {
  const meta = { agent: "claude-code", session: "s-same", cwd: "/w", started: "2026-10-01T10:00:00.000Z", workspaces: ["ws-a"] };
  const e = [{ kind: "user" as const, time: new Date("2026-10-01T10:00:01Z"), text: "hello" }];
  assert.equal(core.writeSession(meta, e).outcome, "created");
  assert.equal(core.writeSession(meta, e).outcome, "unchanged");
  assert.equal(core.writeSession(meta, e).bodyReplaced, false);
});

test("harvest cache remembers size and mtime, and deleting it is safe", () => {
  const log = join(tmp, "session.jsonl");
  writeFileSync(log, "line one\n");
  const first = statSync(log);

  assert.equal(core.HarvestCache.load().unchanged(log, first), false, "nothing remembered yet");
  const cache = core.HarvestCache.load();
  cache.remember(log, first);
  cache.save();
  assert.equal(statSync(core.harvestCacheFile()).mode & 0o777, 0o600);
  assert.equal(core.HarvestCache.load().unchanged(log, statSync(log)), true);

  writeFileSync(log, "line one\nline two\n"); // the log grew
  assert.equal(core.HarvestCache.load().unchanged(log, statSync(log)), false);

  const again = core.HarvestCache.load();
  again.remember(log, statSync(log));
  again.save();
  assert.equal(core.HarvestCache.load().unchanged(log, statSync(log)), true);

  rmSync(core.harvestCacheFile()); // a deleted cache only costs a re-read
  assert.equal(core.HarvestCache.load().unchanged(log, statSync(log)), false);
});

test("harvest cache is keyed by the harvesters' code and forgets deleted logs", () => {
  const log = join(tmp, "keyed.jsonl");
  const gone = join(tmp, "gone.jsonl");
  writeFileSync(log, "x\n");
  writeFileSync(gone, "y\n");
  const v1 = core.HarvestCache.load("code-1");
  v1.remember(log, statSync(log));
  v1.remember(gone, statSync(gone));
  v1.save();
  assert.equal(core.HarvestCache.load("code-1").unchanged(log, statSync(log)), true);
  assert.equal(core.HarvestCache.load("code-2").unchanged(log, statSync(log)), false, "new harvester code reads everything again");

  rmSync(gone);
  core.HarvestCache.load("code-1").save();
  assert.doesNotMatch(readFileSync(core.harvestCacheFile(), "utf8"), /gone\.jsonl/);
  assert.match(readFileSync(core.harvestCacheFile(), "utf8"), /keyed\.jsonl/);

  // The fingerprint follows the code of the modules' folders.
  const dir = join(tmp, "mod");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.js"), "export const a = 1;\n");
  const url = pathToFileURL(join(dir, "index.js")).href;
  const before = core.codeFingerprint([url]);
  assert.equal(core.codeFingerprint([url, url]), before);
  writeFileSync(join(dir, "render.js"), "export const b = 2;\n");
  assert.notEqual(core.codeFingerprint([url]), before);
});

test("a secret name must be a name, and a key typed as the name is called out", () => {
  core.checkSecretName("DEEPSEEK_API_KEY");
  assert.throws(() => core.checkSecretName("sk-0123456789abcdef0123456789"), /looks like the key itself.*revoke/);
  assert.throws(() => core.checkSecretName("deepseek"), /not a secret name/);
  assert.throws(() => core.setSecret("sk-0123456789abcdef0123456789", "x"), core.SecretNameError);
});

test("model requests are retried on 503 and 429, not on 400", async () => {
  const { createServer } = await import("node:http");
  const answers = [503, 429, 200, 400];
  let hits = 0;
  const server = createServer((req, res) => {
    req.resume();
    const status = answers[hits++]!;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(status === 200 ? JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }) : `{"error":"${status}"}`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const saved = core.RETRY_DELAYS_MS.splice(0, Infinity, 1, 1, 1);
  const stderr = process.stderr.write;
  process.stderr.write = (() => true) as any;
  try {
    const port = (server.address() as any).port;
    const llm = core.createLlm({ api: "openai", baseURL: `http://127.0.0.1:${port}`, key: "K" }, { provider: "p", model: "m" }, "k");
    assert.equal((await llm.chat({ messages: [{ role: "user", content: "hi" }] })).text, "ok");
    assert.equal(hits, 3, "two transient refusals, then the answer");
    await assert.rejects(llm.chat({ messages: [{ role: "user", content: "hi" }] }), (e: Error) => e instanceof core.LlmError && /^400 /.test(e.message));
    assert.equal(hits, 4, "a client error is not retried");
  } finally {
    process.stderr.write = stderr;
    core.RETRY_DELAYS_MS.splice(0, Infinity, ...saved);
    server.close();
  }
});

test("prune archives workspaces that own no session and hold no knowledge", () => {
  const mk = (name: string) => { const root = join(tmp, name); mkdirSync(root, { recursive: true }); return core.ensureWorkspace(root)!; };
  const owner = mk("owner");
  const passed = mk("passed");
  const learned = mk("learned");
  const bare = mk("bare");
  mkdirSync(join(learned.root, ".bayun", "lore"), { recursive: true });
  writeFileSync(join(learned.root, ".bayun", "lore", "build.md"), "---\ntitle: Build\n---\nmake\n");
  const e = { kind: "user" as const, time: new Date("2026-10-01T10:00:01Z"), text: "hi" };
  core.writeSession({ agent: "claude-code", session: "s-own", cwd: owner.root, started: "2026-10-01T10:00:00.000Z", workspaces: [owner.id], touched: [passed.id] }, [e]);

  const empty = core.emptyWorkspaces();
  assert.deepEqual(empty.map((w) => w.path).sort(), [bare.root, passed.root].sort());
  assert.equal(empty.find((w) => w.id === passed.id)!.touched, 1);

  const archive = core.pruneWorkspaces(empty, new Date("2026-12-07T12:00:00Z"));
  assert.match(archive, /archive\/2026-12-07-pruned$/);
  assert.equal(statSync(join(archive, `passed-${passed.id.slice(0, 8)}`, "WORKSPACE.md")).isFile(), true);
  assert.throws(() => statSync(join(passed.root, ".bayun")));
  assert.deepEqual(core.registryEntries().map((w) => w.id).sort(), [owner.id, learned.id].sort());
  assert.ok(statSync(join(learned.root, ".bayun")).isDirectory());
});
