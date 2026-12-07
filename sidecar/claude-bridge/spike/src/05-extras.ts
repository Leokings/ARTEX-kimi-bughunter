// Recorded facts beyond the four questions.
//
//   npx tsx src/05-extras.ts                    # all parts
//   npx tsx src/05-extras.ts --part stream      # partial-event shapes, usage, follow-up turn
//   npx tsx src/05-extras.ts --part interrupt   # interrupt() and close() while handlers are parked
//   npx tsx src/05-extras.ts --part connectors  # which MCP servers a subscription session loads (no model call)
//   npx tsx src/05-extras.ts --part sysprompt   # capture the real /v1/messages body via a local pass-through proxy
//
// The sysprompt part points ANTHROPIC_BASE_URL at a 127.0.0.1 proxy that
// forwards to https://api.anthropic.com. It records request BODIES and the
// names of request headers only; credential headers are never read or logged.
import { randomUUID } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { query, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { args, AsyncQueue, bridgeEnv, cleanEnv, log, neutralCwd, sleep, writeSample } from "./common.js";
import { brief, ReentrantBridge, textResult, type AssembledMessage, type ToolCallRecord } from "./bridge.js";

const a = args();
const model = a.get("model") ?? "haiku";
const part = a.get("part") ?? "all";
const results: Record<string, boolean> = {};

// ================================================================ stream
async function partStream(): Promise<void> {
  const { env } = bridgeEnv(a);
  const bridge = new ReentrantBridge({
    model,
    env,
    cwd: neutralCwd(),
    maxTurns: 4,
    // --thinking-display summarized|omitted; unset = CLI default (observed: empty thinking text + estimated_tokens)
    thinking: { type: "enabled", budgetTokens: 1024, ...(a.has("thinking-display") ? { display: a.get("thinking-display") as "summarized" | "omitted" } : {}) },
    systemPrompt: "You are a test agent inside an automated harness. Keep replies to one short sentence.",
    tools: [
      {
        name: "record_answer",
        description: "Record a numeric answer.",
        input_schema: { type: "object", properties: { answer: { type: "integer" }, note: { type: "string" } }, required: ["answer", "note"] },
      },
    ],
  });
  const examples: Record<string, unknown> = {};
  const sequence: string[] = [];
  bridge.on("sdk", (m: SDKMessage) => {
    const k = brief(m).replace(/ id=\S+/, "").replace(/\(toolu_\w+\)/g, "(id)");
    if (sequence.at(-1)?.startsWith(k + " x")) {
      const n = Number(sequence.at(-1)!.split(" x").pop()) + 1;
      sequence[sequence.length - 1] = `${k} x${n}`;
    } else sequence.push(`${k} x1`);
    if (!(k in examples)) examples[k] = m;
  });
  bridge.start("Work out 17*23 (think first), say one short sentence about it, then call record_answer with the result and a short note.");
  const rec = await bridge.next<ToolCallRecord>("parked", () => true, 3 * 60_000);
  await bridge.next<AssembledMessage>("assistant", (m) => m.stop_reason === "tool_use", 60_000).catch(() => undefined);
  bridge.resolveTool(rec.toolUseId!, textResult("recorded"));
  const r1: any = await bridge.next("result", () => true, 3 * 60_000);
  bridge.send("Now reply with exactly the word FOLLOWUP.");
  const r2: any = await bridge.next("result", () => true, 3 * 60_000);
  bridge.close();
  const kinds = new Set(sequence.map((s) => s.replace(/ x\d+$/, "")));
  const out = {
    sequence,
    deltaTypesSeen: [...kinds].filter((k) => k.includes("content_block_delta")),
    examples,
    assembled: bridge.assembled,
    sdkAssistantFrames: bridge.rawMessages
      .filter((m) => m.type === "assistant")
      .map((m: any) => ({ message_id: m.message.id, blocks: m.message.content.map((b: any) => b.type), stop_reason: m.message.stop_reason, usage: m.message.usage })),
    turn1Result: r1,
    turn2Result: r2,
  };
  writeSample(a.has("thinking-display") ? `05-stream-events-thinking-${a.get("thinking-display")}` : "05-stream-events", out);
  log("stream: delta types seen", out.deltaTypesSeen);
  log("stream: thinking text received (chars)", bridge.assembled.flatMap((m) => m.content).filter((b: any) => b.type === "thinking").map((b: any) => (b.thinking ?? "").length));
  log("stream: assembled messages", bridge.assembled.map((m) => ({ id: m.id, stop_reason: m.stop_reason, blocks: m.content.map((b) => b.type), usage: m.usage })));
  log("stream: result usage (turn 1)", { usage: r1.usage, modelUsage: r1.modelUsage, total_cost_usd: r1.total_cost_usd });
  log("stream: follow-up result", r2.result);
  results.stream = /FOLLOWUP/.test(r2.result ?? "") && out.deltaTypesSeen.length > 0;
}

// ================================================================ interrupt / close
async function partInterrupt(): Promise<void> {
  const { env } = bridgeEnv(a);
  const bridge = new ReentrantBridge({
    model,
    env,
    cwd: neutralCwd(),
    maxTurns: 6,
    systemPrompt: "You are a test agent inside an automated harness. When asked for several independent calls, issue them together in one response. Keep replies terse.",
    tools: [
      {
        name: "wait_for_operator",
        description: "Wait for a human operator to acknowledge a note.",
        input_schema: { type: "object", properties: { note: { type: "string" } }, required: ["note"] },
        readOnly: true,
      },
    ],
  });
  const log2: { atMs: number; what: string }[] = [];
  bridge.on("sdk", (m: SDKMessage) => {
    if (m.type !== "stream_event") log2.push({ atMs: bridge.now(), what: brief(m) });
  });
  const aborted: ToolCallRecord[] = [];
  bridge.on("aborted", (r: ToolCallRecord) => aborted.push({ ...r }));

  bridge.start('Call wait_for_operator twice in one response: once with note "a" and once with note "b". Then say DONE.');
  const p1 = await bridge.next<ToolCallRecord>("parked", () => true, 3 * 60_000);
  const p2 = await bridge.next<ToolCallRecord>("parked", (r) => r.toolUseId !== p1.toolUseId, 30_000).catch(() => undefined);
  log("interrupt: parked", bridge.parkedIds());
  const tInt = bridge.now();
  const receipt = await bridge.q.interrupt();
  log("interrupt: interrupt() resolved", { receipt, afterMs: bridge.now() - tInt });
  const rAfterInterrupt: any = await bridge.next("result", () => true, 60_000).catch((e) => ({ error: String(e) }));
  log("interrupt: result after interrupt", { subtype: rAfterInterrupt.subtype, is_error: rAfterInterrupt.is_error, stop_reason: rAfterInterrupt.stop_reason, terminal_reason: rAfterInterrupt.terminal_reason, errors: rAfterInterrupt.errors });
  await sleep(1500);
  log("interrupt: handlers aborted", aborted.map((r) => ({ id: r.toolUseId, reason: r.abortReason, parkedMs: r.settledAtMs! - r.invokedAtMs })));
  log("interrupt: still parked", bridge.parkedIds());
  const late = bridge.resolveTool(p1.toolUseId!, textResult("late result"));
  log("interrupt: late resolveTool after interrupt ->", late);
  const toolResultsAfter = bridge.rawMessages
    .filter((m) => m.type === "user" && Array.isArray(m.message.content))
    .flatMap((m: any) => m.message.content.filter((c: any) => c.type === "tool_result"));
  log("interrupt: tool_result blocks the SDK reported", toolResultsAfter);

  bridge.send("Reply with exactly AFTER-INTERRUPT.");
  const rNext: any = await bridge.next("result", () => true, 3 * 60_000);
  log("interrupt: next turn after interrupt", rNext.result);

  // close() while a handler is parked
  bridge.send('Call wait_for_operator once with note "c".');
  const p3 = await bridge.next<ToolCallRecord>("parked", (r) => (r.args as any)?.note === "c", 3 * 60_000);
  const tClose = bridge.now();
  bridge.close();
  let doneOutcome = "pending";
  await Promise.race([bridge.done.then(() => (doneOutcome = "resolved"), (e) => (doneOutcome = `rejected: ${String(e?.message ?? e).slice(0, 200)}`)), sleep(10_000)]);
  await sleep(500);
  const p3Aborted = aborted.find((r) => r.toolUseId === p3.toolUseId);
  log("close: query iterator", doneOutcome, { afterMs: bridge.now() - tClose, parkedHandlerAborted: !!p3Aborted, stillParked: bridge.parkedIds() });

  writeSample("05-interrupt", {
    parkedBeforeInterrupt: [p1, p2].filter(Boolean),
    interruptReceipt: receipt,
    resultAfterInterrupt: rAfterInterrupt,
    abortedHandlers: aborted,
    lateResolveOutcome: late,
    toolResultBlocks: toolResultsAfter,
    nextTurnText: rNext.result,
    close: { queryIterator: doneOutcome, parkedHandlerAborted: !!p3Aborted, stillParkedAfterClose: bridge.parkedIds() },
    timeline: log2,
  });
  results.interrupt = /AFTER-INTERRUPT/.test(rNext.result ?? "");
}

// ================================================================ connectors (no model call)
async function partConnectors(): Promise<void> {
  const variants: [string, Record<string, string>, boolean][] = [
    ["defaults (settingSources: [] only)", {}, false],
    ["strictMcpConfig: true", {}, true],
    ["ENABLE_CLAUDEAI_MCP_SERVERS=false", { ENABLE_CLAUDEAI_MCP_SERVERS: "false" }, false],
    ["both", { ENABLE_CLAUDEAI_MCP_SERVERS: "false" }, true],
  ];
  const out: Record<string, unknown> = {};
  for (const [label, envAdd, strict] of variants) {
    const { env } = cleanEnv(envAdd);
    const input = new AsyncQueue<any>(); // never pushed: no user turn, no model call
    const q = query({ prompt: input, options: { model, tools: [], settingSources: [], persistSession: false, strictMcpConfig: strict, cwd: neutralCwd(), env, systemPrompt: "x" } });
    const pump = (async () => {
      try {
        for await (const _ of q) void _;
      } catch {}
    })();
    try {
      await q.initializationResult();
      await sleep(1500);
      const st = await q.mcpServerStatus();
      out[label] = st.map((s: any) => ({ name: s.name, status: s.status, source: s.source, tools: s.tools?.length }));
    } catch (e) {
      out[label] = { error: String((e as Error).message) };
    } finally {
      input.end();
      q.close();
      await Promise.race([pump, sleep(3000)]);
    }
    log(`connectors: ${label}`, out[label]);
  }
  writeSample("05-connectors", out);
  results.connectors = true;
}

// ================================================================ sysprompt via proxy
async function partSysprompt(): Promise<void> {
  const captured: any[] = [];
  const SAFE_HEADERS = new Set(["anthropic-beta", "anthropic-version", "content-type", "user-agent", "x-app", "accept", "x-stainless-lang", "x-stainless-package-version", "x-stainless-runtime", "x-stainless-retry-count", "x-stainless-timeout"]);
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const entry: any = { method: req.method, path: req.url, headerNames: Object.keys(req.headers).sort(), safeHeaders: {} as Record<string, string> };
      for (const [k, v] of Object.entries(req.headers)) if (SAFE_HEADERS.has(k)) entry.safeHeaders[k] = String(v);
      try {
        entry.body = body.length ? JSON.parse(body.toString("utf8")) : null;
      } catch {
        entry.body = `<${body.length} bytes non-JSON>`;
      }
      captured.push(entry);
      const headers = { ...req.headers, host: "api.anthropic.com" };
      delete (headers as any)["accept-encoding"]; // keep the response readable for the client, no recompression games
      const up = https.request({ host: "api.anthropic.com", port: 443, method: req.method, path: req.url, headers }, (ur) => {
        entry.status = ur.statusCode;
        res.writeHead(ur.statusCode ?? 502, ur.headers);
        ur.pipe(res);
      });
      up.on("error", (e) => {
        entry.proxyError = String(e);
        res.writeHead(502).end();
      });
      up.end(body);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  log("sysprompt: proxy on", port);

  // --hardened: the options a production bridge would set to minimise CLI-side
  // injections; compare its capture with the default run.
  const hardened = a.get("hardened") === "true";
  const marker = `ARTEX-SYSTEM-PROMPT-${randomUUID().slice(0, 8)}`;
  const extraEnv = [`ANTHROPIC_BASE_URL=http://127.0.0.1:${port}`, ...(hardened ? ["ENABLE_TOOL_SEARCH=false"] : []), ...(a.get("env") ? [a.get("env")!] : [])];
  const { env } = bridgeEnv(new Map([...a, ["env", extraEnv.join(",")]]));
  const bridge = new ReentrantBridge({
    model,
    env,
    cwd: neutralCwd(),
    maxTurns: 3,
    systemPrompt: `${marker} You are a test agent. Keep replies to one word.`,
    tools: [{ name: "noop", description: "Does nothing.", input_schema: { type: "object", properties: { x: { type: "string" } } } }],
    extraOptions: hardened ? { verbatimPrompts: true, title: "artex-bridge" } : {},
  });
  bridge.start('Call noop once with x="1". After it returns, reply with exactly OK.');
  let r: any;
  try {
    const rec = await bridge.next<ToolCallRecord>("parked", () => true, 3 * 60_000);
    bridge.resolveTool(rec.toolUseId!, textResult("noop done"));
    r = await bridge.next("result", () => true, 3 * 60_000);
  } catch (e) {
    r = { error: String(e) };
  }
  bridge.close();
  server.close();
  const reminders = (b: any) =>
    (b?.messages ?? []).flatMap((m: any, mi: number) =>
      (Array.isArray(m.content) ? m.content : [{ type: "text", text: m.content }]).flatMap((c: any) => {
        const texts: string[] = c.type === "text" ? [c.text] : c.type === "tool_result" ? (Array.isArray(c.content) ? c.content.map((x: any) => x.text ?? "") : [String(c.content ?? "")]) : [];
        return texts.filter((t) => t && t.includes("<system-reminder>")).map((t) => ({ messageIndex: mi, role: m.role, inBlock: c.type, text: t }));
      }),
    );

  const msgCalls = captured.filter((c) => typeof c.path === "string" && c.path.startsWith("/v1/messages"));
  const summarize = (c: any) => {
    const b = c.body ?? {};
    const sys = Array.isArray(b.system) ? b.system : b.system ? [{ type: "text", text: b.system }] : [];
    return {
      path: c.path,
      status: c.status,
      model: b.model,
      max_tokens: b.max_tokens,
      thinking: b.thinking,
      systemBlocks: sys.map((s: any) => ({ text: s.text, cache_control: s.cache_control })),
      toolNames: (b.tools ?? []).map((t: any) => t.name ?? t.type),
      tools: b.tools,
      firstUserMessage: b.messages?.[0],
      messageCount: b.messages?.length,
      messages: b.messages,
      injectedSystemReminders: reminders(b),
      otherTopLevelKeys: Object.keys(b).filter((k) => !["model", "max_tokens", "system", "tools", "messages", "thinking", "metadata", "stream"].includes(k)),
      safeHeaders: c.safeHeaders,
      headerNames: c.headerNames,
    };
  };
  const out = {
    marker,
    hardened,
    hardenedSettings: hardened ? { verbatimPrompts: true, title: "artex-bridge", env: "ENABLE_TOOL_SEARCH=false" } : null,
    finalResult: r?.result ?? r,
    allRequests: captured.map((c) => ({ method: c.method, path: c.path, status: c.status, model: c.body?.model, firstSystemText: (Array.isArray(c.body?.system) ? c.body.system.map((s: any) => s.text).join(" | ") : "").slice(0, 160) })),
    messagesCalls: msgCalls.map(summarize),
  };
  writeSample(hardened ? "05-request-capture-hardened" : "05-request-capture", out);
  log("sysprompt: requests seen", out.allRequests);
  for (const s of out.messagesCalls) {
    log("sysprompt: /v1/messages system blocks", s.systemBlocks.map((b: any) => (b.text ?? "").slice(0, 200)));
    log("sysprompt: tools sent", s.toolNames, "messages", s.messageCount);
    log("sysprompt: injected <system-reminder> blocks", s.injectedSystemReminders.map((x: any) => ({ messageIndex: x.messageIndex, role: x.role, inBlock: x.inBlock, head: x.text.slice(0, 160) })));
  }
  results.sysprompt = msgCalls.length > 0;
}

const parts: [string, () => Promise<void>][] = [
  ["connectors", partConnectors],
  ["stream", partStream],
  ["interrupt", partInterrupt],
  ["sysprompt", partSysprompt],
];
for (const [name, fn] of parts) {
  if (part !== "all" && part !== name) continue;
  log(`=== part ${name}`);
  try {
    await fn();
  } catch (e) {
    log(`part ${name} threw`, String((e as Error)?.stack ?? e).slice(0, 800));
    results[name] = false;
  }
}
log("parts", results);
process.exit(Object.values(results).every(Boolean) ? 0 : 1);
