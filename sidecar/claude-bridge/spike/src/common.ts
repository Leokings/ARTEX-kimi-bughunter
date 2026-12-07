// Shared helpers for the spike scripts: clean child env, logging, CLI args,
// secret-scrubbing sample writer, async input queue.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SPIKE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const SAMPLES_DIR = join(SPIKE_DIR, "samples");

// ---------------------------------------------------------------- logging
const t0 = Date.now();
export function log(tag: string, ...rest: unknown[]): void {
  const s = ((Date.now() - t0) / 1000).toFixed(1).padStart(7);
  const iso = new Date().toISOString().slice(11, 19);
  const line = [`[${iso} +${s}s] ${tag}`, ...rest.map((r) => (typeof r === "string" ? r : JSON.stringify(r)))].join(" ");
  // Console output is scrubbed too: the CLI injects the account email into the
  // first user message, which some scripts print.
  console.log(line.replace(SECRET_VALUE, "<redacted>"));
}
export function elapsed(): number {
  return Date.now() - t0;
}

// ---------------------------------------------------------------- args
export function args(): Map<string, string> {
  const m = new Map<string, string>();
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i++) {
    const k = a[i];
    if (!k.startsWith("--")) continue;
    const eq = k.indexOf("=");
    if (eq > 0) m.set(k.slice(2, eq), k.slice(eq + 1));
    else if (i + 1 < a.length && !a[i + 1].startsWith("--")) m.set(k.slice(2), a[++i]);
    else m.set(k.slice(2), "true");
  }
  return m;
}

// ---------------------------------------------------------------- env
// Variables that a parent Claude Code session exports to its children. If this
// spike is launched from inside a Claude Code session they would leak into the
// SDK's child CLI and change its behaviour (entrypoint, attended flag, child
// session, messaging socket). A normal shell does not have them.
const PARENT_SESSION_MARKERS = /^(CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT|AI_AGENT|CLAUDE_CODE_(ENTRYPOINT|SESSION_ID|SESSION_ATTENDED|CHILD_[A-Z_]+|MESSAGING_[A-Z_]+|EXECPATH|STARTER_[A-Z_]+))$/;

export interface CleanEnv {
  env: Record<string, string | undefined>;
  removed: string[]; // names only, never values
  added: string[]; // names=values for non-secret overrides
}

/**
 * Child env for the SDK: process.env minus API-key style credentials (so the
 * CLI must fall back to the machine's subscription login or
 * CLAUDE_CODE_OAUTH_TOKEN), minus parent-session markers, plus overrides.
 */
export function cleanEnv(overrides: Record<string, string> = {}): CleanEnv {
  const env: Record<string, string | undefined> = { ...process.env };
  const removed: string[] = [];
  for (const k of Object.keys(env)) {
    if (k === "ANTHROPIC_API_KEY" || k === "ANTHROPIC_AUTH_TOKEN" || PARENT_SESSION_MARKERS.test(k)) {
      delete env[k];
      removed.push(k);
    }
  }
  // Explicitly set to undefined too (the SDK passes env as-is to spawn).
  env.ANTHROPIC_API_KEY = undefined;
  env.ANTHROPIC_AUTH_TOKEN = undefined;
  const added: string[] = [];
  for (const [k, v] of Object.entries(overrides)) {
    if (v === "") {
      delete env[k];
      continue;
    }
    env[k] = v;
    added.push(`${k}=${v}`);
  }
  return { env, removed, added };
}

/** cleanEnv(BRIDGE_ENV_DEFAULTS + --env overrides). */
export function bridgeEnv(a: Map<string, string>): CleanEnv {
  return cleanEnv({ ...BRIDGE_ENV_DEFAULTS, ...envOverridesFromArgs(a) });
}

/**
 * Env defaults for bridge sessions. A claude.ai login otherwise pulls the
 * account's claude.ai connectors (Gmail, Drive, ...) into the session even with
 * settingSources: [] (observed in 01-auth). Pass --env KEY= to drop one.
 */
export const BRIDGE_ENV_DEFAULTS: Record<string, string> = {
  ENABLE_CLAUDEAI_MCP_SERVERS: "false",
};

/** Parse repeated `--env KEY=VAL,KEY2=VAL2` style overrides. */
export function envOverridesFromArgs(a: Map<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  const raw = a.get("env");
  if (!raw || raw === "true") return out;
  for (const pair of raw.split(",")) {
    const i = pair.indexOf("=");
    if (i > 0) out[pair.slice(0, i)] = pair.slice(i + 1);
  }
  return out;
}

/** Empty working directory so no project CLAUDE.md / .claude/ is discovered. */
export function neutralCwd(): string {
  return mkdtempSync(join(tmpdir(), "artex-bridge-spike-"));
}

// ---------------------------------------------------------------- redaction
const SECRET_KEY = /(token|secret|password|authorization|cookie|api[-_]?key|credential|email|organization|org_?id|account|user_id|device_id)/i;
// Field names that contain a SECRET_KEY word but hold no secret.
const NOT_SECRET_KEY = /(source|_tokens|tokens$|_type|type$|count|^tool_use_id$|^toolUseId$)/i;
const SECRET_VALUE = /(sk-ant-[A-Za-z0-9_-]+|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,})/g;

export function scrub(v: unknown, keyHint = ""): unknown {
  if (typeof v === "string") {
    if (SECRET_KEY.test(keyHint) && !NOT_SECRET_KEY.test(keyHint)) return "<redacted>";
    return v.replace(SECRET_VALUE, "<redacted>");
  }
  if (Array.isArray(v)) return v.map((x) => scrub(x, keyHint));
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      // usage counters contain "token" in their name but are not secrets
      if (typeof x === "number" || typeof x === "boolean" || x === null) o[k] = x;
      else o[k] = scrub(x, k);
    }
    return o;
  }
  return v;
}

export function writeSample(name: string, data: unknown): string {
  mkdirSync(SAMPLES_DIR, { recursive: true });
  const p = join(SAMPLES_DIR, name.endsWith(".json") ? name : `${name}.json`);
  writeFileSync(p, JSON.stringify(scrub(data), null, 2) + "\n", "utf8");
  return p;
}

// ---------------------------------------------------------------- async queue
/** Minimal AsyncIterable used as the SDK's streaming-input prompt. */
export class AsyncQueue<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiters: ((r: IteratorResult<T>) => void)[] = [];
  private closed = false;
  push(item: T): void {
    if (this.closed) throw new Error("queue closed");
    const w = this.waiters.shift();
    if (w) w({ value: item, done: false });
    else this.items.push(item);
  }
  end(): void {
    this.closed = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined as never, done: true });
  }
  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item !== undefined) return Promise.resolve({ value: item, done: false });
        if (this.closed) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise((r) => this.waiters.push(r));
      },
    };
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") {
    const keys = Object.keys(v as object).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

export class Deferred<T> {
  promise: Promise<T>;
  resolve!: (v: T) => void;
  reject!: (e: unknown) => void;
  constructor() {
    this.promise = new Promise<T>((res, rej) => {
      this.resolve = res;
      this.reject = rej;
    });
  }
}
