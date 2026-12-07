#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  findWorkspace,
  loadConfig,
  setSecret,
  missingSecrets,
  nap,
  NapError,
  applyKept,
  decideDream,
  formatDream,
  listDreams,
  readEntry,
  search,
  sessionContext,
  CLI_NAMES,
  type DreamDecision,
  pendingForSleep,
  sleep,
  SleepError,
  pendingChunks,
  checkSecretName,
  codeFingerprint,
  heartbeatDue,
  heartbeatEvent,
  REPORT_TOKEN,
  sendReports,
  setConfigKey,
  tickEvent,
  sleepVerdict,
  HarvestCache,
  readState,
  registeredWorkspaces,
  tick,
  withLock,
  emptyWorkspaces,
  pruneWorkspaces,
  registryEntries,
  scanMemory,
  writeMemoryIndex,
  type Workspace,
} from "@bayun/core";
import { harvestClaudeLog, harvestClaudeNotes, listClaudeLogs, listClaudeNotes } from "@bayun/claude";
import { importDshLog, listDshLogs } from "@bayun/dsh";
import { importOpencodeDb, opencodeHome } from "@bayun/opencode/import";
import { importPiLog, listPiLogs } from "@bayun/pi/import";
import { serveUi } from "@bayun/ui";
import { startLogServer } from "./log-server.ts";

const HELP = `bayun: memory for AI agents

Workspace memory (from the current folder or --dir):
  bayun context [--hook]    session-start text: recap, lore index, open dreams
  bayun search <words…> [--limit N]
                            search lore and past sessions; links <file>#tNNN
  bayun read <file#tNNN> [--around N]
                            a past-session entry (the source) with its neighbours
  bayun dreams [list [status|all] | show <id>]
  bayun dreams accept|done|reopen <id> [note]
  bayun dreams reject <id> <reason>
                            decisions on dreams: only on the human's word

  bayun ui [--port N] [--no-open]
                            web UI on 127.0.0.1: dreams with decision buttons, lore, recap,
                            and the memory entries their links point to

Sleep and upkeep:
  bayun nap [dir] [--all]   light sleep: refresh recap.md and sessions.md
  bayun sleep [dir] [--max-steps N] [--backlog]
                            deep sleep: lore and dreams (an agent in a sandbox);
                            reads up to sleep.maxBytes per run, --backlog repeats until done
  bayun sleep [dir] --apply <rejected-dir>
                            apply a kept rejected sleep result
  bayun status [--all]      what is waiting to be processed
  bayun workspaces [list]   registered workspaces and how many sessions each owns
  bayun workspaces prune [--yes]
                            workspaces with no session of their own and no lore, dreams or recap
                            (older versions made one for every folder a session passed through);
                            --yes moves their .bayun/ to ~/.bayun/archive/<date>-pruned/ and
                            drops them from the registry
  bayun index               regenerate ~/.bayun/memory/INDEX.md
  bayun harvest             collect sessions from agent logs (Claude Code, dsh, opencode, pi) and Claude Code's
                            own memory notes into memory; also runs on every tick
  bayun tick [--force]      one scheduler pass: nap where memory has gone quiet
  bayun report [show]       what would be sent to the office log server (operation only)
  bayun report enable <url> | disable
                            opt in or out of operational reports after ticks and hourly
  bayun log-server [--port 8787] [--host 0.0.0.0] [--dir ~/.bayun-logs]
                            collect reports from colleagues' bayun; a page per installation
                            (BAYUN_LOG_TOKEN set: sending and viewing need the token)
  bayun log-server install|uninstall|status [same flags]
                            the same as a systemd user service that survives reboots
  bayun timer install|uninstall|status
                            systemd user timer running tick every 5 minutes
  bayun secret set <NAME>   store a secret (e.g. DEEPSEEK_API_KEY) in ~/.bayun/secrets.md;
                            the key is asked at a hidden prompt (or read from stdin)
  bayun secret missing      list API keys the configured models need but lack
  bayun update              pull, rebuild, refresh the Claude Code and dsh plugins
`;

