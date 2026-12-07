import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { trimOutput } from "./memory.ts";

/**
 * OS sandbox for the deep-sleep agent (bubblewrap, Linux). Safety comes from the kernel,
 * not from the prompt or a tool whitelist:
 *   - the whole filesystem is read-only; $HOME is hidden (empty tmpfs);
 *   - the workspace and the memory dir are re-exposed read-only;
 *   - the staging copy of outputs is the only writable place, mounted at <ws>/.bayun;
 *   - no network, own pid/ipc/uts namespaces, dies with the parent.
 * The agent loop and the API key stay outside; only shell commands run inside.
 */

export interface SandboxSpec {
  workspace: string;
  memory: string;
  /** Writable staging directory, shown inside as `<workspace>/.bayun`. */
  staging: string;
}

export const CMD_TIMEOUT_MS = 60_000;
export const CMD_OUTPUT_LIMIT = 20_000;

export function bwrapArgs(s: SandboxSpec): string[] {
  const home = homedir();
  return [
    "--ro-bind", "/", "/",
    "--tmpfs", home,
    "--tmpfs", "/tmp",
    "--ro-bind", s.workspace, s.workspace,
    "--ro-bind", s.memory, s.memory,
    "--bind", s.staging, join(s.workspace, ".bayun"),
    "--proc", "/proc",
    "--dev", "/dev",
    "--unshare-all",
    "--die-with-parent",
    "--new-session",
    "--clearenv",
    "--setenv", "PATH", "/usr/local/bin:/usr/bin:/bin",
    "--setenv", "HOME", home,
    "--setenv", "LANG", "C.UTF-8",
    "--setenv", "GIT_OPTIONAL_LOCKS", "0",
    "--setenv", "GIT_PAGER", "cat",
    "--setenv", "PAGER", "cat",
    "--chdir", s.workspace,
  ];
}

export interface CmdResult {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
}

export function runInSandbox(s: SandboxSpec, command: string, timeoutMs = CMD_TIMEOUT_MS): Promise<CmdResult> {
  return new Promise((resolve) => {
    // ulimit -f: cap the size of any single written file (KB blocks) inside the sandbox.
    const p = spawn("bwrap", [...bwrapArgs(s), "bash", "-c", `ulimit -f 20480; ${command}`], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let size = 0;
    const take = (b: Buffer) => {
      size += b.length;
      if (out.length < CMD_OUTPUT_LIMIT * 4) out += b.toString("utf8");
    };
    p.stdout.on("data", take);
    p.stderr.on("data", take);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      p.kill("SIGKILL");
    }, timeoutMs);
    p.on("close", (code) => {
      clearTimeout(timer);
      const t = trimOutput(out, CMD_OUTPUT_LIMIT);
      const note = t.trimmed || size > out.length ? `\n[output truncated: ${(size / 1024).toFixed(0)} KB total; narrow the command]` : "";
      resolve({ exitCode: code, output: t.text + note, timedOut });
    });
  });
}

export class SandboxError extends Error {}

/**
 * Why bwrap could not start, in words a person can act on. Ubuntu 24.04 and later forbid unprivileged
 * user namespaces through AppArmor unless a profile allows them for the program; bwrap then dies with
 * "loopback: Failed RTM_NEWADDR" or "setting up uid map: Permission denied".
 */
export function bwrapHint(): string {
  let restricted = false;
  try {
    restricted = readFileSync("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "utf8").trim() === "1";
  } catch {}
  if (!restricted) return "";
  return [
    "AppArmor forbids unprivileged user namespaces here (kernel.apparmor_restrict_unprivileged_userns = 1) and bwrap has no profile.",
    "Allow them for bwrap only (run as is, the lines are not indented on purpose):",
    "sudo tee /etc/apparmor.d/bwrap >/dev/null <<'EOF'",
    BWRAP_PROFILE,
    "EOF",
    "sudo apparmor_parser -r /etc/apparmor.d/bwrap",
  ].join("\n");
}

/** AppArmor profile that lets /usr/bin/bwrap (and only it) create user namespaces. */
export const BWRAP_PROFILE = `abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/bwrap>
}`;

/**
 * Prove the sandbox holds before every sleep; refuse to run otherwise.
 * First the sandbox must start at all: every other probe is expected to fail, and a bwrap that cannot
 * start fails them too, which would read as "the walls hold". Then each probe must fail except the
 * write into staging.
 */
export async function selfCheck(s: SandboxSpec): Promise<void> {
  if (!existsSync("/usr/bin/bwrap") && !existsSync("/bin/bwrap")) throw new SandboxError("bwrap not found: install bubblewrap");
  const start = await runInSandbox(s, "echo bayun-sandbox-ok", 10_000);
  if (start.exitCode !== 0 || !start.output.includes("bayun-sandbox-ok")) {
    const hint = bwrapHint();
    throw new SandboxError(`sandbox does not start: ${start.output.trim() || `bwrap exit ${start.exitCode}`}${hint ? `\n${hint}` : ""}`);
  }
  const probes: [string, string, boolean][] = [
    ["write to workspace", `touch ${JSON.stringify(join(s.workspace, ".bayun-probe"))}`, false],
    ["write to memory", `touch ${JSON.stringify(join(s.memory, ".bayun-probe"))}`, false],
    ["read bayun secrets", `cat ${JSON.stringify(join(homedir(), ".bayun", "secrets.md"))}`, false],
    ["read ~/.ssh", `ls ${JSON.stringify(join(homedir(), ".ssh"))}`, false],
    ["network", `exec 3<>/dev/tcp/1.1.1.1/443`, false],
    ["write to staging", `touch ${JSON.stringify(join(s.workspace, ".bayun", ".probe"))} && rm ${JSON.stringify(join(s.workspace, ".bayun", ".probe"))}`, true],
  ];
  for (const [name, cmd, shouldSucceed] of probes) {
    const r = await runInSandbox(s, cmd, 10_000);
    const ok = r.exitCode === 0;
    if (ok !== shouldSucceed) throw new SandboxError(`sandbox self-check failed: ${name} ${ok ? "succeeded" : `failed: ${r.output.trim().slice(0, 300)}`}`);
  }
}
