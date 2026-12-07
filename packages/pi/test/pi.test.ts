import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";

let tmp: string;
let project: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "bayun-pi-"));
  process.env.BAYUN_HOME = join(tmp, ".bayun");
  process.env.PI_CODING_AGENT_DIR = join(tmp, "pi");
  project = join(tmp, "proj");
  mkdirSync(project, { recursive: true });
});

const core = await import("@bayun/core");
const { importPiLog, listPiLogs, parsePiLog } = await import("../src/import.ts");
const ext = await import("../src/extension.ts");

const at = (s: number) => new Date(Date.parse("2026-12-03T15:48:00Z") + s * 1000).toISOString();
let n = 0;
const id = () => (++n).toString(16).padStart(8, "0");

function log(lines: object[], name = "2026-12-03T15-48-08-321Z_01a23c97-7400-70fe-a6be-90f42847fb10.jsonl"): string {
  const dir = join(process.env.PI_CODING_AGENT_DIR!, "sessions", `--${project.replace(/^\//, "").replace(/\//g, "-")}--`);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, lines.map((l) => JSON.stringify(l) + "\n").join(""));
  return path;
}

const header = () => ({ type: "session", version: 3, id: "01a23c97-7400-70fe-a6be-90f42847fb10", timestamp: at(0), cwd: project });
const msg = (parentId: string | null, s: number, message: object, entryId = id()) => ({ type: "message", id: entryId, parentId, timestamp: at(s), message });

test("a pi session becomes memory: words, tool calls with status, human shell commands; no thinking, no system prompt", () => {
  n = 0;
  const lines = [
    header(),
    { type: "model_change", id: "m0", parentId: null, timestamp: at(0), provider: "deepseek", modelId: "deepseek-v4-pro" },
    msg("m0", 1, { role: "system", content: "", sections: { preamble: "You are pi", bayun: "# bayun: workspace memory" } }, "s1"),
    msg("s1", 2, { role: "user", content: [{ type: "text", text: "Можем проверить POK006?" }] }, "u1"),
    msg("u1", 3, { role: "assistant", content: [{ type: "thinking", thinking: "secret reasoning" }, { type: "text", text: "Checking." }, { type: "toolCall", id: "c1", name: "bash", arguments: { command: "git status" } }] }, "a1"),
    msg("a1", 4, { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "clean" }], isError: false }, "r1"),
    msg("r1", 5, { role: "bashExecution", command: "make flash", output: "boom", exitCode: 2, cancelled: false, truncated: false }, "b1"),
    msg("b1", 6, { role: "custom", customType: "other-ext", content: "injected", display: false }, "x1"),
  ];
  const path = log(lines);
  assert.deepEqual(listPiLogs(), [path]);
  assert.equal(importPiLog(path), "created");
  const file = core.findSessionFile("pi", "01a23c97-7400-70fe-a6be-90f42847fb10")!;
  const text = readFileSync(file, "utf8");
  assert.match(text, /Можем проверить POK006\?/);
  assert.match(text, /Checking\./);
  assert.match(text, /git status/);
  assert.match(text, /make flash/);
  assert.match(text, /exit 2/);
  assert.doesNotMatch(text, /secret reasoning/);
  assert.doesNotMatch(text, /bayun: workspace memory/, "bayun's own recap is not collected back");
  assert.doesNotMatch(text, /injected/);
  assert.match(text, new RegExp(`cwd: ${project}`));
});

test("a growing log appends, and going back with /tree is marked, not rewritten", () => {
  n = 0;
  const lines: object[] = [
    header(),
    msg(null, 1, { role: "user", content: "first try" }, "u1"),
    msg("u1", 2, { role: "assistant", content: [{ type: "text", text: "approach A" }] }, "a1"),
  ];
  const path = log(lines);
  assert.equal(importPiLog(path), "created");
  assert.equal(importPiLog(path), "unchanged");

  // The human went back to u1 and asked again: a new branch at the end of the same file.
  appendFileSync(path, [
    { type: "branch_summary", id: "bs", parentId: "u1", timestamp: at(3), fromId: "a1", summary: "Approach A did not work." },
    msg("bs", 4, { role: "user", content: "try B instead" }, "u2"),
  ].map((l) => JSON.stringify(l) + "\n").join(""));
  assert.equal(importPiLog(path), "appended");
  const text = readFileSync(core.findSessionFile("pi", "01a23c97-7400-70fe-a6be-90f42847fb10")!, "utf8");
  assert.match(text, /went back to an earlier point.*\n\nApproach A did not work\./s);
  assert.ok(text.indexOf("approach A") < text.indexOf("try B instead"), "the abandoned branch stays: it happened");
});

test("a partial last line waits for the next harvest; a vanished folder is skipped", () => {
  n = 0;
  const path = log([header(), msg(null, 1, { role: "user", content: "hello" }, "u1")]);
  appendFileSync(path, '{"type":"message","id":"a1","parentId":"u1","timest');
  const s = parsePiLog(path)!;
  assert.equal(s.entries.length, 1);

  const gone = log([{ ...header(), id: "01a23c98-0000-7000-8000-000000000000", cwd: join(tmp, "deleted") }, msg(null, 1, { role: "user", content: "x" })], "other.jsonl");
  assert.equal(importPiLog(gone), "no-directory");
});

test("the extension puts the recap into a <bayun> section once per session", () => {
  ext.reset();
  let handler: any;
  let reads = 0;
  ext.default({ on: (_e: string, h: any) => (handler = h) }, (dir: string) => (reads++, `# bayun: workspace memory \`${dir}\``));
  const ctx = { cwd: project, sessionManager: { getSessionFile: () => "/s/one.jsonl" } };
  const run = () => {
    const event = { systemPrompt: "base", systemPromptOptions: { sections: {} as Record<string, string> } };
    const r = handler(event, ctx);
    return { r, sections: event.systemPromptOptions.sections };
  };
  const first = run();
  assert.equal(first.r, undefined);
  assert.equal(first.sections.bayun, `# bayun: workspace memory \`${project}\``);
  assert.equal(run().sections.bayun, first.sections.bayun, "set again on every run, so pi does not drop it");
  assert.equal(reads, 1, "read once per session");

  // No workspace: no section, and nothing breaks.
  ext.reset();
  let h2: any;
  ext.default({ on: (_e: string, h: any) => (h2 = h) }, () => "");
  const event = { systemPrompt: "base", systemPromptOptions: { sections: {} as Record<string, string> } };
  assert.equal(h2(event, ctx), undefined);
  assert.equal("bayun" in event.systemPromptOptions.sections, false);

  // An older pi without sections: the text goes into this run's prompt.
  ext.reset();
  let h3: any;
  ext.default({ on: (_e: string, h: any) => (h3 = h) }, () => "recap");
  assert.deepEqual(h3({ systemPrompt: "base" }, ctx), { systemPrompt: "base\n\n<bayun>\nrecap\n</bayun>" });
});

test("the bayun skill's frontmatter is strict YAML (pi rejects what Claude Code tolerates)", () => {
  const skill = readFileSync(new URL("../../claude-plugin/skills/bayun/SKILL.md", import.meta.url), "utf8");
  const { data } = core.parseMd<{ name: string; description: string }>(skill);
  assert.equal(data.name, "bayun");
  assert.match(data.description, /bayun: workspace memory/);
});
