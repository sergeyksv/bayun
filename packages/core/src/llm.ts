import { getSecret, loadConfig, type ModelRef, type ProviderConfig } from "./config.ts";

/** Minimal provider-agnostic chat client with tool calling (OpenAI-compatible and Anthropic). */

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema of the arguments object. */
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string; toolCalls?: ToolCall[] }
  | { role: "tool"; toolCallId: string; content: string };

export interface ChatResult {
  text: string;
  /** Why generation stopped: "stop" | "length" | "tool_calls" | … (provider-normalized). */
  finish?: string;
  toolCalls: ToolCall[];
  usage?: { input: number; output: number };
}

export interface ChatRequest {
  messages: ChatMessage[];
  tools?: ToolSpec[];
  maxTokens?: number;
  signal?: AbortSignal;
}

export class LlmError extends Error {}

export interface Llm {
  readonly model: string;
  chat(req: ChatRequest): Promise<ChatResult>;
}

/** Create a client for the `nap` or `sleep` model from config. */
export function llmFor(role: "nap" | "sleep"): Llm {
  const cfg = loadConfig();
  const ref = cfg[role];
  const provider = cfg.providers[ref.provider];
  if (!provider) throw new LlmError(`unknown provider "${ref.provider}" in config.md`);
  const key = getSecret(provider.key);
  if (!key) throw new LlmError(`no API key: set env ${provider.key} or add it to ~/.bayun/secrets.md`);
  return createLlm(provider, ref, key);
}

export function createLlm(p: ProviderConfig, ref: ModelRef, key: string): Llm {
  return p.api === "anthropic" ? anthropic(p, ref, key) : openai(p, ref, key);
}

/**
 * Pauses before the retries of a request the provider refused for now: 429 (rate limit), 408, 5xx
 * ("Service is too busy") and network failures. A deep sleep is dozens of requests; one busy moment
 * must not throw away the steps already made. About four minutes in all, then the error stands.
 * Exported for tests.
 */
export const RETRY_DELAYS_MS: number[] = [5_000, 15_000, 30_000, 60_000, 120_000];

const transient = (status: number) => status === 408 || status === 429 || status >= 500;

const pause = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((res, rej) => {
    if (signal?.aborted) return rej(signal.reason);
    const t = setTimeout(res, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), rej(signal.reason)), { once: true });
  });

async function post(url: string, headers: Record<string, string>, body: unknown, signal?: AbortSignal): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    let failure: string;
    let retryAfter: number | undefined;
    try {
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal });
      const text = await res.text();
      if (res.ok) {
        try {
          return JSON.parse(text);
        } catch {
          throw new LlmError(`unreadable answer: ${text.slice(0, 200)}`);
        }
      }
      failure = `${res.status} ${res.statusText}: ${text.slice(0, 500)}`;
      if (!transient(res.status)) throw new LlmError(failure);
      const ra = Number(res.headers.get("retry-after"));
      if (ra > 0) retryAfter = Math.min(ra, 300) * 1000;
    } catch (e) {
      if (e instanceof LlmError || signal?.aborted) throw e;
      failure = `network: ${(e as Error).message}`; // fetch rejects with TypeError on connection failures
    }
    const delay = RETRY_DELAYS_MS[attempt];
    if (delay === undefined) throw new LlmError(`${failure} (after ${attempt + 1} attempts)`);
    const wait = Math.max(delay, retryAfter ?? 0);
    process.stderr.write(`bayun: model request failed (${failure.split("\n")[0]!.slice(0, 120)}), retrying in ${Math.round(wait / 1000)} s\n`);
    await pause(wait, signal);
  }
}

function openai(p: ProviderConfig, ref: ModelRef, key: string): Llm {
  const url = p.baseURL.replace(/\/$/, "") + "/chat/completions";
  return {
    model: ref.model,
    async chat(req) {
      const messages = req.messages.map((m) => {
        if (m.role === "tool") return { role: "tool", tool_call_id: m.toolCallId, content: m.content };
        if (m.role === "assistant")
          return {
            role: "assistant",
            content: m.content || null,
            ...(m.toolCalls?.length
              ? { tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.arguments } })) }
              : {}),
          };
        return m;
      });
      const body = {
        model: ref.model,
        messages,
        max_tokens: req.maxTokens ?? ref.maxTokens ?? 8192,
        ...(req.tools?.length
          ? { tools: req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } })) }
          : {}),
      };
      const r = await post(url, { authorization: `Bearer ${key}` }, body, req.signal);
      const msg = r.choices?.[0]?.message ?? {};
      return {
        text: msg.content ?? "",
        finish: r.choices?.[0]?.finish_reason,
        toolCalls: (msg.tool_calls ?? []).map((c: any) => ({ id: c.id, name: c.function.name, arguments: c.function.arguments ?? "{}" })),
        usage: r.usage ? { input: r.usage.prompt_tokens, output: r.usage.completion_tokens } : undefined,
      };
    },
  };
}

function anthropic(p: ProviderConfig, ref: ModelRef, key: string): Llm {
  const url = p.baseURL.replace(/\/$/, "") + "/v1/messages";
  return {
    model: ref.model,
    async chat(req) {
      const system = req.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
      const messages: any[] = [];
      for (const m of req.messages) {
        if (m.role === "system") continue;
        if (m.role === "tool") {
          const block = { type: "tool_result", tool_use_id: m.toolCallId, content: m.content };
          const last = messages.at(-1);
          if (last?.role === "user" && Array.isArray(last.content) && last.content[0]?.type === "tool_result") last.content.push(block);
          else messages.push({ role: "user", content: [block] });
        } else if (m.role === "assistant") {
          const content: any[] = [];
          if (m.content) content.push({ type: "text", text: m.content });
          for (const c of m.toolCalls ?? []) content.push({ type: "tool_use", id: c.id, name: c.name, input: JSON.parse(c.arguments || "{}") });
          messages.push({ role: "assistant", content });
        } else messages.push({ role: "user", content: m.content });
      }
      const body = {
        model: ref.model,
        max_tokens: req.maxTokens ?? ref.maxTokens ?? 8192,
        ...(system ? { system } : {}),
        messages,
        ...(req.tools?.length ? { tools: req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })) } : {}),
      };
      const r = await post(url, { "x-api-key": key, "anthropic-version": "2023-06-01" }, body, req.signal);
      const blocks: any[] = r.content ?? [];
      return {
        text: blocks.filter((b) => b.type === "text").map((b) => b.text).join(""),
        finish: r.stop_reason === "max_tokens" ? "length" : r.stop_reason === "tool_use" ? "tool_calls" : r.stop_reason,
        toolCalls: blocks.filter((b) => b.type === "tool_use").map((b) => ({ id: b.id, name: b.name, arguments: JSON.stringify(b.input ?? {}) })),
        usage: r.usage ? { input: r.usage.input_tokens, output: r.usage.output_tokens } : undefined,
      };
    },
  };
}
