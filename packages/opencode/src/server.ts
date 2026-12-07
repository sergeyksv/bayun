import { contextText } from "./context.ts";
import type { PluginContext, PromptEvent } from "./types.ts";

/**
 * bayun for opencode. One job: put the workspace's session context into the session's instructions
 * on its first prompt, so the recap is there for every later turn without being re-sent or captured
 * into history. Everything else (search, dreams, reading the source) goes through the `bayun` CLI,
 * which the `bayun` skill explains to the agent.
 *
 * No model calls, no collection, no sleep: bayun's timer does that, exactly as for the other agents.
 * A plugin is a plain object with `id` and `setup`; opencode's loader calls `setup` once per location.
 */

export const id = "bayun";

/** Session instruction entry. Re-putting replaces it, so a resumed session needs no bookkeeping. */
const KEY = "bayun";

/** Sessions remembered as already injected; the text itself is stored in the session. */
const REMEMBERED = 500;

const injected = new Set<string>();

export default {
  id,
  async setup(ctx: PluginContext): Promise<void> {
    await ctx.session.hook("prompt", async (event) => {
      if (injected.has(event.sessionID)) return;
      const directory = await sessionDirectory(ctx, event);
      if (!directory) return;
      const text = contextText(directory);
      if (!text) return;
      try {
        await ctx.session.instructions.entry.put({ sessionID: event.sessionID, key: KEY, value: text });
      } catch {
        return; // Memory is a convenience; a session must never fail to start because of it.
      }
      remember(event.sessionID);
    });
  },
};

/** A session may have moved; its own directory beats the plugin instance's location. */
async function sessionDirectory(ctx: PluginContext, event: PromptEvent): Promise<string | undefined> {
  try {
    const session = await ctx.session.get({ sessionID: event.sessionID });
    if (session.directory) return session.directory;
  } catch {}
  return ctx.location.directory;
}

function remember(sessionID: string): void {
  injected.add(sessionID);
  if (injected.size <= REMEMBERED) return;
  const oldest = injected.values().next().value;
  if (oldest !== undefined) injected.delete(oldest);
}

/** For tests: forget that sessions were injected as if the server restarted. */
export function reset(): void {
  injected.clear();
}
