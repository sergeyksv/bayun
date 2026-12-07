import { tailOutput, trimOutput, type Entry } from "./memory.ts";

/**
 * Agent-independent rules for what of a tool call/result goes into memory:
 * calls are kept (long string arguments trimmed), results become a status line,
 * errors keep a short tail, and answers typed by the human are kept in full.
 */

export const ARG_LIMIT = 2048;
export const ERROR_TAIL = 300;
export const HUMAN_RESULT_LIMIT = 8192;
/** Tools whose results are the human's own words (per agent naming). */
export const HUMAN_RESULT_TOOLS = new Set(["ask_user_question", "AskUserQuestion"]);

export const kb = (n: number) => (n / 1024).toFixed(1);

export function trimArgs(v: unknown): unknown {
  if (typeof v === "string") {
    const t = trimOutput(v, ARG_LIMIT);
    return t.trimmed ? `${t.text}\n[trimmed by bayun: ${kb(t.bytes)} KB]` : v;
  }
  if (Array.isArray(v)) return v.map(trimArgs);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, trimArgs(x)]));
  return v;
}

export function toolCallEntry(time: Date, tool: string, callId: string | undefined, input: unknown): Entry {
  return { kind: "tool_call", time, tool, callId, input: trimArgs(input) };
}

export interface ToolResultInfo {
  time: Date;
  tool: string;
  callId?: string;
  output: string;
  isError: boolean;
  /** Exit code if the agent reports one. */
  exitCode?: number;
  /** Where the full output lives, e.g. "seq 30" or "line 412". */
  ref: string;
}

export function toolResultEntry(r: ToolResultInfo): Entry {
  const { time, tool, callId, output } = r;
  const size = `${kb(Buffer.byteLength(output))} KB`;
  if (HUMAN_RESULT_TOOLS.has(tool)) {
    return { kind: "tool_result", time, tool, callId, output: trimOutput(output, HUMAN_RESULT_LIMIT).text, text: "human answer" };
  }
  const failed = r.isError || (r.exitCode !== undefined && r.exitCode !== 0);
  if (!failed) return { kind: "tool_result", time, tool, callId, inline: true, text: `ok · ${size} · ${r.ref}` };
  const status = r.exitCode !== undefined ? `error · exit ${r.exitCode}` : "error";
  return { kind: "tool_result", time, tool, callId, inline: true, isError: true, text: `${status} · ${size} · ${r.ref}`, output: tailOutput(output, ERROR_TAIL).text };
}
