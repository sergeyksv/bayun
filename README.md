# bayun

**Shared memory for your coding agents, and a sleep that finds what you didn't think
to write down.**

> Kot Bayun is the cat from Slavic folklore who lulls people to sleep with his tales.

You work on code with AI agents, and a lot of what matters happens in sessions: the
agent is taught how to flash the board, a design decision is argued out in chat, a
workaround turns out to be permanent. Your attention is on the task at hand, so most of
this is never treated as something worth keeping. It just goes by, and ends up in your
head and in one agent's private memory, where other agents, the next model and your
colleagues never see it.

bayun does two things about it:

1. **One memory for all your agents.** It collects the transcript of every session,
   whatever the agent, and keeps where you are and what is known about each project.
   Claude Code today, opencode or a cheaper model next month: they all start from the
   same memory.
2. **Dreams: what went unnoticed, brought back for you to decide.** While you are away,
   bayun "sleeps" on the sessions, the way a brain consolidates the day at night, and
   writes proposals about what deserves attention.

People usually come for the first and find the second just as useful. Search helps you
find what you already know to ask about. Dreams bring up what you didn't think to ask.

## Dreams

A dream is a proposal with its reasons and links to the exact messages it came from.
Some real ones:

- "You explained the flashing procedure to the agent in two sessions, but it is not in
  the docs. Write a skill?"
- "OTA v4 changed the stable layout, but nothing describes the layout on its own.
  Add a section to docs/ota.md?"
- "You always ask to discuss a plan before coding. Make it a rule?"
- "About a fifth of sleep's steps re-read output that was cut off. The model found an
  `awk` trick to read only the human's messages; put it in the sleep prompt?"
- "Search missed an answer because it was filed under `rewind`, not 'revert'. Keep
  search lexical and say so, add stemming, or go semantic? Decide and record it."
- "Lore says builds use toolchain 12, but last week's sessions use 13. Which is right?"

So a dream is not always "write a doc". It may point at missing documentation, a
decision nobody wrote down, a habit worth making a rule, a personal preference that
belongs in your agent settings rather than in the repo, a code improvement, an open
engineering question, or a contradiction between what is known and what is done.
bayun does not prescribe the outcome: a dream can lead to a doc, a skill, a code change,
a discussion, or a deliberate decision to leave things as they are.

**Sleep notices; you decide; a working agent does it.** Sleep only proposes: it runs on
a cheap model in a read-only sandbox and does not have to be capable of carrying out
its own suggestions, only of seeing them and showing the evidence. You judge whether a
dream is worth it. When it is, the agent you work with looks at the current state of
the repository and chooses how to do it, with a stronger model if needed.

**Dreams have a lifecycle.** They are files with a status (new, accepted, rejected,
done) and a history of your decisions. Rejecting takes a reason, and the reason is
feedback, not a verdict on sleep: "not now", "this is a temporary hack", "belongs to
another project", "I prefer it this way", "already in the README". Sleep reads these
reasons next time, so over time it learns what you find useful. Accepting does not
commit you to doing it right away.

**No new ritual.** There is a web UI, but you don't have to tend a queue. Ask the agent
you are working with: "let's go through the dreams". It reads them, opens the sources,
checks the repository (some were done along the way, some are no longer relevant) and
discusses with you what to do. It changes a dream's status only when you say so.

It is close to a continuous retrospective: the preparation, recalling what happened and
picking out what matters, is done for you from the actual history, and you don't have
to realise first that something deserved one.

## Shared memory

- **recap**: where you are in each project, rewritten after every pause. Come back after
  a weekend and the agent (and you) pick up where you left off.
- **lore**: what is known about the project, distilled from sessions, every fact linked
  to the message it came from.
- **search** over past sessions, and the original messages when something needs checking.

Memory does not depend on the working agent's discipline. Having memory tools does not
make an agent use them, judge what matters, or save it in time; bayun does not ask it
to. Transcripts are collected from the agents' own logs whatever the model does, and
knowledge is extracted by a separate process. A failed session, an abandoned
experiment, a forgetful agent or a switch to another model does not lose what was
learned. Working agents read memory; they don't have to maintain it.

