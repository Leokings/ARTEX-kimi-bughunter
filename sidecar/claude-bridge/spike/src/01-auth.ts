// Q1: subscription auth.
//
//   npx tsx src/01-auth.ts                      # all scenarios
//   npx tsx src/01-auth.ts --only login         # just the real-login turn
//   npx tsx src/01-auth.ts --model haiku
//
// Scenarios (dummy values only; no real token is generated, read or printed):
//   login              ANTHROPIC_API_KEY/ANTHROPIC_AUTH_TOKEN removed -> machine login must be used
//   apikey-precedence  login present + ANTHROPIC_API_KEY=<dummy>      -> shows an API key would win over the login
//   container-nologin  CLAUDE_CONFIG_DIR=<empty dir>, no token          -> what a fresh headless container sees
//   container-dummy-oauth-token  same + CLAUDE_CODE_OAUTH_TOKEN=<dummy> -> proves the CLI reads that variable
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { AsyncQueue, args, cleanEnv, log, neutralCwd, scrub, writeSample } from "./common.js";

const a = args();
const model = a.get("model") ?? "haiku";
const only = a.get("only");

interface Outcome {
  scenario: string;
  envChanges: { removed: string[]; added: string[] };
  init?: { apiKeySource?: string; model?: string; tools?: string[]; mcp_servers?: unknown; claude_code_version?: string };
  account?: Record<string, unknown>;
  result?: { subtype: string; is_error: boolean; result?: string; errors?: string[]; api_error_status?: unknown; usage?: unknown };
  assistantError?: unknown;
  assistantText?: string;
  thrown?: string;
  stderrTail?: string[];
  ms: number;
}

async function runScenario(scenario: string, overrides: Record<string, string>): Promise<Outcome> {
  const { env, removed, added } = cleanEnv(overrides);
  const stderr: string[] = [];
  const out: Outcome = { scenario, envChanges: { removed, added: added.map((s) => s.replace(/=(.*)$/, (_, v) => (/TOKEN|KEY/.test(s) ? "=<dummy>" : `=${v}`))) }, ms: 0 };
  const t = Date.now();
  const input = new AsyncQueue<any>();
  input.push({ type: "user", message: { role: "user", content: "Reply with exactly the word PONG." }, parent_tool_use_id: null });
  const q = query({
    prompt: input,
    options: {
      model,
      systemPrompt: "You are a terse test responder.",
      tools: [],
      settingSources: [],
      persistSession: false,
      maxTurns: 1,
      cwd: neutralCwd(),
      env,
      stderr: (s) => stderr.push(s),
    },
  });
  const killer = setTimeout(() => {
    out.thrown = (out.thrown ?? "") + " [spike: scenario timed out after 120s, closing]";
    q.close();
  }, 120_000);
  try {
    let accountAsked = false;
    for await (const m of q as AsyncIterable<SDKMessage>) {
      if (m.type === "system" && (m as any).subtype === "init") {
        const i = m as any;
        out.init = { apiKeySource: i.apiKeySource, model: i.model, tools: i.tools, mcp_servers: i.mcp_servers, claude_code_version: i.claude_code_version };
        if (!accountAsked) {
          accountAsked = true;
          q.accountInfo()
            .then((acc) => {
              // keep only non-identifying fields
              out.account = { tokenSource: acc.tokenSource, apiKeySource: acc.apiKeySource, subscriptionType: acc.subscriptionType, hasEmail: !!acc.email, hasOrganization: !!acc.organization };
            })
            .catch((e) => (out.account = { error: String(e) }));
        }
      } else if (m.type === "assistant") {
        if (m.error) out.assistantError = m.error;
        const txt = (m.message.content as any[]).filter((b) => b.type === "text").map((b) => b.text).join("");
        if (txt) out.assistantText = (out.assistantText ?? "") + txt;
      } else if (m.type === "result") {
        const r = m as any;
        out.result = { subtype: r.subtype, is_error: r.is_error, result: r.result, errors: r.errors, api_error_status: r.api_error_status, usage: r.usage };
        input.end();
      }
    }
  } catch (e) {
    out.thrown = String((e as Error)?.message ?? e).slice(0, 600);
  } finally {
    clearTimeout(killer);
    q.close();
  }
  out.ms = Date.now() - t;
  out.stderrTail = stderr.join("").split(/\r?\n/).filter(Boolean).slice(-8);
  return scrub(out) as Outcome;
}

const scenarios: [string, () => Record<string, string>][] = [
  ["login", () => ({})],
  ["apikey-precedence", () => ({ ANTHROPIC_API_KEY: "sk-ant-api03-SPIKE-DUMMY-NOT-A-KEY" })],
  ["container-nologin", () => ({ CLAUDE_CONFIG_DIR: mkdtempSync(join(tmpdir(), "artex-spike-cfg-")) })],
  [
    "container-dummy-oauth-token",
    () => ({ CLAUDE_CONFIG_DIR: mkdtempSync(join(tmpdir(), "artex-spike-cfg-")), CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-SPIKE-DUMMY-NOT-A-TOKEN" }),
  ],
];

const outcomes: Outcome[] = [];
for (const [name, mk] of scenarios) {
  if (only && only !== name) continue;
  log(`scenario ${name} ...`);
  const o = await runScenario(name, mk());
  outcomes.push(o);
  log(`scenario ${name} ->`, {
    apiKeySource: o.init?.apiKeySource,
    account: o.account,
    result: o.result ? { subtype: o.result.subtype, is_error: o.result.is_error, result: o.result.result?.slice(0, 200), errors: o.result.errors, api_error_status: o.result.api_error_status } : undefined,
    assistantError: o.assistantError,
    assistantText: o.assistantText?.slice(0, 200),
    thrown: o.thrown,
    ms: o.ms,
  });
}
const p = writeSample(only ? `01-auth-${only}` : "01-auth", { model, outcomes });
log("wrote", p);
