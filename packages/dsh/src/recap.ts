import { findWorkspace, sessionContext } from "@bayun/core";

/** System-prompt context for a session in `cwd` (recap, lore index, dreams count, rules). Never creates a workspace. */
export function recapContext(cwd: string | undefined): string {
  if (!cwd) return "";
  const ws = findWorkspace(cwd);
  return ws ? sessionContext(ws) : "";
}
