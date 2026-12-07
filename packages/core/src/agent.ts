import type { ChatMessage, Llm, ToolSpec } from "./llm.ts";

/** Minimal tool-using agent loop (used by deep sleep). */

export interface AgentTool {
  spec: ToolSpec;
  run(args: any): Promise<string>;
}

export interface AgentStep {
  step: number;
  tool?: string;
  args?: unknown;
  output?: string;
  text?: string;
}

export interface AgentResult {
  final: string;
  steps: number;
  input: number;
  output: number;
  stoppedBy: "done" | "max-steps";
}

export async function runAgent(opts: {
  llm: Llm;
  system: string;
  user: string;
  tools: AgentTool[];
  maxSteps: number;
  onStep?: (s: AgentStep) => void;
}): Promise<AgentResult> {
  const messages: ChatMessage[] = [{ role: "system", content: opts.system }, { role: "user", content: opts.user }];
  const byName = new Map(opts.tools.map((t) => [t.spec.name, t]));
  let input = 0;
  let output = 0;
  for (let step = 1; step <= opts.maxSteps; step++) {
    const last = step === opts.maxSteps;
    if (step === Math.floor(opts.maxSteps * 0.8))
      messages.push({ role: "user", content: `${opts.maxSteps - step} steps left. Time to write down your results if you have not yet.` });
    if (last) messages.push({ role: "user", content: "The step limit is reached. No more tools: finish and give a short summary." });
    const r = await opts.llm.chat({ messages, tools: last ? undefined : opts.tools.map((t) => t.spec), maxTokens: 16384 });
    input += r.usage?.input ?? 0;
    output += r.usage?.output ?? 0;
    messages.push({ role: "assistant", content: r.text, toolCalls: r.toolCalls });
    if (r.text) opts.onStep?.({ step, text: r.text });
    if (!r.toolCalls.length) return { final: r.text, steps: step, input, output, stoppedBy: last ? "max-steps" : "done" };
    for (const c of r.toolCalls) {
      let args: any;
      let out: string;
      try {
        args = JSON.parse(c.arguments || "{}");
        const tool = byName.get(c.name);
        out = tool ? await tool.run(args) : `unknown tool: ${c.name}`;
      } catch (e) {
        out = `error: ${(e as Error).message}`;
      }
      opts.onStep?.({ step, tool: c.name, args, output: out });
      messages.push({ role: "tool", toolCallId: c.id, content: out });
    }
  }
  return { final: "", steps: opts.maxSteps, input, output, stoppedBy: "max-steps" };
}