| Without bayun | With bayun |
|---|---|
| Re-explain the project at the start of every session | The agent starts with the recap and the lore index |
| Each agent and each LLM knows something different | One memory, shared by every agent you use |
| "Why did we decide this?" scattered across chats | The decision is in lore, with a link to the exact message |
| Things taught to the agent stay in chat history | A dream proposes where they should go |
| Remember to write things down after a session | Sleep notices and asks; you say yes or no |

## Knowledge should outlive the tools that found it

Memory keeps its value: history, current context, the reasons behind decisions. What
bayun tries to shrink is how much of your project is known *only* through its memory.
Once something is in docs, code, tests, `AGENTS.md`, rules or skills, it is reviewed,
versioned and visible to everyone, and it no longer depends on bayun, on a particular
agent or on a particular model. Many dreams aim exactly there, so bayun becomes a little
less necessary over time.

A side effect for teams: one developer's private experience can become shared
engineering knowledge through the usual git workflow, without a central store of
everyone's conversations. Memory itself stays on each person's machine.

## Design choices

None of the mechanisms below is unique on its own; other projects also collect
transcripts from several agents, consolidate memory in the background, keep it in
markdown, or extract skills and rules with human approval. What defines bayun is how
they are combined and where the knowledge is meant to end up.

- **Independent of the agent.** bayun reads the logs of every agent and calls its own
  model; agents only read its output.
- **The transcript is the source of truth.** Sessions are stored as they are, with no
  per-turn summarizing. recap and lore are a retelling with links back to them; they
  can be checked, or rebuilt from scratch with another model or other instructions.
- **Plain markdown.** You can open lore and read what the agent "knows", fix it, review it.
- **Proposals, not actions.** Nothing that changes the repository or agent behaviour
  happens without your decision; sleep writes only lore and dreams.
- **Cheap and offline.** Sleep runs on a cheap model in a sandbox while you are away and
  never takes the working agent's attention.
- **Simple.** Files and a timer; no database, no service to run.

## How it works

```
 sessions of Claude Code, dsh, …
            │  collected as they are, no LLM
            ▼
 memory   ~/.bayun/memory/          raw transcripts: what you wrote and saw. The source of truth.
            │
            ├── nap (light sleep, after ~10 min of quiet)
            │     └─► recap.md       rolling "where are we" per workspace
            │
            └── sleep (deep sleep, a sandboxed agent)
                  ├─► lore/*.md      durable knowledge, each fact linked to memory
                  └─► dreams/*.md    proposed actions, waiting for your decision
```

- A workspace is the folder you open the agent in. If you work on related repos from
  one parent folder, that folder is the workspace (local, not a repo), and dreams name
  the repo each proposal is for.
- Everything is plain markdown. Outputs live in `<project>/.bayun/`, which ignores
  itself in git; memory stays private in `~/.bayun` (mode 700).
- At the start of every session the agent gets the recap, the lore index and the number
  of open dreams. It can search past sessions and open the original messages.
- recap and lore are a retelling by a cheap model, so the agent is told to check
  anything important against memory. Memory itself is never rewritten by a model.
- Sleep runs in a bubblewrap sandbox: read-only project, no network, no access to your
  secrets. Its result is validated before it touches `.bayun/`.
- Dreams are never executed automatically. You decide; a working agent or you carry them out.

## Install

One command (Linux, Node 24+, git):

```sh
curl -fsSL https://raw.githubusercontent.com/sergeyksv/bayun/main/install.sh | bash
```

It clones bayun into `~/.local/share/bayun`, builds it, puts a `bayun` launcher into
`~/.local/bin` (pinned to the Node it was installed with, so a shell still on an older
nvm default keeps working), asks for the model API key (DeepSeek by default), installs the Claude
Code, dsh, opencode and pi plugins if those agents are present, and starts a systemd timer.
The opencode one is a symlink into `~/.config/opencode/plugins` plus the `bayun` skill
in `~/.config/opencode/skills`, the pi one the same in `~/.pi/agent/extensions` and
`~/.pi/agent/skills`; both agents discover them on their own.
Re-run it, or `bayun update`, to update. Deep sleep needs `bubblewrap`
(`apt install bubblewrap`). On Ubuntu 24.04 and later AppArmor blocks the user
namespaces bwrap needs until a profile allows them; the installer checks that bwrap
actually starts and prints the profile (two `sudo` commands) when it does not.

