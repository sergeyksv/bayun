import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseMd, renderMd } from "./frontmatter.ts";
import { ensureHome } from "./paths.ts";

/**
 * Configuration lives in `~/.bayun/config.md` (frontmatter), secrets in `~/.bayun/secrets.md`
 * (0600, never shown to the sleep sandbox, excluded from the store's git history).
 * A secret is looked up by name: environment variable first, then secrets.md.
 */

export interface ProviderConfig {
  /** Wire protocol. */
  api: "openai" | "anthropic";
  baseURL: string;
  /** Name of the secret holding the API key (env var or key in secrets.md). */
  key: string;
  /**
   * Hours the provider bills at peak rates, in UTC, e.g. `["Mon-Fri 01:00-04:00"]`. Automatic deep sleep
   * waits them out. Unset: known for some hosts (see KNOWN_PEAK in schedule.ts); `[]`: none.
   */
  peak?: string[];
}

export interface ModelRef {
  provider: string;
  model: string;
  maxTokens?: number;
  /** sleep only: memory bytes read per run; a larger backlog takes several runs. */
  maxBytes?: number;
}

export interface TickConfig {
  /** Nap a workspace once its memory has been quiet for this many minutes. */
  idleMinutes: number;
  /** Run deep sleep from the timer (see schedule.ts). Off: only `bayun sleep` by hand. */
  autoSleep: boolean;
  /** Deep-sleep a workspace again once its last sleep is this old (a larger backlog does not wait). */
  sleepEveryHours: number;
  /** At most this many automatic deep sleeps per workspace in 24 hours: a cap on the cost of a backlog. */
  sleepRunsPerDay: number;
}

export interface BayunConfig {
  /**
   * Language of everything bayun writes for people and agents (recap, lore, dreams), e.g. "Russian".
   * Empty: the language the human writes in.
   */
  language?: string;
  providers: Record<string, ProviderConfig>;
  nap: ModelRef;
  sleep: ModelRef;
  tick: TickConfig;
  /** Operational reports to a log server in the office network (see report.ts); off without a url. */
  report?: { url?: string };
}

export const DEFAULT_CONFIG: BayunConfig = {
  providers: {
    deepseek: { api: "openai", baseURL: "https://api.deepseek.com", key: "DEEPSEEK_API_KEY" },
  },
  nap: { provider: "deepseek", model: "deepseek-flash" },
  sleep: { provider: "deepseek", model: "deepseek-flash" },
  tick: { idleMinutes: 10, autoSleep: true, sleepEveryHours: 20, sleepRunsPerDay: 6 },
};

const configFile = () => join(ensureHome(), "config.md");
const secretsFile = () => join(ensureHome(), "secrets.md");

const CONFIG_BODY = `
# bayun config

Models used while sleeping. \`nap\` and \`sleep\` refer to a provider in \`providers\`.
\`key\` is the name of a secret: an environment variable first, then a key in \`secrets.md\`.
\`language\` (optional): language of recap, lore and dreams; by default the language the human writes in.
`;

const SECRETS_BODY = `
# bayun secrets

Mode 0600. Never committed, invisible to the sleep sandbox. Format: \`NAME: value\`.
`;

/** Read config, writing the default on first use. */
export function loadConfig(): BayunConfig {
  const file = configFile();
  if (!existsSync(file)) {
    writeFileSync(file, renderMd({ ...DEFAULT_CONFIG }, CONFIG_BODY));
    return structuredClone(DEFAULT_CONFIG);
  }
  const data = parseMd<Partial<BayunConfig>>(readFileSync(file, "utf8")).data;
  return {
    language: data.language,
    providers: { ...DEFAULT_CONFIG.providers, ...data.providers },
    nap: { ...DEFAULT_CONFIG.nap, ...data.nap },
    sleep: { ...DEFAULT_CONFIG.sleep, ...data.sleep },
    tick: { ...DEFAULT_CONFIG.tick, ...data.tick },
    ...(data.report ? { report: data.report } : {}),
  };
}

/** Set (or with `undefined` remove) one top-level key of config.md, keeping everything else as written. */
export function setConfigKey(key: string, value: unknown): void {
  loadConfig(); // writes the default file on first use
  const file = configFile();
  const { data, body } = parseMd<Record<string, unknown>>(readFileSync(file, "utf8"));
  if (value === undefined) delete data[key];
  else data[key] = value;
  writeFileSync(file, renderMd(data, body));
}

function readSecrets(): Record<string, string> {
  const file = secretsFile();
  if (!existsSync(file)) return {};
  return parseMd<Record<string, string>>(readFileSync(file, "utf8")).data ?? {};
}

export function getSecret(name: string): string | undefined {
  return process.env[name] || readSecrets()[name] || undefined;
}

/** Things that look like credentials: model output and secret names are checked against it. */
export const SECRET_RE =
  /(sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[abp]-[A-Za-z0-9-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;

/** A secret's name: an environment variable name such as DEEPSEEK_API_KEY. */
export const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]*$/;

export class SecretNameError extends Error {}

/**
 * Refuse a name that is not one, before anything is stored. The likely mistake is the key itself typed
 * where its name goes: then it already sits in the shell history and the process list, and saying so
 * is the useful part of the error.
 */
export function checkSecretName(name: string): void {
  if (SECRET_NAME_RE.test(name)) return;
  if (SECRET_RE.test(name) || (name.length >= 20 && !/\s/.test(name)))
    throw new SecretNameError(
      "this looks like the key itself, not its name. It is now in your shell history and may be in an agent's log: " +
        "revoke it and create a new one. Then run `bayun secret set DEEPSEEK_API_KEY` (the name) and paste the key at the prompt.",
    );
  throw new SecretNameError(`"${name}" is not a secret name: use an environment variable name such as DEEPSEEK_API_KEY`);
}

/** Store a secret in secrets.md (0600). */
export function setSecret(name: string, value: string): void {
  checkSecretName(name);
  const all = { ...readSecrets(), [name]: value };
  writeFileSync(secretsFile(), renderMd(all, SECRETS_BODY), { mode: 0o600 });
}

/** Names of API-key secrets the configured nap and sleep models need but cannot find. */
export function missingSecrets(): string[] {
  const c = loadConfig();
  const names = new Set([c.nap, c.sleep].map((m) => c.providers[m.provider]?.key).filter((k): k is string => !!k));
  return [...names].filter((n) => !getSecret(n));
}

/** The output-language rule given to the sleeping models. */
export function languageRule(): string {
  const lang = loadConfig().language;
  return lang ? `Write in ${lang}.` : "Write in the language the human uses in the sessions.";
}
