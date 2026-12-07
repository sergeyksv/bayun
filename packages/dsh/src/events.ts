import { toolCallEntry, toolResultEntry, type Entry } from "@bayun/core";
import type { ContentBlock, SessionEvent } from "./types.ts";

/** Join text blocks (or accept a plain string). */
function textOf(content: unknown, type = "text"): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as ContentBlock[])
    .filter((b) => b?.type === type && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n\n");
}

function parseArgs(s: unknown): unknown {
  if (typeof s !== "string") return s;
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

/** `[exit code: N]` as printed by dsh's bash tool. */
function exitCode(output: string): number | undefined {
  const m = /\[(?:[^\]\n]*?)exit code:? (\d+)\]\s*$/.exec(output.trimEnd()) ?? /\[(?:[^\]\n]*?)exit code:? (\d+)\]/.exec(output);
  return m ? Number(m[1]) : undefined;
}

/**
 * Memory keeps the dialogue as the operator lived it: what the human wrote and what they saw.
 * Model reasoning and dsh-injected context are dropped. Tool calls are kept (long arguments trimmed);
 * tool results become a one-line status, except errors (short tail) and answers typed by the human.
 *
 * Translate one dsh session event into memory entries (lossless, no interpretation).
 * `toolNames` pairs tool results with the names of their calls; it is updated in place.
 */
export function toEntries(ev: SessionEvent, toolNames: Map<string, string>): Entry[] {
  const time = new Date(ev.time);
  const d = ev.data ?? {};
  switch (ev.type) {
    case "user/message": {
      // Only messages typed by the human; dsh also injects user-role messages
      // (runtime-context, skill-catalog, agent-instructions, tool-jobs, …) which the operator never sees.
      if ((d.source?.kind ?? "user") !== "user") return [];
      const text = textOf(d.content);
      return text ? [{ kind: "user", time, text }] : [];
    }
    case "assistant/message": {
      // Reasoning blocks are deliberately skipped: the operator usually does not see them.
      const text = textOf(d.message?.content);
      return text ? [{ kind: "assistant", time, text }] : [];
    }
    case "tool/call": {
      if (d.callId && d.name) toolNames.set(d.callId, d.name);
      return [toolCallEntry(time, d.name ?? "?", d.callId, parseArgs(d.arguments))];
    }
    case "tool/result": {
      const m = d.message ?? {};
      const callId: string | undefined = m.toolCallId;
      const tool = (callId && toolNames.get(callId)) || "?";
      if (callId) toolNames.delete(callId);
      let output = textOf(m.content);
      if (!output && d.error) output = typeof d.error === "string" ? d.error : JSON.stringify(d.error);
      const exit = tool === "bash" ? exitCode(output) : undefined;
      return [toolResultEntry({ time, tool, callId, output, isError: Boolean(m.isError || d.error), exitCode: exit, ref: `seq ${ev.seq}` })];
    }
    case "working-directory/change":
      return d.cwd ? [{ kind: "event", time, text: `cwd → \`${d.cwd}\`` }] : [];
    case "turn/end": {
      const reason = d.reason?.kind ?? "?";
      return [{ kind: "event", time, text: `turn end: ${reason}` }];
    }
    default:
      return [];
  }
}
