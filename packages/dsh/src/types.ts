/** Minimal structural types for the parts of the dsh API bayun uses (dsh 0.2.x). */

export interface ContentBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  arguments?: string;
}

export interface SessionHeader {
  id: string;
  createdAt: number;
  cwd?: string;
  parentSession?: string;
  origin?: string;
  delegationDepth?: number;
  /** Set for interactive agent sessions; absent for programmatic LLM sessions (e.g. other plugins' summarizers). */
  agentPreset?: string;
}

export interface SessionEvent {
  type: string;
  seq: number;
  time: number;
  data: any;
}

export interface DshSession {
  id: string;
  header: SessionHeader;
}

export interface Logger {
  info?(...a: unknown[]): void;
  warn?(...a: unknown[]): void;
}

export interface AssembleContext {
  agent?: { session?: { header?: SessionHeader } };
}

export interface DshContext {
  on(name: "session/event", fn: (session: DshSession, event: SessionEvent) => void): () => void;
  on(name: "session/disposed", fn: (session: DshSession) => void): () => void;
  on(name: string, fn: (...args: any[]) => unknown): () => void;
  systemPrompt: {
    context(opts: { name: string; order?: number; text: string | ((c: AssembleContext) => string) }): () => void;
  };
  logger?: Logger;
  tools?: { register(def: unknown): () => void };
}
