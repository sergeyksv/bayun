import { contextText } from "./context.ts";

/**
 * bayun for pi. One job: put the workspace's session context (recap, lore index, open dreams, rules)
 * into the system prompt as a `<bayun>` section. Everything else (search, dreams, reading the source)
 * goes through the `bayun` CLI, which the `bayun` skill explains to the agent. No collection, no model
 * calls: bayun's timer harvests pi's session files, exactly as for the other agents.
 *
 * pi rebuilds the prompt options for every run and appends a system message only for sections that
 * changed, so the section is set on every run (as pi's own MCP extension does) with the text taken
 * once per session: a stable section keeps the provider's prompt cache, and a recap that changes
 * mid-session is picked up by the next session.
 *
 * Types are declared here, narrowly, instead of importing pi's packages: the extension is loaded from
 * this folder by pi's own runtime, which cannot resolve them from bayun's install.
 */

interface PromptOptions {
  sections?: Record<string, string>;
}

interface BeforeAgentStart {
  systemPrompt: string;
  systemPromptOptions?: PromptOptions;
}

interface Context {
  cwd: string;
  sessionManager?: { getSessionFile(): string | undefined };
}

interface PiApi {
  on(event: "before_agent_start", handler: (event: BeforeAgentStart, ctx: Context) => unknown): void;
}

/** Section tag in the system prompt. */
export const SECTION = "bayun";

/** Sessions remembered with their text; an ephemeral session (no file) is keyed by its folder. */
const REMEMBERED = 200;
const texts = new Map<string, string>();

export function sessionText(ctx: Context, read: (dir: string) => string = contextText): string {
  const key = ctx.sessionManager?.getSessionFile() ?? `cwd:${ctx.cwd}`;
  let text = texts.get(key);
  if (text === undefined) {
    text = read(ctx.cwd);
    texts.set(key, text);
    if (texts.size > REMEMBERED) texts.delete(texts.keys().next().value!);
  }
  return text;
}

export default function bayun(pi: PiApi, read: (dir: string) => string = contextText): void {
  pi.on("before_agent_start", (event, ctx) => {
    let text = "";
    try {
      text = sessionText(ctx, read);
    } catch {
      return; // memory is a convenience; a run must never fail because of it
    }
    const sections = event.systemPromptOptions?.sections;
    if (sections) {
      if (text) sections[SECTION] = text;
      else delete sections[SECTION];
      return;
    }
    // A pi without structured sections: append to this run's prompt instead.
    if (text) return { systemPrompt: `${event.systemPrompt}\n\n<${SECTION}>\n${text}\n</${SECTION}>` };
  });
}

/** For tests: forget the texts, as if pi restarted. */
export function reset(): void {
  texts.clear();
}
