import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import { contextText } from "../src/context.ts";
import plugin, { reset } from "../src/server.ts";

let tmp: string;
let path: string | undefined;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "bayun-opencode-"));
  path = process.env.PATH;
  process.env.PATH = `${tmp}:${path ?? ""}`;
  reset();
});

afterEach(() => {
  if (path !== undefined) process.env.PATH = path;
});

/** A stand-in for the bayun CLI. Exits 1 for a directory containing "nows", as if it had no workspace. */
function fakeBin(script = "#!/bin/sh\ncase \"$3\" in *nows*) exit 1;; esac\nprintf '# bayun: workspace memory `%s`\\n\\n## Recap: recent work\\n\\nbuilt the thing\\n' \"$3\"\n"): string {
  const file = join(tmp, "bayun");
  writeFileSync(file, script);
  chmodSync(file, 0o755);
  return file;
}

interface Put {
  sessionID: string;
  key: string;
  value: string;
}

/** The plugin context opencode hands to `setup`, with the calls bayun makes recorded. */
function fakeCtx(opts: { dir: string; sessions?: Record<string, string> }) {
  const puts: Put[] = [];
  const prompts: Array<(event: { sessionID: string }) => Promise<void> | void> = [];
  const ctx = {
    location: { directory: opts.dir },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const directory = opts.sessions?.[sessionID];
        return directory ? { directory } : {};
      },
      hook: async (_name: string, callback: (event: { sessionID: string }) => Promise<void> | void) => {
        prompts.push(callback);
        return { dispose: async () => {} };
      },
      instructions: {
        entry: {
          put: async (input: Put) => {
            puts.push(input);
          },
        },
      },
    },
  };
  return {
    ctx,
    puts,
    /** Admit a prompt the way opencode does: every registered hook sees it. */
    prompt: async (sessionID: string) => {
      for (const callback of prompts) await callback({ sessionID });
    },
  };
}

test("contextText returns what the CLI prints", () => {
  const bin = fakeBin();
  const text = contextText("/home/me/project", [bin]);
  assert.match(text, /^# bayun: workspace memory `\/home\/me\/project`/);
  assert.match(text, /## Recap: recent work/);
});

test("contextText is empty when the folder has no workspace or the CLI fails", () => {
  assert.equal(contextText("/home/me/nows", [fakeBin()]), "");
  assert.equal(contextText("/home/me/project", [join(tmp, "missing")]), "");
});

test("contextText falls back to the next candidate", () => {
  const text = contextText("/home/me/project", [join(tmp, "missing"), fakeBin()]);
  assert.match(text, /## Recap: recent work/);
});

test("the plugin puts the context once per session", async () => {
  fakeBin();
  const { ctx, puts, prompt } = fakeCtx({ dir: "/home/me/project" });
  await plugin.setup(ctx);

  await prompt("s1");
  await prompt("s1");
  assert.equal(puts.length, 1);
  assert.equal(puts[0].sessionID, "s1");
  assert.equal(puts[0].key, "bayun");
  assert.match(puts[0].value, /## Recap: recent work/);

  await prompt("s2");
  assert.equal(puts.length, 2);
  assert.equal(puts[1].sessionID, "s2");
});

test("the session's own directory beats the plugin location", async () => {
  fakeBin();
  const { ctx, puts, prompt } = fakeCtx({ dir: "/plugin/root", sessions: { s1: "/home/me/project" } });
  await plugin.setup(ctx);

  await prompt("s1");
  assert.equal(puts.length, 1);
  assert.match(puts[0].value, /`\/home\/me\/project`/);
});

test("a folder without a workspace is retried, not remembered", async () => {
  fakeBin();
  const sessions: Record<string, string> = { s1: "/home/me/nows" };
  const { ctx, puts, prompt } = fakeCtx({ dir: "/home/me/nows", sessions });
  await plugin.setup(ctx);

  await prompt("s1");
  assert.equal(puts.length, 0);

  sessions.s1 = "/home/me/project"; // the workspace appeared under the same session
  await prompt("s1");
  assert.equal(puts.length, 1);
});
