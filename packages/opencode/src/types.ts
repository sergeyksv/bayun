/**
 * The slice of opencode's plugin API (v2, `@opencode/plugin`) that bayun uses. Declared here rather
 * than depended on: opencode loads a local plugin's own entrypoint and resolves its imports from the
 * plugin directory, so a dependency would mean node_modules inside the plugin folder — and a moving
 * version to track for one hook and one call.
 *
 * Source of truth: `https://opencode.ai/docs/build/plugins/server` (verified against opencode 2.4.1).
 */

/** A part of the assembled system instructions. Text parts are what a plugin adds. */
export interface SystemPart {
  readonly type: string;
  readonly text?: string;
}

/** `session.hook("prompt")`: a user prompt admitted to the session. */
export interface PromptEvent {
  readonly sessionID: string;
}

/** `session.hook("context")`: one model request, just before dispatch. */
export interface ContextEvent {
  readonly sessionID: string;
  readonly system: SystemPart[];
}

/** A keyed instruction entry; it renders as a `<context key="…">` block in the session's instructions. */
export interface InstructionEntryPut {
  readonly sessionID: string;
  readonly key: string;
  readonly value: string;
}

/** The fields of `Session.Info` bayun reads. */
export interface SessionInfo {
  readonly directory?: string;
}

export interface PluginContext {
  readonly location: { readonly directory: string };
  readonly session: {
    get(input: { readonly sessionID: string }): Promise<SessionInfo>;
    hook(name: "prompt", callback: (event: PromptEvent) => Promise<void> | void): Promise<{ dispose(): Promise<void> }>;
    instructions: {
      entry: {
        put(input: InstructionEntryPut): Promise<void>;
      };
    };
  };
}