const UNIT_DIR = join(homedir(), ".config", "systemd", "user");
const UNIT = "bayun-tick";

function systemctl(...args: string[]): string {
  return execFileSync("systemctl", ["--user", ...args], { encoding: "utf8" });
}

/**
 * User services stop with the last login session unless the user lingers: a machine nobody is logged
 * into would neither tick nor serve logs. Said once, as advice, because enabling it needs root.
 */
function lingerWarning(): string {
  try {
    const user = process.env.USER ?? "";
    const out = execFileSync("loginctl", ["show-user", user, "-p", "Linger"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return out.trim() === "Linger=no" ? `\nnote: ${user} does not linger, so this stops when the last session ends; to keep it running: sudo loginctl enable-linger ${user}` : "";
  } catch {
    return "";
  }
}

const LOG_UNIT = "bayun-log-server";

/** `bayun log-server install|uninstall|status`: the collector as a systemd user service. */
function logServerService(sub: string, args: { port?: string; host?: string; dir?: string }): void {
  const service = join(UNIT_DIR, `${LOG_UNIT}.service`);
  if (sub === "install") {
    mkdirSync(UNIT_DIR, { recursive: true });
    const cli = fileURLToPath(import.meta.url);
    const flags = [`--port ${Number(args.port ?? 8787)}`, `--host ${args.host ?? "0.0.0.0"}`, `--dir ${args.dir ?? join(homedir(), ".bayun-logs")}`].join(" ");
    // A token given at install time goes into the unit's environment (the unit file is the user's own, 0600).
    const token = process.env[REPORT_TOKEN] ? `Environment=${REPORT_TOKEN}=${process.env[REPORT_TOKEN]}\n` : "";
    writeFileSync(
      service,
      `[Unit]\nDescription=bayun log server: operational reports from bayun installations\nAfter=network-online.target\n\n[Service]\nExecStart=${process.execPath} ${cli} log-server ${flags}\n${token}Restart=on-failure\nRestartSec=10\n\n[Install]\nWantedBy=default.target\n`,
      { mode: 0o600 },
    );
    systemctl("daemon-reload");
    systemctl("enable", `${LOG_UNIT}.service`);
    systemctl("restart", `${LOG_UNIT}.service`);
    console.log(`installed: ${service}\nlog: journalctl --user -u ${LOG_UNIT}${lingerWarning()}`);
  } else if (sub === "uninstall") {
    try {
      systemctl("disable", "--now", `${LOG_UNIT}.service`);
    } catch {}
    rmSync(service, { force: true });
    systemctl("daemon-reload");
    console.log("log server service removed");
  } else {
    try {
      console.log(systemctl("status", "--no-pager", `${LOG_UNIT}.service`).trim());
    } catch (e) {
      console.log((e as { stdout?: string }).stdout?.trim() || "log server service not installed");
    }
  }
}

function timer(sub?: string): void {
  const service = join(UNIT_DIR, `${UNIT}.service`);
  const timerFile = join(UNIT_DIR, `${UNIT}.timer`);
  if (sub === "install") {
    mkdirSync(UNIT_DIR, { recursive: true });
    const cli = fileURLToPath(import.meta.url);
    writeFileSync(
      service,
      `[Unit]\nDescription=bayun tick: harvest, nap quiet workspaces, deep-sleep when due\n\n[Service]\nType=oneshot\nExecStart=${process.execPath} ${cli} tick\nNice=10\nTimeoutStartSec=2h\n`,
    );
    writeFileSync(timerFile, `[Unit]\nDescription=Run bayun tick every 5 minutes\n\n[Timer]\nOnCalendar=*:0/5\nPersistent=true\n\n[Install]\nWantedBy=timers.target\n`);
    systemctl("daemon-reload");
    systemctl("enable", "--now", `${UNIT}.timer`);
    console.log(`installed: ${timerFile}\nnode: ${process.execPath}\ncli: ${cli}\nlog: journalctl --user -u ${UNIT}${lingerWarning()}`);
  } else if (sub === "uninstall") {
    try {
      systemctl("disable", "--now", `${UNIT}.timer`);
    } catch {}
    rmSync(service, { force: true });
    rmSync(timerFile, { force: true });
    systemctl("daemon-reload");
    console.log("timer removed");
  } else {
    try {
      console.log(systemctl("list-timers", "--no-pager", `${UNIT}.timer`).trim());
    } catch {
      console.log("timer not installed");
    }
  }
}

/**
 * Read agent logs into memory (idempotent). Returns counts per outcome.
 * Logs that have not changed since the last harvest are skipped by size and mtime: parsing the whole
 * history every tick is what makes the cost grow with it (see HarvestCache).
 */
function harvest(): Record<string, number> {
  const out: Record<string, number> = {};
  const add = (k: string, n = 1) => (out[k] = (out[k] ?? 0) + n);
  const cache = HarvestCache.load(harvesterCode());
  for (const log of listClaudeLogs()) {
    try {
      const before = statSync(log.path);
      if (cache.unchanged(log.path, before)) {
        add("claude:skipped");
        continue;
      }
      add(`claude:${harvestClaudeLog(log)}`);
      cache.remember(log.path, before);
    } catch (e) {
      add("claude:error");
      console.error(`harvest ${log.path}: ${(e as Error).message}`);
    }
  }
  for (const n of listClaudeNotes()) {
    try {
      add(`claude-notes:${harvestClaudeNotes(n)}`);
    } catch (e) {
      add("claude-notes:error");
      console.error(`harvest ${n.dir}: ${(e as Error).message}`);
    }
  }
  for (const p of listDshLogs()) {
    try {
      const before = statSync(p);
      if (cache.unchanged(p, before)) {
        add("dsh:skipped");
        continue;
      }
      add(`dsh:${importDshLog(p).outcome ?? "skipped"}`);
      cache.remember(p, before);
    } catch (e) {
      add("dsh:error");
      console.error(`harvest ${p}: ${(e as Error).message}`);
    }
  }
  for (const p of listPiLogs()) {
    try {
      const before = statSync(p);
      if (cache.unchanged(p, before)) {
        add("pi:skipped");
        continue;
      }
      add(`pi:${importPiLog(p)}`);
      cache.remember(p, before);
    } catch (e) {
      add("pi:error");
      console.error(`harvest ${p}: ${(e as Error).message}`);
    }
  }
  const { db } = opencodeHome();
  if (existsSync(db)) {
    try {
      const before = opencodeStamp();
      if (cache.unchanged(db, before)) add("opencode:skipped");
      else {
        for (const [outcome, n] of Object.entries(importOpencodeDb(db).outcomes)) if (n) add(`opencode:${outcome}`, n);
        cache.remember(db, before);
      }
    } catch (e) {
      add("opencode:error");
      console.error(`harvest ${db}: ${(e as Error).message}`);
    }
  }
  cache.save();
  return out;
}

/** Fingerprint of the code that turns agent logs into memory: core and every harvester. */
function harvesterCode(): string {
  return codeFingerprint(["@bayun/core", "@bayun/claude", "@bayun/dsh", "@bayun/opencode/import", "@bayun/pi/import"].map((m) => import.meta.resolve(m)));
}

/**
 * opencode writes into the write-ahead log first, so both files decide whether anything happened:
 * stamping only the database would miss every message of a running opencode. After a checkpoint sqlite
 * starts the log over from its beginning without shrinking the file, so a log can take new messages at
 * an unchanged size: its mtime has to count too. It counts only while the log holds something, because
 * sqlite touches an empty log merely by opening the database; an empty log adds nothing to read.
 */
function opencodeStamp(): { size: number; mtimeMs: number } {
  const { db, wal } = opencodeHome();
  const main = existsSync(db) ? statSync(db) : undefined;
  const log = existsSync(wal) ? statSync(wal) : undefined;
  const logTime = log && log.size > 0 ? log.mtimeMs : 0;
  return { size: (main?.size ?? 0) + (log?.size ?? 0), mtimeMs: Math.max(main?.mtimeMs ?? 0, logTime) };
}

function targets(all: boolean, dir?: string): Workspace[] {
  if (all) return registeredWorkspaces();
  const ws = findWorkspace(dir ?? process.cwd());
  if (!ws) throw new Error(`no bayun workspace for ${dir ?? process.cwd()} (looked for .bayun/ up the tree)`);
  return [ws];
}

/**
 * One line from the terminal without echo, like `read -s`. Reading stdin to EOF looked like a hang to
 * people (nothing tells you to press Ctrl-D), and a hang invites typing the key somewhere else.
 */
function readHidden(prompt: string): Promise<string> {
  return new Promise((res, rej) => {
    const stdin = process.stdin;
    process.stderr.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let line = "";
    const done = (err?: Error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      process.stderr.write("\n");
      if (err) rej(err);
      else res(line);
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return done();
        if (ch === "\u0003") return done(new Error("cancelled"));
        if (ch === "\u0004") return done();
        if (ch === "\u007f" || ch === "\b") line = line.slice(0, -1);
        else if (ch >= " ") line += ch;
      }
    };
    stdin.on("data", onData);
  });
}

function readStdin(): Promise<string> {
  return new Promise((res) => {
    let d = "";
    process.stdin.on("data", (c) => (d += c)).on("end", () => res(d));
  });
}

const kb = (n: number) => `${(n / 1024).toFixed(0)} KB`;

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
      all: { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      "max-steps": { type: "string" },
      apply: { type: "string" },
      dir: { type: "string" },
      limit: { type: "string" },
      around: { type: "string" },
      hook: { type: "boolean", default: false },
      backlog: { type: "boolean", default: false },
      yes: { type: "boolean", default: false },
      port: { type: "string" },
      host: { type: "string" },
      "no-open": { type: "boolean", default: false },
      help: { type: "boolean", short: "h" },
    },
  });
  const [cmd] = positionals;
  const dir = values.dir ?? positionals[1];
  if (!cmd || values.help) return void process.stdout.write(HELP);

  switch (cmd) {
    case "context": {
      // As a Claude Code SessionStart hook the cwd comes as JSON on stdin; print nothing if no workspace.
      let cwd = values.dir ?? process.cwd();
      if (values.hook && !process.stdin.isTTY) {
        try {
          const input = JSON.parse(await readStdin());
          if (typeof input.cwd === "string") cwd = input.cwd;
        } catch {}
      }
      const ws = findWorkspace(cwd);
      const text = ws ? sessionContext(ws, CLI_NAMES) : "";
      if (text) process.stdout.write(text + "\n");
      return;
    }
    case "search": {
      const [ws] = targets(false, values.dir);
      const q = positionals.slice(1).join(" ");
      if (!q) throw new Error("bayun search <words…>");
      const hits = search(ws!, q, values.limit ? Number(values.limit) : 12);
      if (!hits.length) console.log(`nothing found for "${q}"`);
      for (const h of hits) console.log(`[${h.source}] ${h.ref}${h.time ? ` · ${h.time.slice(0, 16)}` : ""} · ${h.title}\n  ${h.snippet}\n`);
      return;
    }
    case "read": {
      const ref = positionals[1];
      if (!ref) throw new Error("bayun read <file#tNNN>");
      console.log(readEntry(ref, values.around ? Number(values.around) : 2));
      return;
    }
    case "dreams": {
      const [ws] = targets(false, values.dir);
      const sub = positionals[1] ?? "list";
      if (sub === "list") {
        const st = positionals[2] === "all" ? undefined : (positionals[2] ?? "new");
        const ds = listDreams(ws!, st);
        if (!ds.length) console.log(`no dreams with status ${st ?? "any"}`);
        for (const d of ds) console.log(`${d.id} · ${d.status} · ${d.action} · ${d.title}${d.confidence ? ` (${d.confidence})` : ""}`);
        return;
      }
      const id = positionals[2];
      if (!id) throw new Error(`bayun dreams ${sub} <id>`);
      if (sub === "show") {
        const d = listDreams(ws!).find((x) => x.id === id);
        if (!d) throw new Error(`no dream ${id}`);
        console.log(formatDream(d));
        return;
      }
      if (!["accept", "reject", "done", "reopen"].includes(sub)) throw new Error(`unknown action: ${sub}`);
      const d = decideDream(ws!, id, sub as DreamDecision, positionals.slice(3).join(" "));
      console.log(`${d.id}: status ${d.status}`);
      return;
    }
    case "index":
      console.log(writeMemoryIndex());
      return;
    case "status":
      for (const ws of targets(values.all, dir)) {
        const pending = pendingChunks(ws);
        const st = readState(ws);
        const bytes = pending.reduce((s, c) => s + (c.to - c.from), 0);
        const ps = pendingForSleep(ws);
        console.log(
          `${ws.root}\n  waiting for nap: ${pending.length} session(s), ${kb(bytes)} · last nap: ${st.nap.last ?? "never"}\n  waiting for sleep: ${ps.length} session(s), ${kb(ps.reduce((s, p) => s + p.bytes, 0))} · last sleep: ${st.sleep.last ?? "never"}`,
        );
        if (ps.length) {
          const v = sleepVerdict(ws);
          console.log(`  next sleep: ${v.due ? `due now (${v.reason})` : v.reason}`);
        }
      }
      return;
    case "nap": {
      let failed = false;
      for (const ws of targets(values.all, dir)) {
        try {
          const r = await nap(ws, { log: (m) => console.log(`  ${m}`) });
          console.log(r.skipped ? `${ws.root}: ${r.skipped}` : `${ws.root}: ${r.sessions} session(s), ${kb(r.bytes)}, ${r.calls} call(s), tokens ${r.input}→${r.output}`);
        } catch (err) {
          failed = true;
          console.error(`${ws.root}: ${err instanceof NapError ? "rejected: " : "error: "}${(err as Error).message}`);
        }
      }
      process.exitCode = failed ? 1 : 0;
      return;
    }
    case "sleep": {
      if (values.apply) {
        const [ws] = targets(false, dir);
        const d = applyKept(ws!, values.apply);
        console.log(`applied: +${d.added.length} ~${d.modified.length} -${d.removed.length}\n  ${[...d.added, ...d.modified].join("\n  ")}`);
        return;
      }
      let failed = false;
      for (const ws of targets(values.all, dir)) {
        // --backlog: keep sleeping until the backlog is read (each run takes sleep.maxBytes).
        for (let run = 1; run <= 50; run++) {
        console.log(`== ${ws.root}${values.backlog ? ` · run ${run}` : ""}`);
        try {
          const r = await withLock(ws, () => sleep(ws, {
            maxSteps: values["max-steps"] ? Number(values["max-steps"]) : undefined,
            onStep: (st) => {
              if (st.tool) console.log(`  [${st.step}] $ ${String((st.args as any)?.command ?? "").split("\n")[0]!.slice(0, 140)}`);
              else if (st.text) console.log(`  [${st.step}] model: ${st.text.split("\n")[0]!.slice(0, 140)}`);
            },
          }));
          if (!r) console.log("  busy with another process (nap or sleep), try later");
          else if (r.skipped) console.log(`  ${r.skipped}`);
          else {
            const c = r.changes;
            console.log(`  ${r.steps} steps (${r.stoppedBy}), tokens ${r.input}→${r.output}`);
            console.log(`  added: ${c.added.join(", ") || "-"}\n  modified: ${c.modified.join(", ") || "-"}\n  removed: ${c.removed.join(", ") || "-"}`);
            console.log(`  log: ${r.log}\n\n${r.final}`);
            if (r.remaining?.bytes) console.log(`\n  backlog: ${r.remaining.sessions} session(s), ${kb(r.remaining.bytes)} left${values.backlog ? "" : " (bayun sleep --backlog reads it all)"}`);
          }
          if (!values.backlog || !r || r.skipped || !r.remaining?.bytes) break;
        } catch (err) {
          failed = true;
          console.error(`  ${err instanceof SleepError ? "rejected: " : "error: "}${(err as Error).message}`);
          break;
        }
        }
      }
      process.exitCode = failed ? 1 : 0;
      return;
    }
    case "harvest": {
      console.log(harvest());
      writeMemoryIndex();
      return;
    }
    case "tick": {
      const started = Date.now();
      const h = harvest();
      const changed = Object.entries(h).filter(([k]) => /created|appended|rewritten|error/.test(k));
      if (changed.length) {
        writeMemoryIndex();
        console.log(`harvest: ${changed.map(([k, v]) => `${k}=${v}`).join(", ")}`);
      }
      const results = await tick({ force: values.force });
      let failed = false;
      for (const r of results) {
        if (r.action === "nap") {
          const n = r.result;
          console.log(`${r.ws.root}: nap · ${n.sessions} session(s), ${kb(n.bytes)}, tokens ${n.input}→${n.output}`);
        } else if (r.action === "sleep") {
          const c = r.result.changes;
          console.log(`${r.ws.root}: sleep (${r.reason}) · ${r.result.steps} steps, tokens ${r.result.input}→${r.result.output}, +${c.added.length} ~${c.modified.length} -${c.removed.length} · log: ${r.result.log}`);
        } else if (r.action === "sleep-error") {
          failed = true;
          console.error(`${r.ws.root}: sleep (${r.reason}) failed: ${r.error.message}`);
        } else if (r.action === "error") {
          failed = true;
          console.error(`${r.ws.root}: error: ${r.error.message}`);
        } else if (r.action === "idle-wait") {
          console.log(`${r.ws.root}: waiting for quiet (${r.quietMinutes} of ${loadConfig().tick.idleMinutes} min)`);
        } else if (r.action === "locked") {
          console.log(`${r.ws.root}: busy with another process`);
        }
      }
      if (loadConfig().report?.url) {
        const events = [tickEvent(results, h, Date.now() - started), heartbeatDue() ? heartbeatEvent() : null].filter((e) => e !== null);
        const note = await sendReports(events);
        if (note) console.log(note);
      }
      process.exitCode = failed ? 1 : 0;
      return;
    }
    case "workspaces": {
      const sub = positionals[1] ?? "list";
      if (sub === "list") {
        const rows = scanMemory();
        const owned = new Map<string, number>();
        for (const r of rows) for (const id of r.workspaces ?? []) owned.set(id, (owned.get(id) ?? 0) + 1);
        const empty = new Set(emptyWorkspaces().map((w) => w.id));
        for (const w of registryEntries()) console.log(`${String(owned.get(w.id) ?? 0).padStart(5)}  ${w.path}${empty.has(w.id) ? "  (empty)" : ""}`);
        return;
      }
      if (sub !== "prune") throw new Error("bayun workspaces [list] | prune [--yes]");
      const empty = emptyWorkspaces();
      if (!empty.length) return void console.log("no empty workspaces");
      for (const w of empty) console.log(`  ${w.path}${existsSync(join(w.path, ".bayun")) ? "" : "  (.bayun/ already gone: registry only)"}${w.touched ? `  (passed through by ${w.touched} session${w.touched > 1 ? "s" : ""})` : ""}`);
      if (!values.yes) return void console.log(`${empty.length} empty workspace(s). To archive them: bayun workspaces prune --yes`);
      const archive = pruneWorkspaces(empty);
      console.log(`${empty.length} workspace(s) archived to ${archive} and dropped from the registry`);
      return;
    }
    case "report": {
      const sub = positionals[1];
      if (sub === "enable") {
        const url = positionals[2];
        if (!url || !/^https?:\/\//.test(url)) throw new Error("bayun report enable <http://log-server:port>");
        setConfigKey("report", { url });
        console.log(`reports go to ${url} after each tick that did something, and once an hour.\nWhat is sent: bayun report    Stop: bayun report disable`);
        return;
      }
      if (sub === "disable") {
        setConfigKey("report", undefined);
        console.log("reports are off");
        return;
      }
      if (sub && sub !== "show") throw new Error("bayun report [show] | enable <url> | disable");
      const url = loadConfig().report?.url;
      console.log(`${url ? `Reports go to ${url}.` : "Reports are off (bayun report enable <url>)."}
Only operation is sent: versions, counts, sizes, tokens, timings, why a sleep waits, and error
messages cut to 300 characters. Never sessions, lore, dreams, recaps or command output. A tick
that did something sends an event like this (with the numbers of that tick):
  {"kind":"tick","naps":[{"ws":"<folder name>","sessions":1,"bytes":4096,...}],"sleeps":[...],"errors":[...]}
Once an hour a heartbeat; this is the one for now:
${JSON.stringify(heartbeatEvent(), null, 2)}`);
      return;
    }
    case "log-server": {
      if (positionals[1]) {
        logServerService(positionals[1], { port: values.port, host: values.host, dir: values.dir });
        return;
      }
      const token = process.env[REPORT_TOKEN];
      const { url } = await startLogServer({
        dir: values.dir ?? join(homedir(), ".bayun-logs"),
        port: values.port ? Number(values.port) : 8787,
        host: values.host ?? "0.0.0.0",
        token,
      });
      console.log(`bayun log-server: ${url}${token ? " (token required)" : ""}\non a machine: bayun report enable ${url}`);
      await new Promise(() => {});
      return;
    }
    case "timer":
      timer(dir);
      return;
    case "ui": {
      const { url } = await serveUi(values.port ? Number(values.port) : 0);
      console.log(`bayun ui: ${url}\n(Ctrl+C to stop)`);
      if (!values["no-open"]) {
        try {
          execFileSync(process.platform === "darwin" ? "open" : "xdg-open", [url], { stdio: "ignore", timeout: 5000 });
        } catch {}
      }
      await new Promise(() => {});
      return;
    }
    case "update": {
      // dist/cli.js → repo root; install.sh pulls, rebuilds and refreshes the agent plugins.
      const root = fileURLToPath(new URL("../../../", import.meta.url));
      execFileSync("bash", [join(root, "install.sh")], { stdio: "inherit", env: { ...process.env, BAYUN_SRC: root, BAYUN_PULL: "1" } });
      return;
    }
    case "secret": {
      const name = positionals[2];
      if (positionals[1] === "missing") {
        const m = missingSecrets();
        if (m.length) console.log(m.join("\n"));
        process.exitCode = m.length ? 1 : 0;
        return;
      }
      if (positionals[1] !== "set" || !name) throw new Error("bayun secret set <NAME>  (the key at a hidden prompt, or from stdin) | bayun secret missing");
      checkSecretName(name); // before reading anything: a key typed as the name must not wait for input
      const value = (process.stdin.isTTY ? await readHidden(`${name} (input hidden, Enter to save): `) : await readStdin()).trim();
      if (!value) throw new Error("empty value");
      setSecret(name, value);
      console.log(`${name} saved to ~/.bayun/secrets.md`);
      return;
    }
    default:
      process.stderr.write(`unknown command: ${cmd}\n\n${HELP}`);
      process.exitCode = 2;
  }
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exitCode = 1;
});
