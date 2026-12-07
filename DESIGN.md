# bayun — design

> Kot Bayun (Кот Баюн) is the cat from Slavic folklore who lulls people to
> sleep and tells tales. The system falls asleep over the day it lived
> through and tells lore and dreams from it.

Status: draft, 2026-12-06.

## 1. Problem

- Agents accumulate working context in private, vendor-bound memory
  (Claude Code's `~/.claude/projects/.../memory`, memsearch, etc.). Other agents
  and LLMs don't see that context and start from scratch every time.
- Knowledge gained during work never reaches permanent documentation:
  "we did OTA v4 and forgot to describe the stable layout separately";
  "we taught the agent to use the cc flasher, but no documentation was left".
- Existing memory systems (Hindsight, Mem0, mneme, memsearch) mostly turn a
  small black box into a big one: they run an LLM on every turn and store the
  interpretation instead of the source.

## 2. Scope

- **One person, several agents** (Claude Code, Codex, Cursor, …).
  Sharing between people is out of scope.
- **Useful with a single agent too.** Several agents are a bonus, not a
  requirement. With one agent bayun still gives:
  - preservation of raw material: sessions don't disappear when the agent
    cleans up its logs;
  - transparency: lore and recap can be read and corrected, unlike the
    agent's internal memory;
  - moving knowledge into the repository through dreams;
  - the ability to rebuild conclusions with a stronger model or new
    instructions (`resleep`);
  - switching agents in the future without losing what was accumulated.
- Everything is local, on the user's machine.
- Everything is plain Markdown: readable by any agent and any human without
  special tools.

## 3. Principles

0. **The destination is the source tree.** bayun is memory for coding agents,
   and its main function is to move knowledge out of sessions into the
   repository (docs, `AGENTS.md`, skills, rules) through dreams. Shared memory
   across agents (recap, lore, search) is what holds the knowledge until then.
1. **Memory is the sources, and only the sources.** Raw sessions are stored
   losslessly. Everything else is derived.
2. **Interpretation is derived and rebuildable.** Every conclusion links to
   memory, and it can be erased and produced again (by another model, with
   other instructions).
3. **Nothing is summarized per turn.** One turn is too small, and importance
   is only visible in hindsight. Analysis works on episodes and between
   sessions.
4. **The work is automatic.** It doesn't require the current agent's
   attention.
5. **No heuristics.** Decent LLMs cost pennies, so sleep reads everything.
6. **The cheap model notices, the strong one executes.** Sleep doesn't make
   serious changes to code and documentation; it formulates proposals
   (dreams).
7. **Everything is bound to a workspace,** so text can be linked to sources.

## 4. Terms

| Term | What it is | Who writes it | Nature |
|---|---|---|---|
| **memory** | raw sessions of all agents | capture | truth; append-only |
| **recap** | hot digest of recent work: what we worked on, where we stopped, what's open | light sleep (`nap`) | rolling, rewritten |
| **lore** | what sleep extracted from memory: facts, access, rules, techniques | deep sleep (`sleep`) | accumulates, links to memory |
| **dreams** | proposed actions ("it would be good to document working with the cc flasher") | deep sleep | has a lifecycle, reviewed interactively |
| **workspace** | working folder (usually a git repository root) | — | unit of binding |

Rule for agents: **lore for orientation, memory for verification.**

## 5. Architecture

Four parts:

### 5.1 Capture

- Agent hooks or adapters copy raw sessions into `~/.bayun/memory/`
  losslessly and without an LLM, converting them to a common format (§7.1).
- A separate adapter per agent (Claude Code jsonl, Codex sessions, …).
- Capture must happen before the agent deletes its own logs
  (Claude Code's `cleanupPeriodDays`).
- The workspace is determined by the nearest `.bayun/` up from cwd. If there
  is none, it is created with a new uuid (§6.3).
- A session belongs (`workspaces`) to the workspace where it started and to
  those where at least 20% of its entries happened; other touched ones go to
  `touched` (for reference, sleep doesn't run on them). Otherwise every `cd`
  into a subproject would drag the whole session into its recap.
- Only owners get a `.bayun/` created. A folder a session merely passed through
  (an SDK, `/tmp`, a neighbour repo) is listed in `touched` only if it already
  is a workspace (`locateWorkspace` finds without creating, `ensureWorkspace`
  creates). A session started in the home directory, which is never a
  workspace, owns a folder only by its ≥20% share. Earlier versions created a
  workspace on every `cd`, leaving dozens of empty ones: `bayun workspaces
  prune` lists workspaces that own no session and have no lore, dreams or
  recap, and `--yes` moves their `.bayun/` to `~/.bayun/archive/<date>-pruned/`
  and drops them from the registry.
- Agents that are not captured live are collected from disk (`bayun harvest`,
  and at the start of every `tick`): Claude Code — `~/.claude/projects/**.jsonl`
  (including subagents), dsh — `~/.dsh/sessions/**/session.v4.jsonl.zstd`
  (a fallback for sessions the plugin did not see), opencode —
  `~/.local/share/opencode/opencode.db` (sessions, messages and parts), pi —
  `~/.pi/agent/sessions/--<cwd>--/*.jsonl` (append-only; the session tree's
  branches stay in file order, and a jump back with `/tree` is marked).
  Capture is idempotent: the memory file is rebuilt from the log
  deterministically, and only the difference is appended (nap cursors stay
  valid). Logs that have not changed since the last harvest are skipped by
  size and mtime (§12.7).
- Mechanical fields of the memory index (agent, time, files, commits) are
  filled in here as well.

### 5.2 Live access

- The current agent reads recap, the lore index and dreams directly as files
  in `<workspace>/.bayun/`. Nothing beyond reading files is needed for that.
- Search over memory and lore is also available via CLI (and possibly MCP).
- At session start the agent is briefly told about recap and open dreams
  (via a hook or a reference from `AGENTS.md`/`CLAUDE.md`, depending on the
  agent).

**What the agent gets (push, at session start):** recap; the lore index (a
title and one line per topic, always); one line "open dreams: N" (the dreams
themselves aren't shown, so the working agent doesn't start executing them);
the rule "the retelling is for orientation, verify what matters against
memory".

**What the agent fetches itself (pull), the same in all integrations:**
`bayun_search <query>` (lore + workspace memory, links `file#tNNN`),
`bayun_read <file#tNNN>` (a memory entry with its neighbours), `bayun_dreams`
(list/show; accept/reject/done/reopen — only on the human's decision;
reject requires a reason, which sleep will take into account). Memory lives
outside the workspace, so it is accessed through tools rather than by reading
files.

| | push | pull |
|---|---|---|
| dsh | `system-prompt/assemble` | native plugin tools |
| Claude Code | `SessionStart` hook → `bayun context --hook` | `bayun` skill + CLI `bayun search/read/dreams` |
| opencode | instruction entry on the first prompt (`bayun context`) | `bayun` skill + CLI |
| pi | `<bayun>` system-prompt section (`bayun context`, once per session) | `bayun` skill + CLI |
| others | AGENTS.md | MCP / CLI |

### 5.3 Sleep (analysis)

| Kind | When | Input | Output |
|---|---|---|---|
| `nap` (light) | workspace idle for N minutes | previous recap + what's new in memory since the last nap | recap; one-line session meanings in `sessions.md`; "important" marks for sleep |
| `sleep` (deep) | first long idle after the day changes; catching up on missed ones | what's new in memory since the last sleep **plus** current lore, dreams, recap, workspace sources, old memory if needed | lore, dreams |
| `resleep` (full) | manually: the model or instructions changed, junk accumulated | all workspace memory | lore and dreams rebuilt |

- Sleep is cheap, deliberately: a low- or mid-tier model.
- `nap` doesn't touch lore and dreams.
- Processing cursors are offsets inside sessions, not "session processed"
  flags: a session can continue after sleep (`--resume`).
- Sleep sees existing dreams (including rejected ones), so it doesn't
  duplicate them.
- Sleep doesn't silently fix a contradiction with lore; it turns it into a
  question dream.

### 5.4 Actions

- Sleep writes lore itself: it's local, rebuildable, and a mistake is cheap.
- Everything that changes the repository or agent behaviour goes through
  dreams:
  - edits to `docs/`, `AGENTS.md`, new skills;
  - moving useful lore into project documentation;
  - working rules **inferred** by sleep ("looks like you always want to
    discuss first. Make it a rule?"). Rules the user stated explicitly are
    written into lore right away.
  - refinements of sleep instructions (`BAYUN.md`), inferred from rejected
    dreams.
- Dreams are reviewed interactively when there's time: the user chooses, a
  strong agent executes. The result reaches the repository the usual way.

## 6. Storage

### 6.1 Layout

Hybrid: raw material in the home directory, outputs next to the code.

```
~/.bayun/
├── BAYUN.md                  # general sleep instructions
├── config.md                 # providers and models for nap/sleep
├── secrets.md                # API keys (0600, not committed)
├── workspaces.md             # registry: uuid → path, git remote
├── lore/                     # global lore: working rules, preferences
│   ├── INDEX.md
│   └── rules.md
└── memory/
    ├── INDEX.md
    └── 2026-12/
        └── 2026-12-06T1557_claude_a1b2c3.md

<workspace>/.bayun/
├── .gitignore                # "*"
├── WORKSPACE.md              # uuid, path, git remote (hint)
├── BAYUN.md                  # sleep instructions for this workspace
├── STATE.md                  # nap/sleep cursors, run times
├── recap.md
├── sessions.md               # one meaning line per workspace session (written by nap)
├── lore/                     # flat, no subfolders
│   ├── INDEX.md
│   ├── environments.md
│   ├── access.md
│   └── cc-flasher.md
└── dreams/
    ├── INDEX.md
    └── D0007-cc-flasher-docs.md
```

### 6.2 Why this way

- **memory in `~`**: secrets from raw material don't end up in the project
  tree (Docker context, rsync, archives); memory survives deleting and
  re-cloning the project; no noise in code search; capture writes to one
  place.
- **outputs in the workspace**: any agent finds them from cwd with no
  configuration; they move together with the folder; if deleted, they are
  rebuilt from memory.
- **cursors next to outputs**: delete `.bayun/` and you get a clean resleep,
  and the state can't get out of sync with the outputs.

### 6.3 Workspace binding

- `<workspace>/.bayun/WORKSPACE.md` contains a uuid. Memory is tagged with it.
- Nested workspaces: the nearest `.bayun/` up the tree wins (like git).
- The path and git remote are stored as a hint, to recover the uuid if
  `.bayun/` was deleted.
- The commit at session start is recorded in memory together with the
  session, so sleep sees the code in the state that was discussed.

### 6.4 Git

- `<workspace>/.bayun/` ignores itself (`.gitignore` with `*`) and is not
  committed to the project repository. The path into the repository goes
  through dreams.
- `~/.bayun/` and `<workspace>/.bayun/` each have their own local git: every
  sleep makes a commit, a failed sleep is rolled back.

## 7. Formats

### 7.1 Memory session

~~~markdown
---
agent: claude-code
session: a1b2c3
workspaces: [7f3c…]
cwd: /home/sergey/work3/mneme
started: 2026-12-06T15:57:00+04:00
ended: 2026-12-06T17:40:00+04:00
commit: 7de50ff
files: [README.md, dsh-mneme/src/…]
---

## t001 · 15:57 · user
…

## t002 · 15:57 · assistant
…
```bash
git clone …
```
…
~~~

- **Memory is immutable.** Once capture has written it, nobody appends
  anything to it, sleep included. Everything interpreted (even one meaning
  line per session) lives on the output side, in
  `<workspace>/.bayun/sessions.md`.
- One file per session: parallel agents don't write to the same file.
- Entries have anchors; lore and dreams link to them.
- **Memory is the dialogue as the operator lived it**: what the human wrote
  and what they saw. Not a full dump of the agent's internals.

| What | In memory |
|---|---|
| human messages | in full |
| model replies | in full |
| tool calls | yes (they hold the "how we did it" knowledge); arguments as YAML; long strings (file contents, heredocs) — head and tail up to 2 KB |
| tool results | one status line: `→ bash ok · 2.1 KB · seq 30` |
| tool errors | status (`error · exit 1`) and the last ~300 characters of output |
| human answers through tools (`ask_user_question`) | in full: these are the human's words |
| model thoughts (reasoning) | no: the operator usually doesn't see them |
| agent's service insertions (runtime-context, skills catalogue, …) | no |
| service sessions (no `agentPreset`, e.g. memsearch summaries) | no |
| subagent sessions | yes, marked `subagent: true`; their "user" is the parent agent |

Trade-off: full tool output and full arguments remain only in the agent's
log (referenced by `seq`), and agents clean up their logs. Files the agent
read or wrote can be recovered from git by commit. On real dsh sessions:
model thoughts were 47% of the raw volume, tool results 39%, human messages
0.2%. After filtering, 10 sessions take ~1 MB.

### 7.2 Lore

- **Flat directory**, the file name is the topic in Latin letters, hyphenated.
  Subfolders, if the model creates them anyway, are flattened automatically
  on apply. Otherwise every sleep invents its own taxonomy: paths are
  unstable and the risk of duplicates grows. The index gives the overview. If
  structure is needed, it is set as a fixed list in the workspace `BAYUN.md`,
  not by the model.
- Sleep first looks for an existing file on the topic and extends it.
- Topic files. Every statement links to its source:
  `[↗](~/.bayun/memory/2026-12/2026-12-06T1557_claude_a1b2c3.md#t042)`.
- File frontmatter: topic, short summary, update date.
- We record how to get into an environment, but **never the secrets
  themselves**.

### 7.3 Dream

```markdown
---
id: D0007
title: Document working with the cc flasher
status: new          # new | accepted | rejected | done
created: 2026-12-06
updated: 2026-12-06
action: skill        # skill | docs | agents-md | lore-to-docs | rule | bayun-md | question
confidence: high
decisions:           # appended by `bayun dreams accept|reject|done|reopen`
  - { date: 2026-12-07, status: rejected, note: "already in docs/flashing.md" }
---

## Why
In two sessions the flashing procedure was explained to the agent by hand; it's not in docs or skills.

## Evidence
- [session, t042](~/.bayun/memory/…#t042)
- [session, t017](~/.bayun/memory/…#t017)

## Proposed action
Skill `cc-flasher`: connection, commands, typical errors.
```

Human decisions live in frontmatter (`decisions`), not in a body section, so
the structure does not depend on the language the dream is written in. Sleep
reads rejection reasons from there.

### 7.5 Language

The code, prompts and file structure are in English. What bayun writes for
people and agents (recap, lore, dreams, session lines) is in the language the
human writes in, or in `language` from `config.md` if set (e.g.
`language: Russian`). Section headings are given in English in the prompts
and translated by the model; nothing in bayun parses them. Frontmatter keys,
enum values and file names stay English.

### 7.4 Indexes

- `memory/INDEX.md`, `lore/INDEX.md`, `dreams/INDEX.md` are **generated by a
  script** from frontmatter, without an LLM. The model edits individual files
  and can't get the index out of sync.
- `~/.bayun/memory/INDEX.md` is purely mechanical (agent, time, workspace,
  files, commits). The meaning line per session is written by nap into
  `<workspace>/.bayun/sessions.md`.
- The same script checks formats after every sleep (§12.6).

## 8. Sleep instructions

Cascading, like `AGENTS.md`:

- `~/.bayun/BAYUN.md`, general: what counts as useful, formats, what to
  ignore, language, the rule about secrets.
- `<workspace>/.bayun/BAYUN.md`, per workspace: what to watch especially
  ("changes to OTA formats and layouts must always be documented"), where
  docs live, what to skip (vendored, generated).

A separate file rather than `AGENTS.md`: working agents don't need these
instructions in their context. Instructions are refined through dreams of
type `bayun-md`, inferred from rejection reasons.

## 9. CLI (sketch)

```
bayun context [--hook]           # push text for session start (SessionStart hook)
bayun search <words…>            # search lore and workspace memory
bayun read <file#tNNN>           # memory entry with neighbours
bayun dreams [list|show|accept|reject|done|reopen]
bayun nap   [dir] [--all]        # light sleep
bayun sleep [dir] [--apply run]  # deep sleep
bayun harvest | tick | status | index
bayun timer install|uninstall|status
bayun secret set <NAME> | secret missing   # API keys in ~/.bayun/secrets.md
bayun update                     # pull, rebuild, refresh agent plugins
```

The workspace is taken from the current folder or `--dir`.

## 10. Security

- Permissions on `~/.bayun/`: 700. No external sync.
- Sleep doesn't carry secrets from memory into lore, dreams, recap.
- Sleep runs in an OS sandbox, sees the workspace and memory read-only and
  can't change anything real (§12.5–12.6).
- It's worth taking care of `.dockerignore` for `.bayun/` separately (in case
  something leaks into the outputs after all).

## 11. Rejected options

- **LLM summary of every turn** (memsearch, mneme): the wrong unit of
  analysis, importance is only visible in hindsight, interpretation crowds
  out the source.
- **Selection heuristics before sleep**: pointless at current LLM prices.
- **Shared vector/graph memory as the source of truth**: opaque, not
  versioned, grows like a black box.
- **Everything in `~`** (with path mapping): agents don't find the outputs
  themselves, the binding is fragile.
- **Everything in the workspace**: raw material with secrets in the project
  tree, memory is lost together with the project.
- **Living inside the agent** (like mneme in dsh): tied to one agent and its
  model calls.
- **Own tool set for sleep** (`read_file`, `grep`, `git_log`, …): poorer than
  bash, where models are strongest; security through a tool set is fragile
  (`git -c core.pager=…`). Instead, bash in an OS sandbox.
- **A permanent daemon from the start**: not needed, a timer is enough, and
  all state lives in files.
- **Names**: `sleep` (clashes with coreutils), `rem` (probably taken),
  `drema` (noisy in search). As of 2026-12-06 `bayun` is free on npm, PyPI,
  crates.io.

## 12. Implementation

### 12.1 Independence from agents

bayun lives **separately** from agents: it doesn't run inside their process
and doesn't use their model-calling code (unlike mneme, which lives entirely
inside dsh). Agents are only sources of memory and consumers of outputs.
Integrations are thin and replaceable.

### 12.2 Run model: no daemon

- All state is in files, so any process can do any job.
- `bayun tick` on a timer (systemd user timer with `Persistent=true` or cron),
  every ~5 min: harvest agent logs → for each workspace decide
  `nap`/`sleep` → run.
- Idle: the last entry in not-yet-processed workspace memory is older than
  `tick.idleMinutes` (in `config.md`, default 10 min) → `nap`.
- Deep sleep is not tied to an hour of the night: a laptop that was off at
  night would just miss it. Every tick asks whether it is *due* (memory deep
  sleep has not read, and the last sleep is `tick.sleepEveryHours` old, default
  20, or the backlog is more than one run) and *allowed* (memory quiet for
  `tick.idleMinutes`; the sleep provider outside its peak hours; fewer than
  `tick.sleepRunsPerDay` runs in 24 h, default 6; no recent failure). So a
  missed night is caught up at the first allowed moment, and the timer runs at
  most one deep sleep per tick (a run takes minutes; `TimeoutStartSec=2h`).
- Peak hours: DeepSeek bills 01:00–04:00 and 06:00–10:00 UTC on weekdays at
  double the off-peak rate (api-docs.deepseek.com/quick_start/pricing,
  checked 2026-12-07; weekends and Chinese holidays are off-peak). These are
  built in for `api.deepseek.com` (`KNOWN_PEAK` in `schedule.ts`); a provider
  can set its own `peak: ["Mon-Fri 01:00-04:00"]` (UTC) or `peak: []`. Nap is
  not held back: it is small and its recap is wanted for the next session.
- A failed automatic sleep is written to STATE (`sleep.failed`): an error waits
  an hour, a rejected result waits `sleepEveryHours`, so a broken setup does
  not pay for the same failure every five minutes. `bayun status` shows why
  the next sleep waits. `tick.autoSleep: false` leaves deep sleep to
  `bayun sleep`.
- A per-workspace lock file (`.bayun/.lock` with a pid; a dead process's lock
  is taken over) rules out parallel sleeps.
- Installation: `bayun timer install` writes `~/.config/systemd/user/bayun-tick.{service,timer}`
  (`OnCalendar=*:0/5`, `Persistent=true`); log — `journalctl --user -u bayun-tick`.
- A daemon (`bayun daemon`: the same tick + inotify + HTTP/MCP + a panel) —
  later and only if needed, as a thin wrapper over the same core.

### 12.2a Operational reports (opt-in)

To see how bayun behaves on colleagues' machines, `bayun log-server` collects
reports in the office network and `bayun report enable <url>` opts a machine
in (`report.url` in `config.md`). Only operation leaves the machine: versions,
counts, sizes, tokens, timings, the scheduler's reason for waiting, and error
messages cut to 300 characters; a workspace is named by its folder name. Never
transcripts, lore, dreams, recaps or command output — the sleep logs with
commands and their output stay local. `bayun report` prints the heartbeat that
would be sent, so the owner can check before agreeing.

- A tick sends an event only when it did something (harvested, napped, slept or
  failed); a heartbeat goes once an hour (installation, `bwrap` starts or not,
  models, per workspace: backlog, last nap/sleep, why the next sleep waits,
  a recorded sleep failure), so a machine that stopped reporting is visible.
- Delivery never blocks a tick for long: events go to
  `~/.bayun/report-queue.jsonl` (capped at 1 MB, newest kept) and the queue is
  posted with a 3 s timeout; an unreachable server leaves it for the next tick.
- The server is part of the CLI, without a database: JSON lines per
  user@host in `~/.bayun-logs` (rotated at 20 MB), an overview page and a page
  per installation. `BAYUN_LOG_TOKEN` on the server makes sending and viewing
  require the token; the machines take it from the same-named secret.

### 12.3 Composition

- **TypeScript / Node.** The core can be imported straight into the dsh
  plugin, and for Claude Code the CLI is enough.
- `core`: formats, memory, indexes, cursors, sleep, LLM client.
- `cli` (`bayun`): a wrapper over the core for hooks, the timer and manual
  commands.
- Adapters (see 12.7).

### 12.4 Sleep as a small agent with its own LLM client

- Its own provider-independent model client: OpenAI-compatible API
  (DeepSeek, OpenRouter, local ollama/vLLM) plus native Anthropic.
  Provider and model are set separately for `nap` and `sleep`.
- Settings in `~/.bayun/config.md` (frontmatter): providers (`api`:
  `openai`|`anthropic`, `baseURL`, `key` — the secret's name) and models for
  `nap` and `sleep`. Default: DeepSeek, `deepseek-flash` (V4.1-Flash),
  OpenAI-compatible API.
- Secrets: first the environment variable named by `key`, then
  `~/.bayun/secrets.md` (0600, in the store's `.gitignore`, invisible to sleep
  in the sandbox).
- Sleep is a loop with tools, not a single request: it needs to read the
  workspace sources and git.
- **One tool: `bash` in an OS sandbox.** Models are strongest in a bare shell
  (`rg`, `git log -S`, `git show`, pipelines). Security is provided by the
  kernel, not by the tool set and not by the prompt.
- **The agent loop and LLM calls run outside the sandbox.** Only commands
  run inside; the API key never gets in.
- Memory contains untrusted content (web pages, command output), so sleep
  must stay safe under prompt injection. That is exactly the sandbox's job.

### 12.5 Sandbox

Built on **bubblewrap** (Linux) or via **Anthropic sandbox-runtime**
(`@anthropic-ai/sandbox-runtime`: TypeScript, bubblewrap on Linux, Seatbelt
on macOS; this is Claude Code's own sandbox).

| What | Access |
|---|---|
| root FS (`/usr`, `/bin`, …) | read-only |
| workspace | read-only (`git log/show/diff`, `rg`, `cat` work; `GIT_OPTIONAL_LOCKS=0`) |
| `~/.bayun/memory` | read-only |
| staging copy of outputs (tmpfs) | **the only writable place** |
| the real `<workspace>/.bayun/` and its `.git` | not visible |
| the rest of `~` (`~/.ssh`, `~/.aws`, tokens, configs) | not mounted |
| network | none (`--unshare-net`) |

Resource limits: a timeout per command and for the whole sleep, a tmpfs size
limit, process and memory limits.

**Self-check before every sleep; when in doubt, sleep doesn't run.** Inside
the sandbox we try to write to the workspace, to `~/.bayun/memory`, to `~`,
and to reach the network. If anything succeeds, sleep is cancelled. This
guards against the main real risk: a mounting bug in bayun itself. The same
is verified by tests.

### 12.6 Staging copy and validation

Sleep never edits the real outputs.

1. bayun copies the workspace outputs (without `.git`) into a temporary
   directory.
2. Sleep works in the sandbox, with only this copy open for writing.
3. After sleep, bayun (outside) validates the result:
   - frontmatter formats, required fields, links to memory;
   - sanity of changes: e.g. more than X% of lore deleted, a dream with
     status `accepted`/`done` disappeared, `BAYUN.md` rewritten (sleep must
     not touch instructions, only propose a `bayun-md` dream), strings that
     look like secrets appeared.
4. Validation passed → changes are applied and committed to the outputs'
   git. Failed → the result is discarded, outputs don't change, the reason is
   logged.

The worst case of any sleep is a wasted run.

### 12.7 Adapters at the start

| | Claude Code (plugin) | dsh (plugin) | opencode (plugin) |
|---|---|---|---|
| Capture | harvest jsonl in tick (no write hooks needed: the jsonl is already complete) | `session/event` → write to memory (itself, no LLM) | harvest sqlite in tick, read-only (whole-database pass: milliseconds, see below) |
| Recap at start | `SessionStart` hook → `bayun context --hook` | `systemPrompt.context` | `session.hook("prompt")` → instruction entry `bayun` from `bayun context` |
| Reading | `bayun` skill + CLI (`search`, `read`) | native tools `bayun_search`, `bayun_read` | `bayun` skill + CLI |
| Dreams | CLI `bayun dreams` at the human's request | `bayun_dreams` tool | CLI `bayun dreams` |
| Sleep | — (tick) | — (tick); the plugin doesn't run sleep and doesn't call models | — (tick) |

Why the CLI in Claude Code and opencode but native tools in dsh: a Claude Code
plugin can't register an in-process tool, which leaves MCP or the CLI, and the CLI
is simpler. In dsh the shell runs in a workspace sandbox where `~/.bayun` is
unavailable. OpenCode plugins are TypeScript run by its own runtime, but a plugin
there is loaded straight from a directory and resolves imports from that
directory, so `@bayun/core` would mean a copy of bayun inside
`~/.config/opencode`. The plugin therefore only calls `bayun context`, which is
the same contract the Claude Code hook uses. All wrappers are thin, over the same
core functions (`sessionContext`, `search`, `readEntry`, `listDreams`,
`decideDream`), so behaviour doesn't diverge; only the names in the push text
differ (`TOOL_NAMES` / `CLI_NAMES`).

The Claude Code plugin lives in `packages/claude-plugin`, the local
marketplace in `.claude-plugin/marketplace.json` at the repo root. The CLI
must be on `PATH` (`~/.local/bin/bayun` → `packages/cli/dist/cli.js`);
without it the hook stays silent.

The opencode plugin lives in `packages/opencode` and is deliberately not an
opencode package dependency: it exports a plain `{ id, setup }` object, which
is all `Plugin.define` is, and declares the two API shapes it touches in
`types.ts` (verified against opencode 2.4.1). The push uses the session's
instruction entry rather than a per-request system part: it renders as a
`<context key="bayun">` block for every later turn, so the recap is not
re-sent with each model call and does not end up in the transcript. The entry
is put once per session on its first prompt, when the CLI is found (`bayun` on
`PATH`, else `~/.local/bin/bayun`) and the folder has a `.bayun`; without them
the session simply starts without memory. A failed put is retried on the next
prompt.
The `bayun` skill is the Claude Code one, symlinked into
`~/.config/opencode/skills`, and opencode discovers both directories itself,
so the installer never edits `opencode.jsonc`.

The pi extension lives in `packages/pi` (verified against pi 1.8.0). pi finds
it as a folder in `~/.pi/agent/extensions` through `"pi": { "extensions" }` in
its `package.json`, loads the TypeScript itself and does not install a local
package's dependencies, so like opencode it only calls `bayun context`. On
`before_agent_start` it sets `systemPromptOptions.sections.bayun`: pi rebuilds
the options for every run and appends a system message only for sections that
changed, so the section is set on every run (as pi's built-in MCP extension
does) with the text read once per session, which keeps the provider's prompt
cache. The section is persisted inside pi's system messages, and the harvester
skips system and extension messages, so the recap is never collected back into
memory. The skill is the same one, linked into `~/.pi/agent/skills`.

**Harvest cost.** The tick harvest re-read every agent log every five
minutes, so its cost grew with the whole history: 85 MB of Claude Code jsonl
took ~0.8 s per tick, and it is linear (≈10 ms per MB — 1 GB of history would
be ~10 s every tick, on a laptop too). Agent logs are append-only, so a log
whose size and mtime are unchanged cannot hold anything new:
`~/.bayun/harvest.md` remembers both, and only logs that changed are parsed
(33 stats, ~1 ms). Measured on the same history: 0.78 s → 0.19 s per tick,
and what is left is process start plus Claude's memory notes, not history.
The cache is derived state: deleting the file only costs a full re-read, and
a stamp is taken *before* parsing, so a log written while being read looks
changed next round. An unchanged log is not the same as an unchanged result,
though: a new rendering or new ownership rules turn the same old log into a
different memory file. So the cache is keyed by a fingerprint of the
harvesters' built code (core plus every harvester package); after an update
that touches them, every log is read once more, and `writeSession` leaves the
sessions that come out the same untouched. Logs that no longer exist are
dropped from the cache.

opencode needs the same idea with a twist: it keeps everything in one sqlite
database, and its writes land in `opencode.db-wal` first. So the whole run is
skipped unless the combined size of the database and the log changed, or the
database or a non-empty log was touched. The log's mtime matters because after
a checkpoint sqlite starts the log over from its beginning without shrinking
the file, so new messages can arrive at an unchanged size. An empty log's mtime
is ignored: sqlite touches an empty log merely by opening the database, and
there is nothing in it to read. When the database did change, the harvester reads
every session — a pass over all of it is milliseconds (a handful of rows per
session, not megabytes of jsonl), and unlike a `time_updated` watermark a full
pass also notices an edited or shortened history, which is exactly what a
rewind produces.

### 12.7a Session scope and cursors

- **The folder a session starts in is its scope.** People open agents in a
  folder of related repos (e.g. `~/work2`) on purpose: it is easier for memory
  and for peeking into neighbouring code. Folders inside the starting
  workspace stay in it (`resolveWithin`): a nested git repo does not get its
  own workspace or take the session over. Only genuinely other projects a
  session went into become extra owners (≥20% of entries) or `touched`. Such
  a workspace is a local, ad hoc scope that is not a repo; dreams there name
  the repo they target, so knowledge still lands in the right repository.
- **Cursors count from the start of a memory file's body** on disk
  (`cursorBase: body` in STATE.md and RUN.md). The body is append-only, but
  the frontmatter changes when the owners of a session change, which used to
  move absolute offsets.
- **A rewritten body rewinds its cursors to the first changed entry.** An
  agent's history is normally append-only, but opencode can rewind a session,
  and a rendering change rewrites everything. `writeSession` compares the
  stored body with the new one: if the old body is a prefix, only the tail is
  appended and cursors stay valid; if not, the file is replaced and, for every
  workspace that owns it, nap/sleep cursors past the start of the first entry
  that differs are moved back to it (`firstChangedEntry`, `rewindCursors`).
  Entries before it are byte-identical, so what was digested there still
  holds; a rewind of the last few messages costs only those, and a change in
  the first entry means the whole file again. Without that, the old offset would point into
  the middle of a different text: nap would get a fragment cut inside an
  entry, or — if the file shrank below the offset — new content would never
  be read at all.
- **Backfilling old sessions is safe.** A session file is named by its own
  start time and lives in its own month folder, so an imported session from
  months ago touches no existing file: it has no cursor, thus is fully
  pending, and `pendingChunks`/`pendingForSleep` sort by the session's start,
  so it is read before newer material. `INDEX.md` is regenerated by scanning
  and sorted by start, and `sessions.md` likewise, so both place a backfilled
  session where it belongs. What does shift is the recap's voice: nap sees old
  chunks as "new", so a large backfill should go through deep sleep first
  (`bayun sleep --backlog`) and leave the recap to settle afterwards.

### 12.8 Agents' own memory

Agents keep private notes too (Claude Code: `~/.claude/projects/<slug>/memory/*.md`).
That is knowledge stuck in one agent, exactly the problem bayun exists for.
`harvest` collects these notes as one append-only memory session per project
(agent `claude-code-notes`): every new or changed note is an entry with its
content hash, a deleted note is an entry too, so the file only grows and
cursors stay valid. The project folder comes from the cwd in the project's
logs, or from the slug decoded against the disk. Sleep treats notes as leads:
verifies them, puts what holds into lore, and proposes moving it to its
destination. Explicit "remember this" requests get the highest priority.

### 12.9 Backlog

Deep sleep reads at most `sleep.maxBytes` of memory per run (default 300 KB),
oldest first, cutting a session at an entry boundary; cursors advance only
over what the run was given. Without this a long history would be marked as
slept on while the agent read only part of it within its step limit.
`bayun sleep --backlog` repeats runs until the backlog is read.

### 12.10 Web UI

`@bayun/ui` is a plain node request handler with a path prefix, server-rendered
HTML, no client build, so it can be mounted anywhere:

- `bayun ui` serves it on 127.0.0.1 behind a random token (first visit
  `?t=…` → HttpOnly SameSite=Strict cookie), checks Host against DNS
  rebinding and Origin on POST against CSRF.
- The dsh plugin registers it under `/bayun` on dsh's web server, behind dsh's
  own access check (`connection.requestRejection`). Its client half
  (`packages/dsh/client/client.js`, declared by `dsh.client` and
  `exports["./client"]`) registers a right-sidebar tab type `bayun` with a
  guide entry and a session header button; the tab body is an iframe on
  `/bayun/here?cwd=<session cwd>`, which redirects to that session's
  workspace, so the panel always shows the current workspace.
- Lesson from wiring it up: in dsh, optional services (`webServer` on the
  host, `sidebarRightTabs` in the client) may not exist yet when `apply`
  runs. Wait for them with `ctx.inject([...], sub => …)` instead of reading
  them once; that also keeps the headless profile working.

Pages: open dreams across workspaces; a workspace (dreams, lore, recap); a
lore file; a dream with accept / reject (reason required) / done / reopen,
which call the same `decideDream` as the CLI and the agent tools; a memory
entry with its neighbours, which every `[↗]` link opens. Markdown is rendered
with raw HTML escaped and only memory, lore, dream and http(s) links kept; a
strict CSP forbids scripts.

### 12.11 Installation

`install.sh` does everything and is safe to re-run (it is also the update
path, `bayun update`):

1. Checks Node 24+ and git; uses pnpm, corepack or `npx pnpm`.
2. Clones into `~/.local/share/bayun` (or uses the checkout it runs from),
   installs and builds.
3. Writes the `~/.local/bin/bayun` launcher, pinned to the Node it was installed with.
4. Asks for missing API keys (`bayun secret missing`) on the terminal.
5. Claude Code: adds the local marketplace and installs `bayun@bayun`.
6. dsh: adds `@bayun/dsh` to every profile (or `BAYUN_DSH_PROFILES`).
7. opencode: links `packages/opencode` into `~/.config/opencode/plugins` and
   the `bayun` skill into `~/.config/opencode/skills`; existing non-symlink
   entries are left alone.
8. pi: links `packages/pi` into `~/.pi/agent/extensions` and the skill into
   `~/.pi/agent/skills` (or under `$PI_CODING_AGENT_DIR`).
9. Installs the systemd user timer; warns if bwrap is missing.
10. Runs `harvest` at once and warns that Claude Code deletes logs after 30
   days unless `cleanupPeriodDays` is raised.

Since the git server supports `git archive --remote`, the one command is
`git archive --remote=<repo> HEAD install.sh | tar -xO | bash`.

Changing how memory is rendered (labels like `KB`, `human answer`) makes the
next harvest rewrite existing session files (the harvest cache is keyed by
the harvesters' code, so old logs are read again). A rewrite moves the cursors
back to the first changed entry, so the next nap/sleep digests it again
instead of reading a fragment of the new text: correct by construction, but a
rendering change usually differs from the first entry and then costs the
whole history in tokens. If re-digesting everything is too expensive, the alternative is still
a migration that maps cursors by entry anchor (`## tNNN`), as was done when
the code was translated to English.

MCP is the fallback general-purpose adapter for future agents without plugins.

## 13. Open questions

- Registry for the name (npm, if TypeScript).
- The `session/event` format in dsh: does it carry the full text of turns and
  tool calls? Does dsh keep its own session logs for harvest?
  (Reference: mneme code, `continuity.js`, `summarize.js`.)
- Sandbox: sandbox-runtime or bubblewrap directly; is macOS support needed.
- Post-sleep validation thresholds (how many changes count as suspicious).
- Models for `nap` and `sleep` and the budget per night.
- Memory retention: forever or with archiving.
- Pilot: on which workspace and with which sessions to check sleep quality.
