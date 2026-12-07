import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, test } from "node:test";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "bayun-opencode-import-"));
  process.env.BAYUN_HOME = join(tmp, ".bayun");
});

const core = await import("@bayun/core");
const { importOpencodeDb } = await import("../src/import.ts");

const T = Date.parse("2026-12-06T12:00:00Z");

/** The slice of opencode's schema the harvester reads. */
function fixture(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec(`
    create table if not exists session_v2 (id text primary key, directory text not null, parent_id text, title text,
      time_created integer not null, time_updated integer not null);
    create table if not exists session_message (id text primary key, session_id text not null, type text not null,
      seq integer not null, time_created integer not null, data text not null);
    create table if not exists session_part (message_id text not null, session_id text not null, ordinal integer not null,
      type text not null, call_id text, time_created integer not null, time_updated integer not null,
      data text not null, primary key (message_id, ordinal));
  `);
  return db;
}

function session(db: DatabaseSync, id: string, directory: string, opts: { parent?: string; at?: number } = {}): void {
  db.prepare("insert into session_v2 (id, directory, parent_id, time_created, time_updated) values (?, ?, ?, ?, ?)").run(
    id,
    directory,
    opts.parent ?? null,
    opts.at ?? T,
    opts.at ?? T,
  );
}

function message(db: DatabaseSync, sessionID: string, id: string, type: string, seq: number, data: unknown): void {
  db.prepare("insert into session_message (id, session_id, type, seq, time_created, data) values (?, ?, ?, ?, ?, ?)").run(
    id,
    sessionID,
    type,
    seq,
    T + seq * 1000,
    JSON.stringify(data),
  );
}

function part(db: DatabaseSync, sessionID: string, messageID: string, ordinal: number, type: string, data: unknown): void {
  db.prepare("insert into session_part (message_id, session_id, ordinal, type, time_created, time_updated, data) values (?, ?, ?, ?, ?, ?, ?)").run(
    messageID,
    sessionID,
    ordinal,
    type,
    T + ordinal * 100,
    T + ordinal * 100,
    JSON.stringify(data),
  );
}

/** A conversation with a human message, a reasoning block, a tool call and a reply. */
function conversation(db: DatabaseSync, id: string, directory: string, text = "flash the board"): void {
  session(db, id, directory);
  message(db, id, `${id}-u1`, "user", 1, { time: { created: T + 1000 }, text, files: [], agents: [] });
  message(db, id, `${id}-a1`, "assistant", 2, { time: { created: T + 2000 }, agent: "build", content: [] });
  part(db, id, `${id}-a1`, 1, "reasoning", { type: "reasoning", text: "the human wants the cc flasher" });
  part(db, id, `${id}-a1`, 2, "text", { type: "text", text: "Starting." });
  part(db, id, `${id}-a1`, 3, "tool", {
    type: "tool",
    id: "c1",
    name: "shell",
    executed: true,
    state: { status: "completed", input: { command: "echo hi" }, content: [{ type: "text", text: "hi" }], metadata: { exit: 0 } },
    time: { created: T + 2100, ran: T + 2200, completed: T + 2300 },
  });
  message(db, id, `${id}-a2`, "assistant", 3, { time: { created: T + 3000 }, agent: "build", content: [] });
  part(db, id, `${id}-a2`, 1, "text", { type: "text", text: "Flashed." });
  message(db, id, `${id}-i1`, "idle", 4, { time: { created: T + 4000 }, outcome: "succeeded" });
}

function memoryOf(directory: string): string {
  const ws = core.findWorkspace(directory)!;
  const row = core.scanMemory().find((r) => r.workspaces?.includes(ws.id))!;
  return readFileSync(join(core.memoryDir(), row.file), "utf8");
}

