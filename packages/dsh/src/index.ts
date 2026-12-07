import { Capture } from "./capture.ts";
import { recapContext } from "./recap.ts";
import { registerTools } from "./tools.ts";
import { mountUi } from "./ui.ts";
import type { DshContext } from "./types.ts";

export const name = "@bayun/dsh";
export const inject = ["systemPrompt", "tools"];

/**
 * dsh plugin entry. Thin by design: captures session events into bayun memory and
 * injects the workspace recap. It never calls models and never runs sleep.
 * Arrow function on purpose: Cordis calls `function apply` with `new`.
 */
export const apply = (ctx: DshContext): void => {
  const capture = new Capture({ logger: ctx.logger });

  ctx.on("session/event", (session, event) => capture.handle(session.header, event));
  ctx.on("session/disposed", (session) => capture.forget(session.id));

  ctx.systemPrompt.context({
    name: "bayun",
    order: 900,
    text: (c) => {
      try {
        return recapContext(c.agent?.session?.header?.cwd);
      } catch (err) {
        ctx.logger?.warn?.("[bayun] recap failed", err);
        return "";
      }
    },
  });

  mountUi(ctx);

  void registerTools(ctx).then((ok) => ctx.logger?.info?.(`[bayun] active${ok ? " (tools: bayun_search, bayun_read, bayun_dreams)" : ""}`));
};

export { Capture } from "./capture.ts";
export { toEntries } from "./events.ts";
export { ARG_LIMIT, ERROR_TAIL, HUMAN_RESULT_TOOLS } from "@bayun/core";
export { readSessionLog } from "./harvest.ts";
export { recapContext } from "./recap.ts";
export { importDshLog, listDshLogs } from "./import.ts";
