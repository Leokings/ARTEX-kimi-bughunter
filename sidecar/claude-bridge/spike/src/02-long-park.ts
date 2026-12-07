// Q2: can an in-process MCP tool handler stay pending for a long time and then
// return, with the session continuing normally (incl. a follow-up user turn)?
//
//   npx tsx src/02-long-park.ts --minutes 12
//   npx tsx src/02-long-park.ts --minutes 0.5                       # quick smoke run
//   npx tsx src/02-long-park.ts --minutes 180 --server-timeout-ms 86400000
//   npx tsx src/02-long-park.ts --minutes 3 --env CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=0
//
// Defaults deliberately set NO timeout-related env var and NO per-server
// timeout, so the run shows what the out-of-the-box limits do. Exit code 0 = pass.
import { randomUUID } from "node:crypto";
import { args, bridgeEnv, log, neutralCwd, writeSample } from "./common.js";
import { brief, ReentrantBridge, textResult, type ToolCallRecord } from "./bridge.js";

const a = args();
const minutes = Number(a.get("minutes") ?? "12");
const model = a.get("model") ?? "haiku";
const serverTimeoutMs = a.has("server-timeout-ms") ? Number(a.get("server-timeout-ms")) : undefined;
const parkMs = Math.round(minutes * 60_000);
const nonce = randomUUID().slice(0, 8);
const { env, removed, added } = bridgeEnv(a);

log("config", { minutes, parkMs, model, serverTimeoutMs: serverTimeoutMs ?? "(unset)", envAdded: added, envRemovedCount: removed.length });

const bridge = new ReentrantBridge({
  model,
  env,
  cwd: neutralCwd(),
  serverTimeoutMs,
  maxTurns: 6,
  systemPrompt:
    "You are a test agent inside an automated harness. Follow the user's instructions exactly and keep replies to one short line.",
  tools: [
    {
      name: "request_approval",
      description: "Ask a human operator to approve an action. Blocks until the operator answers; may take hours.",
      input_schema: {
        type: "object",
        properties: { action: { type: "string", description: "What needs approval" } },
        required: ["action"],
        additionalProperties: false,
      },
    },
  ],
  stderr: (s) => {
    if (/error|timeout|abort/i.test(s)) log("cli.stderr", s.trim().slice(0, 400));
  },
});

const timeline: { atMs: number; what: string }[] = [];
let parkedRec: ToolCallRecord | undefined;
let anomalies: string[] = [];
bridge.on("sdk", (m) => {
  if (m.type === "stream_event") return; // too chatty for the timeline
  const what = brief(m);
  timeline.push({ atMs: bridge.now(), what });
  if (parkedRec && !parkedRec.settledAtMs) {
    log("WHILE-PARKED sdk message:", what);
    if (m.type === "user" && Array.isArray(m.message.content) && (m.message.content as any[]).some((b) => b.tool_use_id === parkedRec!.toolUseId))
      anomalies.push(`tool_result for parked ${parkedRec.toolUseId} delivered while handler still parked: ${JSON.stringify(m.message.content).slice(0, 400)}`);
  }
});
bridge.on("aborted", (r: ToolCallRecord) => anomalies.push(`handler aborted after ${(r.settledAtMs! - r.invokedAtMs) / 1000}s: ${r.abortReason}`));

bridge.start(`Call the request_approval tool once with action "deploy-spike". When it returns, reply with exactly the text it returned and nothing else.`);

let pass = false;
let finalText = "";
let followUpText = "";
const summary: Record<string, unknown> = {};
try {
  parkedRec = await bridge.next<ToolCallRecord>("parked", () => true, 5 * 60_000);
  log("PARKED", { toolUseId: parkedRec.toolUseId, via: parkedRec.correlation, args: parkedRec.args, willResolveInSec: parkMs / 1000 });
  const parkStart = Date.now();
  const hb = setInterval(() => {
    log(`heartbeat: parked ${((Date.now() - parkStart) / 60_000).toFixed(1)} min, still parked=${bridge.parkedIds().includes(parkedRec!.toolUseId!)}`);
  }, 60_000);
  await new Promise((r) => setTimeout(r, parkMs));
  clearInterval(hb);
  const how = bridge.resolveTool(parkedRec.toolUseId!, textResult(`APPROVED-${nonce}`));
  log("resolveTool ->", how, { parkedForSec: (Date.now() - parkStart) / 1000 });
  summary.resolveOutcome = how;

  const r1: any = await bridge.next("result", () => true, 5 * 60_000);
  finalText = r1.result ?? "";
  log("turn 1 result", { subtype: r1.subtype, stop_reason: r1.stop_reason, text: finalText, num_turns: r1.num_turns });

  // Follow-up user message into the SAME running session.
  bridge.send("Reply with exactly the word ALIVE.");
  const r2: any = await bridge.next("result", () => true, 5 * 60_000);
  followUpText = r2.result ?? "";
  log("turn 2 (follow-up) result", { subtype: r2.subtype, text: followUpText });

  const toolResultMsg = bridge.rawMessages.find(
    (m) => m.type === "user" && Array.isArray(m.message.content) && (m.message.content as any[]).some((b) => b.type === "tool_result" && b.tool_use_id === parkedRec!.toolUseId),
  );
  summary.toolResultAsSeenBySdk = toolResultMsg && (toolResultMsg as any).message.content;
  pass = how === "resolved-parked" && finalText.includes(`APPROVED-${nonce}`) && /ALIVE/.test(followUpText) && anomalies.length === 0;
} catch (e) {
  anomalies.push(`exception: ${(e as Error).message}`);
} finally {
  bridge.close();
}

const out = {
  pass,
  config: { minutes, parkMs, model, serverTimeoutMs: serverTimeoutMs ?? null, envAdded: added },
  parked: parkedRec,
  finalText,
  followUpText,
  anomalies,
  ...summary,
  timeline,
  results: bridge.results.map((r: any) => ({ subtype: r.subtype, stop_reason: r.stop_reason, num_turns: r.num_turns, duration_ms: r.duration_ms, usage: r.usage, modelUsage: r.modelUsage, total_cost_usd: r.total_cost_usd })),
};
const p = writeSample(`02-long-park-${String(minutes).replace(".", "_")}m`, out);
log(pass ? "PASS" : "FAIL", { anomalies, wrote: p });
process.exit(pass ? 0 : 1);
