import type { IncomingMessage, ServerResponse } from "node:http";
import { createUiHandler } from "@bayun/ui";
import type { DshContext } from "./types.ts";

export const UI_PATH = "/bayun";

/**
 * Serve the bayun UI from dsh's own web server under /bayun, behind dsh's access check
 * (Host/Origin fence + login cookie), so it can be opened from dsh web or put in a tab.
 * Optional services are read with ctx.reflect.get: a headless host has no web server.
 */
export function mountUi(ctx: DshContext): void {
  // webServer exists only in the web composition: wait for it in a sub-plugin, so the
  // headless profile keeps capture and tools. The returned disposer unregisters the route.
  (ctx as any).inject(["webServer"], (sub: any) => mount(sub));
}

function mount(ctx: any): (() => void) | undefined {
  const get = (name: string): any => {
    try {
      return typeof (ctx as any).reflect?.get === "function" ? (ctx as any).reflect.get(name) : undefined;
    } catch {
      return undefined;
    }
  };
  const webServer = ctx.webServer;
  const handler = createUiHandler({
    base: UI_PATH,
    gate(req: IncomingMessage, res: ServerResponse) {
      // Ask on every request: the connection service may appear after this plugin applied.
      const connection = get("connection");
      const rejection = typeof connection?.requestRejection === "function" ? connection.requestRejection(req) : 503;
      if (rejection === undefined && req.method === "POST") {
        const origin = req.headers.origin;
        if (origin && new URL(origin).host !== req.headers.host) return deny(res, 403);
      }
      return rejection === undefined ? false : deny(res, rejection);
    },
  });
  const dispose = webServer.register({ kind: "prefix", path: UI_PATH, handler: (req: IncomingMessage, res: ServerResponse) => handler(req, res) });
  ctx.logger?.info?.(`[bayun] UI at ${UI_PATH}/`);
  return typeof dispose === "function" ? dispose : undefined;
}

function deny(res: ServerResponse, status: number): true {
  res.statusCode = status;
  res.end();
  return true;
}