To add or change the key later: `bayun secret set DEEPSEEK_API_KEY`, then paste the key
at the hidden prompt. Never put the key itself on the command line: it would land in
your shell history, and bayun collects agent logs.

It also collects your existing history right away: past Claude Code, dsh, opencode
and pi sessions, and the notes Claude Code saved in its own memory. To let deep sleep go through
old history, run `bayun sleep --backlog` in a project; it reads it in portions.

Deep sleep runs on its own from the timer, about once a day per project and in
portions for a large backlog. It is not tied to a fixed hour, so a laptop that was off
at night catches up later, and it waits out the provider's peak hours (DeepSeek bills
01:00–04:00 and 06:00–10:00 UTC on weekdays double). `bayun status` says when the
next sleep will run; `tick` settings in `~/.bayun/config.md` tune it.

That's it: keep working as usual. Within minutes your past sessions are collected,
and each project you worked in gets a `.bayun/` folder.

## Everyday use

Mostly nothing: the agent sees the recap at session start and searches memory when it
needs to. You can ask it things like "how did we flash the board last time?" or
"why did we drop the v3 format?".

From the terminal:

```sh
bayun status --all          # what is waiting for nap / sleep in each workspace
bayun workspaces prune      # empty workspaces left by older versions (--yes archives them)
bayun search stable layout  # search lore and past sessions
bayun read 2026-12/…md#t058 # open the original message, with context
bayun sleep                 # run deep sleep for the current project now
bayun dreams                # open proposals
bayun dreams show D0003
bayun dreams accept D0003 "do it in the next release"
bayun dreams reject D0004 "already covered in README"   # sleep learns from the reason
```

Or open the web UI:

```sh
bayun ui                    # opens 127.0.0.1 in the browser
```

Open dreams across all projects, each with its evidence: a click on a `[↗]` link opens the
original message in the transcript. Accept, reject (with a reason) or mark done right there.
Lore and recap of every project are a click away. In dsh web the same UI opens as a
right-sidebar tab (the crescent button in the session header) showing the current
session's workspace.

Or just ask the agent: "let's go through the dreams".

## Configuration

- `~/.bayun/config.md`: models for nap and sleep (any OpenAI-compatible API or
  Anthropic), the quiet time before a nap, and `language` (by default bayun writes in
  the language you use with the agents).
- `bayun secret set DEEPSEEK_API_KEY`: keys go to `~/.bayun/secrets.md` (0600) or the
  environment; never into the markdown bayun writes.
- `~/.bayun/BAYUN.md` and `<project>/.bayun/BAYUN.md`: instructions for sleep, in your
  own words ("layout changes must always be documented", "ignore vendor/").

## Watching it work across a team (opt-in)

To see whether bayun works on colleagues' machines, run a collector somewhere in the
office network and let each colleague opt in:

```sh
bayun log-server                                   # on one machine; port 8787, ~/.bayun-logs
bayun report enable http://that-machine:8787       # on each machine, with its owner's consent
```

After every tick that did something, and once an hour, bayun posts **operation only**:
versions, counts, sizes, tokens, timings, why a sleep waits, error messages cut to 300
characters. Never sessions, lore, dreams, recaps or command output; a project is named by
its folder name. `bayun report` prints exactly what goes out, `bayun report disable`
stops it. An unreachable server costs nothing: events wait in a local queue. The
server's page lists every installation (version, last heartbeat, sleeps, tokens and
errors in the last 24 hours) with a page per machine. Set `BAYUN_LOG_TOKEN` for the
server (and as a secret on the machines) to require a token.

## Agents

| | session start | during the session |
|---|---|---|
| Claude Code | `SessionStart` hook | `bayun` skill + CLI |
| dsh | system prompt context | native `bayun_search`, `bayun_read`, `bayun_dreams` tools |
| opencode | instructions entry on the first prompt | `bayun` skill + CLI |
| pi | `<bayun>` section in the system prompt | `bayun` skill + CLI |

All of them read the same memory, so what one agent learned the others know.

## More

[DESIGN.md](DESIGN.md) covers the reasoning: terms, storage, formats, the sandbox,
and the options that were rejected.

## License

[MIT](LICENSE)
