import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

const STRIP_EXACT = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_UNIX_SOCKET",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "ANTHROPIC_VERTEX_BASE_URL",
  "ANTHROPIC_FOUNDRY_BASE_URL",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "AWS_BEARER_TOKEN_BEDROCK",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "CLAUDE_AUTO_BACKGROUND_TASKS",
  "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
  "CLAUDE_CODE_REFUSAL_FALLBACK_CATCH_ALL",
  "MCP_TOOL_TIMEOUT",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
]);

const PARENT_SESSION_MARKERS =
  /^(CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT|AI_AGENT|CLAUDE_CODE_(ENTRYPOINT|SESSION_ID|REMOTE_SESSION_ID|SESSION_ATTENDED|CHILD_[A-Z_]+|MESSAGING_[A-Z_]+|EXECPATH|STARTER_[A-Z_]+))$/;

const HOST_PREFIX = /^ARTEX_/;

export const SDK_ENV_DEFAULTS: Readonly<Record<string, string>> = {
  ENABLE_CLAUDEAI_MCP_SERVERS: "false",
  ENABLE_TOOL_SEARCH: "false",
  DISABLE_AUTO_COMPACT: "1",
  CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "1",
  CLAUDE_CODE_DISABLE_REFUSAL_RETRY: "1",
};

export interface SessionEnvOptions {
  oauthToken: string;
  configDir: string;
  proxy?: string;
  maxOutputTokens?: number;
}

export function shouldStrip(name: string): boolean {
  return STRIP_EXACT.has(name) || PARENT_SESSION_MARKERS.test(name) || HOST_PREFIX.test(name);
}

export function oauthToken(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

export function sdkEnv(base: Readonly<Record<string, string | undefined>>, opts: SessionEnvOptions): Record<string, string | undefined> {
  const token = oauthToken(opts.oauthToken);
  if (!token) throw new Error("no oauth_token for the Claude Code CLI");
  if (!opts.configDir) throw new Error("no private config directory for the Claude Code CLI");
  const env: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined || shouldStrip(k)) continue;
    env[k] = v;
  }
  // Explicit undefined as well: the SDK hands env to spawn as-is.
  env.ANTHROPIC_API_KEY = undefined;
  env.ANTHROPIC_AUTH_TOKEN = undefined;
  Object.assign(env, SDK_ENV_DEFAULTS);
  env.CLAUDE_CODE_OAUTH_TOKEN = token;
  env.CLAUDE_CONFIG_DIR = opts.configDir;
  env.CLAUDE_SECURESTORAGE_CONFIG_DIR = opts.configDir;
  if (opts.proxy) {
    env.HTTPS_PROXY = opts.proxy;
    env.HTTP_PROXY = opts.proxy;
  }
  if (opts.maxOutputTokens && opts.maxOutputTokens > 0) {
    env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(Math.floor(opts.maxOutputTokens));
  }
  return env;
}

export function createConfigDir(root: string): string {
  const dir = mkdtempSync(join(root, "artex-claude-config-"));
  chmodSync(dir, 0o700);
  return dir;
}

export function removeConfigDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // left in the temp directory
  }
}
