import { parse, stringify } from "yaml";

export interface MdDoc<T = Record<string, unknown>> {
  data: T;
  body: string;
}

const FM = /^---\n([\s\S]*?)\n---\n?/;

export function parseMd<T = Record<string, unknown>>(text: string): MdDoc<T> {
  const m = FM.exec(text);
  if (!m) return { data: {} as T, body: text };
  return { data: (parse(m[1]!) ?? {}) as T, body: text.slice(m[0].length) };
}

/**
 * Like parseMd, but tolerant of the most common model mistake: unquoted values containing ": ".
 * If the YAML does not parse, falls back to one `key: value` per line (split at the first colon).
 */
export function parseMdLenient<T = Record<string, unknown>>(text: string): MdDoc<T> & { repaired: boolean } {
  try {
    return { ...parseMd<T>(text), repaired: false };
  } catch {
    const m = FM.exec(text);
    if (!m) return { data: {} as T, body: text, repaired: false };
    const data: Record<string, unknown> = {};
    for (const line of m[1]!.split("\n")) {
      const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
      if (!kv) continue;
      const v = kv[2]!.replace(/\s+#.*$/, "").trim().replace(/^(["'])(.*)\1$/, "$2");
      data[kv[1]!] = v;
    }
    return { data: data as T, body: text.slice(m[0].length), repaired: true };
  }
}

export function renderMd(data: Record<string, unknown>, body = ""): string {
  const yaml = stringify(data, { lineWidth: 0 }).trimEnd();
  return `---\n${yaml}\n---\n${body}`;
}

/** Fence (``` or longer) that cannot be closed by content. */
export function fenceFor(content: string, ch = "`"): string {
  let longest = 0;
  for (const m of content.matchAll(new RegExp(`${ch === "`" ? "`" : "~"}+`, "g"))) {
    longest = Math.max(longest, m[0].length);
  }
  return ch.repeat(Math.max(3, longest + 1));
}
