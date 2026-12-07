// How the MCP tool-call wall-clock limit behaves for an in-process server.
//
//   npx tsx src/06-timeouts.ts                           # default suite (below)
//   npx tsx src/06-timeouts.ts --variant short-server    # one variant
//   npx tsx src/06-timeouts.ts --server-timeout-ms 5000 --park-ms 15000   # ad hoc
//
// Variants:
//   short-server     per-server timeout 5 s, host answers after 15 s -> what the model and handler see
//   max-int-server   per-server timeout 2^31-1 ms (~24.8 days), park 20 s -> must succeed
//   overflow-server  per-server timeout 3e9 ms (> 2^31-1), park 20 s -> does a timer overflow fire early?
//   overflow-env     MCP_TOOL_TIMEOUT=3000000000, park 20 s     -> same question via the env var
import { args, bridgeEnv, log, neutralCwd, writeSample } from "./common.js";
import { brief, ReentrantBridge, textResult, type ToolCallRecord } from "./bridge.js";

const a = args();
const model = a.get("model") ?? "haiku";

interface Variant {
  name: string;
  serverTimeoutMs?: number;
  env?: string;
  parkMs: number;
}
const SUITE: Variant[] = [
  { name: "short-server", serverTimeoutMs: 5_000, parkMs: 15_000 },
  { name: "max-int-server", serverTimeoutMs: 2_147_483_647, parkMs: 20_000 },
  { name: "overflow-server", serverTimeoutMs: 3_000_000_000, parkMs: 20_000 },
  { name: "overflow-env", env: "MCP_TOOL_TIMEOUT=3000000000", parkMs: 20_000 },
];

let variants: Variant[];
if (a.has("server-timeout-ms") || a.has("park-ms")) {
  variants = [{ name: "adhoc", serverTimeoutMs: a.has("server-timeout-ms") ? Number(a.get("server-timeout-ms")) : undefined, env: a.get("env"), parkMs: Number(a.get("park-ms") ?? "15000") }];
} else {
  variants = SUITE.filter((v) => !a.has("variant") || v.name === a.get("variant"));
}

const all: unknown[] = [];
for (const v of variants) {
  const envArgs = new Map(a);
  if (v.env) envArgs.set("env", v.env);
  else envArgs.delete("env");
  const { env, added } = bridgeEnv(envArgs);
  const bridge = new ReentrantBridge({
    model,
    env,
    cwd: neutralCwd(),
    maxTurns: 3,
    serverTimeoutMs: v.serverTimeoutMs,
    systemPrompt: "You are a test agent inside an automated harness. Call the tool once only. If the tool fails, do not retry; reply with ERROR: followed by the error text.",
    tools: [{ name: "slow_job", description: "Runs a slow job.", input_schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } }],
  });
  let aborted: ToolCallRecord | undefined;
  bridge.on("aborted", (r: ToolCallRecord) => (aborted = { ...r }));
  const trace: { atMs: number; what: string }[] = [];
  bridge.on("sdk", (m: any) => {
    if (m.type === "stream_event" || m.type === "tool_progress") return;
    const what = brief(m);
    trace.push({ atMs: bridge.now(), what });
    if (a.get("trace") === "true") log(`[${v.name}] sdk`, what);
  });
  bridge.start('Call slow_job once with id "j1". When it returns, reply with exactly the text it returned.');
  const out: Record<string, unknown> = { variant: v, envAdded: added };
  try {
    const rec = await bridge.next<ToolCallRecord>("parked", () => true, 3 * 60_000);
    const nResultsAtPark = bridge.results.length;
    const t = Date.now();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, v.parkMs);
      bridge.once("aborted", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    out.abortedAfterMs = aborted ? aborted.settledAtMs! - aborted.invokedAtMs : null;
    out.abortReason = aborted?.abortReason ?? null;
    if (aborted) await new Promise((r) => setTimeout(r, Math.max(0, v.parkMs - (Date.now() - t))));
    out.resolveOutcome = bridge.resolveTool(rec.toolUseId!, textResult("JOB-OK"));
    // After a CLI-side timeout the turn can finish while we are still sleeping
    // out parkMs, so take an already-arrived result before waiting for one.
    const r: any = bridge.results[nResultsAtPark] ?? (await bridge.next("result", () => true, 3 * 60_000));
    out.resultArrivedAtMs = bridge.now();
    out.finalText = r.result;
    // Session still usable after a timeout?
    bridge.send("Reply with exactly PROBE.");
    const r2: any = await bridge.next("result", () => true, 60_000).catch(() => undefined);
    out.followUpText = r2?.result ?? "no result within 60s";
    out.toolResultSeenBySdk = bridge.rawMessages
      .filter((m) => m.type === "user" && Array.isArray(m.message.content))
      .flatMap((m: any) => m.message.content.filter((c: any) => c.type === "tool_result"));
    out.callsHandled = bridge.calls.length;
  } catch (e) {
    out.error = String((e as Error).message);
  } finally {
    bridge.close();
  }
  out.trace = trace;
  log(`[${v.name}]`, { followUpText: out.followUpText, abortedAfterMs: out.abortedAfterMs, abortReason: out.abortReason, resolveOutcome: out.resolveOutcome, finalText: String(out.finalText ?? "").slice(0, 300), toolResult: JSON.stringify(out.toolResultSeenBySdk ?? "").slice(0, 400), error: out.error });
  all.push(out);
}
writeSample(a.has("variant") ? `06-timeouts-${a.get("variant")}` : "06-timeouts", all);