function proj(name = "proj"): string {
  const dir = join(tmp, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

test("a session becomes memory: human and agent text, tool status; reasoning is dropped", () => {
  const dir = proj();
  const dbPath = join(tmp, "opencode.db");
  const db = fixture(dbPath);
  conversation(db, "ses_one", dir);
  db.close();

  const summary = importOpencodeDb(dbPath);
  assert.equal(summary.sessions, 1);
  assert.equal(summary.outcomes.created, 1);

  const text = memoryOf(dir);
  assert.match(text, /agent: opencode/);
  assert.match(text, /^## t001 · .* · user$/m);
  assert.match(text, /flash the board/);
  assert.match(text, /Starting\./);
  assert.match(text, /· tool_call · shell/);
  assert.match(text, /ok · [\d.]+ KB · seq 2/);
  assert.match(text, /Flashed\./);
  assert.doesNotMatch(text, /cc flasher/, "reasoning parts are not the human's view");
});

test("importing again changes nothing, and a new message is appended", () => {
  const dir = proj();
  const dbPath = join(tmp, "opencode.db");
  const db = fixture(dbPath);
  conversation(db, "ses_one", dir);
  db.close();
  importOpencodeDb(dbPath);

  const again = fixture(dbPath);
  const added = "ses_one-a3";
  message(again, "ses_one", added, "assistant", 5, { time: { created: T + 5000 }, agent: "build", content: [] });
  part(again, "ses_one", added, 1, "text", { type: "text", text: "And verified." });
  again.close();

  const summary = importOpencodeDb(dbPath);
  assert.equal(summary.outcomes.appended, 1);
  assert.match(memoryOf(dir), /And verified\./);
});

test("a session whose folder is gone is skipped and the folder is not recreated", () => {
  const gone = join(tmp, "deleted-project");
  const dbPath = join(tmp, "opencode.db");
  const db = fixture(dbPath);
  conversation(db, "ses_gone", gone);
  db.close();

  const summary = importOpencodeDb(dbPath);
  assert.equal(summary.outcomes["no-directory"], 1);
  assert.equal(existsSync(gone), false);
  assert.equal(core.scanMemory().length, 0);
});

test("a subagent session is marked, and its human message is the task from the parent", () => {
  const dir = proj();
  const dbPath = join(tmp, "opencode.db");
  const db = fixture(dbPath);
  conversation(db, "ses_parent", dir);
  session(db, "ses_child", dir, { parent: "ses_parent" });
  message(db, "ses_child", "ses_child-u1", "user", 1, { time: { created: T + 6000 }, text: "check the docs" });
  db.close();

  importOpencodeDb(dbPath);
  const ws = core.findWorkspace(dir)!;
  const row = core.scanMemory().find((r) => r.session === "ses_child")!;
  const text = readFileSync(join(core.memoryDir(), row.file), "utf8");
  assert.match(text, /subagent: true/);
  assert.match(text, /parent: ses_parent/);
  assert.match(text, /task from the parent agent:\n\ncheck the docs/);
  assert.match(text, new RegExp(ws.id));
});

test("an edited history resets the cursors of the owning workspace", () => {
  const dir = proj();
  const dbPath = join(tmp, "opencode.db");
  const db = fixture(dbPath);
  conversation(db, "ses_rewind", dir);
  db.close();
  importOpencodeDb(dbPath);

  const ws = core.findWorkspace(dir)!;
  const chunk = core.pendingChunks(ws)[0]!;
  const st = core.readState(ws);
  st.nap.cursors[chunk.file] = chunk.to;
  core.writeState(ws, st);

  // The human rewound the session: the first message is edited, no longer a prefix of what is stored.
  const edited = fixture(dbPath);
  edited.prepare("update session_message set data = ? where id = ?").run(JSON.stringify({ time: { created: T + 1000 }, text: "flash the board twice" }), "ses_rewind-u1");
  edited.close();

  const summary = importOpencodeDb(dbPath);
  assert.equal(summary.outcomes.rewritten, 1);
  assert.equal(core.readState(ws).nap.cursors[chunk.file], undefined);
  assert.match(core.pendingChunks(ws)[0]!.text, /flash the board twice/);
});
