// Q3: tool_use_id correlation + parallel tool calls.
//
//   npx tsx src/03-parallel.ts                    # both modes (readOnly=parallel, default=serial)
//   npx tsx src/03-parallel.ts --mode parallel
//   npx tsx src/03-parallel.ts --mode serial
//   npx tsx src/03-parallel.ts --mode parallel --force-fallback   # ignore _meta id, correlate by (name,args)
//
// The model is asked for 3 tool calls in ONE assistant message. All handlers
// that get invoked are parked; the host resolves in REVERSE block order with
// distinguishable results; we check every tool_result landed on its own call.
import { randomUUID } from "node:crypto";
import { args, bridgeEnv, log, neutralCwd, sleep, writeSample } from "./common.js";
import { ReentrantBridge, textResult, type AssembledMessage, type ToolCallRecord } from "./bridge.js";

const a = args();
const model = a.get("model") ?? "haiku";
const modes = (a.get("mode") ?? "both") === "both" ? ["parallel", "serial"] : [a.get("mode")!];
const forceFallback = a.get("force-fallback") === "true";
const holdMs = Number(a.get("hold-ms") ?? "4000");
const { env } = bridgeEnv(a);

const CITIES = ["Oslo", "Lima", "Hanoi"];

async function runMode(mode: string): Promise<{ pass: boolean; out: Record<string, unknown> }> {
  const nonce = randomUUID().slice(0, 6);
  const bridge = new ReentrantBridge({
    model,
    env,
    cwd: neutralCwd(),
    maxTurns: 4,
    preToolUseHook: true,
    forceFallbackCorrelation: forceFallback,
    verbose: true,
    systemPrompt:
      "You are a test agent inside an automated harness. When several independent lookups are needed, issue all of the tool calls together in a single response. Keep the final answer terse.",
    tools: [
      {
        name: "lookup_city",
        description: "Look up the internal code of one city. Independent per city; several cities can be looked up in parallel.",
        input_schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"], additionalProperties: false },
        readOnly: mode === "parallel",
      },
    ],
  });

  const invokeOrder: string[] = [];
  bridge.on("invoked", (r: ToolCallRecord) => invokeOrder.push(r.toolUseId ?? `?${r.seq}`));
  const settleOrder: string[] = [];
  bridge.on("settled", (r: ToolCallRecord) => settleOrder.push(`${r.toolUseId}:${r.outcome}`));

  bridge.start(
    `Look up the codes for ${CITIES.join(", ")} using lookup_city: issue all three calls at once in one response. ` +
      `Then answer with one line per city formatted CITY=CODE, using the codes exactly as returned.`,
  );

  const anomalies: string[] = [];
  let pass = false;
  const expected = new Map<string, string>(); // tool_use_id -> code we returned
  const resolveLog: { toolUseId: string; city: string; code: string; outcome: string; atMs: number }[] = [];
  let msg: AssembledMessage | undefined;
  let finalText = "";
  try {
    msg = await bridge.next<AssembledMessage>("assistant", (m) => m.stop_reason === "tool_use", 3 * 60_000);
    const blocks = msg.content.filter((b) => b.type === "tool_use");
    log(`[${mode}] assistant message ${msg.id} stop_reason=${msg.stop_reason} tool_use blocks:`, blocks.map((b) => ({ id: b.id, name: b.name, input: b.input })));
    if (blocks.length < 3) anomalies.push(`model issued ${blocks.length} tool_use blocks in the first message (wanted 3)`);

    await sleep(holdMs); // let every handler the CLI is going to start concurrently arrive
    const parkedNow = bridge.parkedIds();
    log(`[${mode}] after ${holdMs}ms: handlers invoked=${invokeOrder.length}, parked now=${parkedNow.length}`, parkedNow);

    // Resolve in reverse block order, 700ms apart, distinguishable payloads.
    for (const b of [...blocks].reverse()) {
      const city = String(b.input.city);
      const code = `${city.slice(0, 3).toUpperCase()}-${nonce}-${b.id.slice(-4)}`;
      expected.set(b.id, code);
      const outcome = bridge.resolveTool(b.id, textResult(code));
      resolveLog.push({ toolUseId: b.id, city, code, outcome, atMs: bridge.now() });
      log(`[${mode}] host resolve ${b.id} (${city}) -> ${code}: ${outcome}`);
      await sleep(700);
    }

    const r: any = await bridge.next("result", () => true, 3 * 60_000);
    finalText = r.result ?? "";
    log(`[${mode}] final`, { subtype: r.subtype, text: finalText });

    // 1) every tool_result the SDK reports carries the code we assigned to that id
    const landed: Record<string, string> = {};
    for (const m of bridge.rawMessages) {
      if (m.type !== "user" || !Array.isArray(m.message.content)) continue;
      for (const c of m.message.content as any[]) {
        if (c.type !== "tool_result") continue;
        const text = Array.isArray(c.content) ? c.content.map((x: any) => x.text ?? "").join("") : String(c.content);
        landed[c.tool_use_id] = text;
      }
    }
    for (const [id, code] of expected) {
      if (landed[id] !== code) anomalies.push(`tool_result for ${id} was ${JSON.stringify(landed[id])}, expected ${code}`);
    }
    // 2) final answer maps each city to its own code
    for (const b of blocks) {
      const city = String(b.input.city);
      const code = expected.get(b.id)!;
      if (!new RegExp(`${city}\\s*=\\s*${code}`, "i").test(finalText)) anomalies.push(`final text does not map ${city} -> ${code}`);
    }
    // 3) correlation cross-checks
    for (const c of bridge.calls) {
      const blk = blocks.find((b) => b.id === c.toolUseId);
      if (!blk) anomalies.push(`handler seq ${c.seq} correlated to ${c.toolUseId}, not a block of this message`);
      else if (blk.input.city !== (c.args as any).city) anomalies.push(`handler seq ${c.seq} args ${JSON.stringify(c.args)} != block ${blk.id} input ${JSON.stringify(blk.input)}`);
      if (c.metaToolUseId && blk && c.metaToolUseId !== blk.id) anomalies.push(`_meta id ${c.metaToolUseId} != block id ${blk.id}`);
      const hook = bridge.hookRecords.find((h) => h.tool_use_id === c.toolUseId);
      if (!hook) anomalies.push(`no PreToolUse hook record for ${c.toolUseId}`);
    }
    pass = anomalies.length === 0;
  } catch (e) {
    anomalies.push(`exception: ${(e as Error).message}`);
  } finally {
    bridge.close();
  }

  const out = {
    mode,
    forceFallback,
    pass,
    anomalies,
    assistantMessage: msg && { id: msg.id, stop_reason: msg.stop_reason, usage: msg.usage, toolUses: msg.content.filter((b) => b.type === "tool_use") },
    calls: bridge.calls,
    hookRecords: bridge.hookRecords,
    invokeOrder,
    resolveLog,
    settleOrder,
    finalText,
    // the SDK's per-block assistant frames for the same API message (shape reference)
    sdkAssistantFrames: bridge.rawMessages
      .filter((m) => m.type === "assistant")
      .map((m: any) => ({ message_id: m.message.id, stop_reason: m.message.stop_reason, content: m.message.content, usage: m.message.usage })),
    sdkToolResultMessages: bridge.rawMessages.filter((m) => m.type === "user"),
  };
  return { pass, out };
}

let allPass = true;
for (const mode of modes) {
  const { pass, out } = await runMode(mode);
  allPass &&= pass;
  const p = writeSample(`03-parallel-${mode}${forceFallback ? "-fallback" : ""}`, out);
  log(`[${mode}] ${pass ? "PASS" : "FAIL"}`, { anomalies: out.anomalies, invokeOrder: out.invokeOrder, settleOrder: out.settleOrder, wrote: p });
}
process.exit(allPass ? 0 : 1);
