import { ensureWorkspace, headCommit, locateWorkspace, MemorySession, resolveWithin, type EntrySink, type SessionMeta, type Workspace } from "@bayun/core";
import { toEntries } from "./events.ts";
import type { Logger, SessionEvent, SessionHeader } from "./types.ts";

interface Live {
  mem?: EntrySink;
  toolNames: Map<string, string>;
  /** Workspace of the folder the session started in: folders inside it stay in it. */
  startWs?: Workspace | null;
  skip: boolean;
  subagent: boolean;
}

/** Subagent sessions: the "user" there is the parent agent, not the human. */
const isSubagent = (h: SessionHeader) => h.origin === "subagent" || (h.delegationDepth ?? 0) > 0;

/**
 * Programmatic sessions (no agent preset), e.g. another plugin running per-turn summaries
 * through dsh, are not a dialogue with the operator and are not captured.
 */
const isProgrammatic = (h: SessionHeader) => !h.agentPreset;

export interface CaptureOptions {
  /** The workspace of the folder a session starts in (default: ensureWorkspace, which may create `.bayun/`). */
  resolveWorkspace?: (cwd: string) => Workspace | null;
  /**
   * The workspace of a folder the session moves into, if one already exists (default: locateWorkspace,
   * which creates nothing). A live session cannot know yet whether it will mostly work there, so moving
   * through an SDK or /tmp must not leave a `.bayun/` behind.
   */
  existingWorkspace?: (cwd: string) => Workspace | null;
  logger?: Logger;
  /** Where a session's entries go (default: its memory file). */
  openSink?: (meta: SessionMeta) => EntrySink;
}

/** Streams dsh session events into bayun memory. Never throws into the host. */
export class Capture {
  private live = new Map<string, Live>();
  private resolve: (cwd: string) => Workspace | null;
  private existing: (cwd: string) => Workspace | null;
  private log?: Logger;
  private openSink: (meta: SessionMeta) => EntrySink;

  constructor(opts: CaptureOptions = {}) {
    this.resolve = opts.resolveWorkspace ?? ensureWorkspace;
    this.existing = opts.existingWorkspace ?? ((d) => locateWorkspace(d)?.ws ?? null);
    this.log = opts.logger;
    this.openSink = opts.openSink ?? ((m) => MemorySession.open(m));
  }

  handle(header: SessionHeader, ev: SessionEvent): void {
    try {
      let s = this.live.get(header.id);
      if (!s) this.live.set(header.id, (s = { toolNames: new Map(), skip: isProgrammatic(header), subagent: isSubagent(header) }));
      if (s.skip) return;
      let entries = toEntries(ev, s.toolNames);
      if (!entries.length) return;
      if (s.subagent)
        entries = entries.map((e) => (e.kind === "user" ? { ...e, kind: "event", text: `task from the parent agent:\n\n${e.text}` } : e));

      if (s.startWs === undefined) s.startWs = this.safeResolve(header.cwd ?? process.cwd());
      s.mem ??= this.open(header);
      if (ev.type === "working-directory/change" && ev.data?.cwd) {
        let ws: Workspace | null = null;
        try {
          ws = resolveWithin(s.startWs, ev.data.cwd, (d) => this.existing(d));
        } catch {}
        if (ws) s.mem.addWorkspace(ws.id);
      }
      for (const e of entries) s.mem.append(e);
    } catch (err) {
      this.log?.warn?.("[bayun] capture failed", err);
    }
  }

  forget(sessionId: string): void {
    this.live.delete(sessionId);
  }

  private safeResolve(cwd: string): Workspace | null {
    try {
      return this.resolve(cwd);
    } catch (err) {
      this.log?.warn?.("[bayun] workspace resolve failed", cwd, err);
      return null;
    }
  }

  /** Metadata of a session, as written to memory. */
  meta(h: SessionHeader): SessionMeta {
    const cwd = h.cwd ?? process.cwd();
    const ws = this.safeResolve(cwd);
    return {
      agent: "dsh",
      session: h.id,
      cwd,
      started: new Date(h.createdAt).toISOString(),
      workspaces: ws ? [ws.id] : [],
      commit: ws ? headCommit(ws.root) : undefined,
      ...(h.parentSession ? { parent: h.parentSession } : {}),
      ...(isSubagent(h) ? { subagent: true } : {}),
    };
  }

  private open(h: SessionHeader): EntrySink {
    return this.openSink(this.meta(h));
  }
}
