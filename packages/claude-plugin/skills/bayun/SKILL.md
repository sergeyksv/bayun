---
name: bayun
description: 'Workspace memory built from past agent sessions (bayun) — search lore and transcripts, read the source, review dreams. Use when context from past work would help ("how did we do X", "why did we decide Y", "what have we tried"), when the session starts with a "bayun: workspace memory" block, or when the human asks to go through dreams.'
allowed-tools: Bash(bayun search:*), Bash(bayun read:*), Bash(bayun dreams list:*), Bash(bayun dreams show:*), Bash(bayun context:*)
---

# bayun

bayun keeps workspace memory outside any single agent. At session start the context already has the recap (recent work), the lore index (durable knowledge) and the number of open dreams. Everything below is available through the `bayun` CLI; run it from the workspace folder.

## What is what

- **memory**: transcripts of past sessions, what the human wrote and saw. The source of truth.
- **recap and lore**: a retelling of memory written by a cheap model during sleep. Good for orientation, but it can be wrong. Lore lives in `.bayun/lore/*.md`; read the relevant file before acting in its area.
- **dreams**: actions proposed by sleep. The human decides on them.

## Commands

```
bayun search <words…> [--limit N]     # search lore and past sessions
bayun read <file#tNNN> [--around N]   # a memory entry and N neighbours
bayun dreams [list [new|accepted|…|all]]
bayun dreams show <id>
```

Links like `2026-12/…md#t058` in lore, recap and search results point to memory entries; open them with `bayun read`.

## Rules

1. If a fact from recap or lore matters for a decision or looks doubtful, check it via its link with `bayun read`.
2. If lore does not have it, search past sessions (`bayun search`) before asking the human.
3. Do not act on dreams on your own. Show them when the human asks.
4. Change a dream's status only on the human's explicit decision:
   - `bayun dreams accept <id> [note]`
   - `bayun dreams reject <id> <reason>` (a reason is required; sleep takes it into account)
   - `bayun dreams done <id> [note]` (after an accepted dream is carried out)
   - `bayun dreams reopen <id>`
5. Do not edit files in `.bayun/` or `~/.bayun/` by hand; bayun maintains them.
6. Answer the human in their language, whatever language bayun's files are in.
