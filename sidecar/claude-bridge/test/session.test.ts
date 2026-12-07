import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { after, describe, it } from "node:test";
import { BUILTIN_TOOL_NAMES, LEGACY_TOOL_NAME_ALIASES, type McpSdkServerConfigWithInstance, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { sdkEnv } from "../src/env.js";
import { scrub } from "../src/errors.js";
import { CLI_BUILTIN_TOOLS, ToolNameMap } from "../src/names.js";
import type { HostTool } from "../src/protocol.js";
import { rateLimitInfo, SERVER_TIMEOUT_MS } from "../src/session.js";
import {
  assistantError,
  disposeAll,
  Harness,
  messageEnd,
  messageStart,
  rateLimitEvent,
  resultMsg,
  se,
  textBlock,
  textTurn,
  tick,
  toolArgs,
  toolResultFrame,
  toolStart,
} from "./fake.js";

const LOOKUP: HostTool = {
  name: "lookup_city",
  description: "Look up a city code.",
  input_schema: { type: "object", properties: { city: { type: "string", enum: ["Oslo", "Lima"] } }, required: ["city"], additionalProperties: false },
};

after(disposeAll);

function openCmd(session: string, turn: string, tools: HostTool[] = [LOOKUP], text = "hello") {
  return { type: "open", session, turn, options: { model: "haiku", system: "SYSTEM", tools, effort: "low", max_output_tokens: 4096 }, prompt: [{ type: "text", text }] };
}

describe("open and plain text turn", () => {
  it("forwards the stream in order and reports the turn on message_stop", async () => {
    const h = new Harness();
    await h.send(openCmd("s1", "t1", []));
    const q = await h.query();
    await q.waitPrompts(1);
    assert.deepEqual(q.prompts[0].message.content, [{ type: "text", text: "hello" }]);
    q.emit(...textTurn("msg_1", "Hi there"), resultMsg());
    const done = await h.waitEvent("turn_done");
    assert.equal(done.turn, "t1");
    assert.equal(done.stop_reason, "end_turn");
    assert.deepEqual(done.tool_use_ids, []);
    const types = h.streamEvents("t1").map((e) => e.type);
    assert.deepEqual(types, ["message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
    // The trailing result of a finished turn ends nothing.
    await tick(20);
    assert.equal(h.events.filter((e) => e.type === "turn_error" || e.type === "session_closed").length, 0);
  });

  it("starts the SDK with the hardened options", async () => {
    const h = new Harness({ ANTHROPIC_API_KEY: "sk-ant-api03-not-real", CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "x", PATH: "/bin", HTTPS_PROXY: "http://inherited:1", ARTEX_SECRET_KEY: "k" });
    await h.send(openCmd("s1", "t1", [LOOKUP]));
    const q = await h.query();
    const o = q.options;
    assert.deepEqual(o.tools, []);
    assert.deepEqual(o.settingSources, []);
    assert.equal(o.strictMcpConfig, true);
    assert.equal(o.persistSession, false);
    assert.equal(o.verbatimPrompts, true);
    assert.equal(o.includePartialMessages, true);
    assert.equal(o.title, "artex-bridge");
    assert.equal(o.permissionMode, "dontAsk");
    assert.equal(o.model, "haiku");
    assert.equal(o.effort, "low");
    assert.equal(o.systemPrompt, "SYSTEM");
    assert.deepEqual(o.allowedTools, ["mcp__artex__lookup_city"]);
    assert.ok(o.disallowedTools?.includes("Bash") && o.disallowedTools.includes("WebFetch") && o.disallowedTools.includes("Task"));
    assert.ok(!o.disallowedTools?.some((t) => t.startsWith("mcp__")), "host tools are never denied");
    const server = o.mcpServers?.artex as McpSdkServerConfigWithInstance;
    assert.equal(server.type, "sdk");
    assert.equal(server.timeout, SERVER_TIMEOUT_MS);
    assert.ok(o.cwd && existsSync(o.cwd) && readdirSync(o.cwd).length === 0, "cwd is a fresh empty directory");
    const env = o.env!;
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.equal(env.CLAUDECODE, undefined);
    assert.equal(env.CLAUDE_CODE_SESSION_ID, undefined);
    assert.equal(env.HTTPS_PROXY, undefined);
    assert.equal(env.ARTEX_SECRET_KEY, undefined);
    assert.equal(env.PATH, "/bin");
    assert.equal(env.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
    assert.equal(env.ENABLE_TOOL_SEARCH, "false");
    assert.equal(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, "4096");
    assert.equal(env.CLAUDE_AUTO_BACKGROUND_TASKS, undefined);
    // closing removes the working directory
    await h.send({ type: "close", session: "s1" });
    await h.waitEvent("session_closed");
    assert.equal(existsSync(o.cwd!), false);
    assert.equal(q.closed, true);
  });

  it("registers no MCP server for a tool-less session", async () => {
    const h = new Harness();
    await h.send(openCmd("s1", "t1", []));
    const q = await h.query();
    assert.equal(q.options.mcpServers, undefined);
  });

  it("serves host schemas byte-identical under their raw names", async () => {
    const h = new Harness();
    await h.send(openCmd("s1", "t1", [LOOKUP]));
    const q = await h.query();
    const c = await q.mcp();
    const listed = await c.listTools();
    assert.equal(listed.tools.length, 1);
    assert.equal(listed.tools[0].name, "lookup_city");
    assert.equal(JSON.stringify(listed.tools[0].inputSchema), JSON.stringify(LOOKUP.input_schema));
  });
});

describe("tool calls", () => {
  it("parks a handler invoked before message_stop until the host answers", async () => {
    const h = new Harness();
    await h.send(openCmd("s1", "t1"));
    const q = await h.query();
    q.emit(messageStart("msg_1"), toolStart(0, "toolu_A", "mcp__artex__lookup_city"), ...toolArgs(0, { city: "Oslo" }));
    await h.waitEvent("stream", (e) => e.event.type === "content_block_stop");
    // The CLI invokes the handler as soon as the block is complete, before message_stop.
    let settled = false;
    const call = q.callTool("lookup_city", { city: "Oslo" }, "toolu_A").then((r) => {
      settled = true;
      return r;
    });
    await tick(30);
    assert.equal(h.events.some((e) => e.type === "turn_done"), false, "not reported on handler invocation");
    q.emit(...messageEnd("tool_use"));
    const done = await h.waitEvent("turn_done");
    assert.equal(done.stop_reason, "tool_use");
    assert.deepEqual(done.tool_use_ids, ["toolu_A"]);
    assert.equal(settled, false, "handler stays parked while the host executes the tool");
    // The forwarded tool_use block carries the host name.
    const start = h.streamEvents("t1").find((e) => e.type === "content_block_start") as { content_block: { name: string } };
    assert.equal(start.content_block.name, "lookup_city");

    await h.send({ type: "continue", session: "s1", turn: "t2", tool_results: [{ tool_use_id: "toolu_A", content: [{ type: "text", text: "OSL-1" }] }] });
    const r = await call;
    assert.deepEqual(r.content, [{ type: "text", text: "OSL-1" }]);
    assert.equal(r.isError, undefined);
    // The CLI echoes the result it sent and calls the model again.
    q.emit(toolResultFrame("toolu_A", "OSL-1"), ...textTurn("msg_2", "Oslo is OSL-1"), resultMsg());
    const done2 = await h.waitEvent("turn_done", (e) => e.turn === "t2");
    assert.equal(done2.stop_reason, "end_turn");
    assert.equal(h.events.some((e) => e.type === "session_closed"), false);
  });

  it("returns pre-resolved results to handlers the CLI invokes one at a time", async () => {
    const h = new Harness();
    await h.send(openCmd("s1", "t1"));
    const q = await h.query();
    q.emit(
      messageStart("msg_1"),
      toolStart(0, "toolu_A", "mcp__artex__lookup_city"),
      ...toolArgs(0, { city: "Oslo" }),
      toolStart(1, "toolu_B", "mcp__artex__lookup_city"),
      ...toolArgs(1, { city: "Lima" }),
    );
    await h.waitEvent("stream", (e) => e.event.type === "content_block_stop" && e.event.index === 1);
    // Serial invocation: only the first handler runs before message_stop.
    const first = q.callTool("lookup_city", { city: "Oslo" }, "toolu_A");
    q.emit(...messageEnd("tool_use"));
    const done = await h.waitEvent("turn_done");
    assert.deepEqual(done.tool_use_ids, ["toolu_A", "toolu_B"]);
    // The host answers both (in reverse order), plus a reminder the harness injected.
    await h.send({
      type: "continue",
      session: "s1",
      turn: "t2",
      tool_results: [
        { tool_use_id: "toolu_B", content: [{ type: "text", text: "LIM-2" }] },
        { tool_use_id: "toolu_A", content: [{ type: "text", text: "OSL-1" }], is_error: false },
      ],
      prompt: [{ type: "text", text: "<reminder>todo</reminder>" }],
    });
    assert.deepEqual((await first).content, [{ type: "text", text: "OSL-1" }]);
    // The second handler fires only now and must get its stored result at once.
    const t0 = Date.now();
    const second = await q.callTool("lookup_city", { city: "Lima" }, "toolu_B");
    assert.ok(Date.now() - t0 < 500);
    assert.deepEqual(second.content, [
      { type: "text", text: "LIM-2" },
      { type: "text", text: "<reminder>todo</reminder>" },
    ]);
    q.emit(toolResultFrame("toolu_A", "OSL-1"), toolResultFrame("toolu_B", "LIM-2"), ...textTurn("msg_2", "done"));
    await h.waitEvent("turn_done", (e) => e.turn === "t2");
    assert.equal(h.events.some((e) => e.type === "session_closed"), false);
  });

  it("correlates by name and arguments when the CLI sends no tool_use_id", async () => {
    const h = new Harness();
    await h.send(openCmd("s1", "t1"));
    const q = await h.query();
    q.emit(messageStart("msg_1"), toolStart(0, "toolu_A", "mcp__artex__lookup_city"), ...toolArgs(0, { city: "Lima" }), ...messageEnd("tool_use"));
    await h.waitEvent("turn_done");
    const call = q.callTool("lookup_city", { city: "Lima" });
    await h.send({ type: "continue", session: "s1", turn: "t2", tool_results: [{ tool_use_id: "toolu_A", content: [{ type: "text", text: "LIM-9" }] }] });
    assert.deepEqual((await call).content, [{ type: "text", text: "LIM-9" }]);
  });

  it("rejects tool results that do not match the pending calls", async () => {
    const h = new Harness();
    await h.send(openCmd("s1", "t1"));
    const q = await h.query();
    q.emit(messageStart("msg_1"), toolStart(0, "toolu_A", "mcp__artex__lookup_city"), ...toolArgs(0, { city: "Lima" }), ...messageEnd("tool_use"));
    await h.waitEvent("turn_done");
    await h.send({ type: "continue", session: "s1", turn: "t2", tool_results: [{ tool_use_id: "toolu_X", content: [] }] });
    const err = await h.waitEvent("turn_error");
    assert.equal(err.turn, "t2");
    assert.equal(err.error.kind, "bad_request");
    await h.waitEvent("session_closed");
  });
});

describe("desync detection", () => {
  it("tears down when the model starts a turn the host did not ask for", async () => {
    const h = new Harness();
    await h.send(openCmd("s1", "t1"));
    const q = await h.query();
    q.emit(...textTurn("msg_1", "hi"));
    await h.waitEvent("turn_done");
    q.emit(messageStart("msg_2"));
    const closed = await h.waitEvent("session_closed");
    assert.match(closed.reason, /desync/);
    assert.equal(q.closed, true);
    // A late continue for the dead session is answered, not ignored.
    await h.send({ type: "continue", session: "s1", turn: "t2", prompt: [{ type: "text", text: "next" }] });
    const err = await h.waitEvent("turn_error", (e) => e.turn === "t2");
    assert.equal(err.error.kind, "session_ended");
  });

  it("tears down when the CLI reports a tool result the host never supplied", async () => {
    const h = new Harness();
    await h.send(openCmd("s1", "t1"));
    const q = await h.query();
    q.emit(messageStart("msg_1"), toolStart(0, "toolu_A", "mcp__artex__lookup_city"), ...toolArgs(0, { city: "Oslo" }), ...messageEnd("tool_use"));
    await h.waitEvent("turn_done");
    q.emit(toolResultFrame("toolu_A", "MCP server \"artex\" tool \"lookup_city\" timed out after 5s"));
    const closed = await h.waitEvent("session_closed");
    assert.match(closed.reason, /desync/);
  });

  it("tears down when the CLI abandons a parked call (its tool timeout)", async () => {
    const h = new Harness();
    await h.send(openCmd("s1", "t1"));
    const q = await h.query();
    q.emit(messageStart("msg_1"), toolStart(0, "toolu_A", "mcp__artex__lookup_city"), ...toolArgs(0, { city: "Oslo" }), ...messageEnd("tool_use"));
    await h.waitEvent("turn_done");
    const ctl = new AbortController();
    const call = q.callTool("lookup_city", { city: "Oslo" }, "toolu_A", ctl).catch((e) => e);
    await tick(30);
    ctl.abort(new Error("Request timed out"));
    await call;
    const closed = await h.waitEvent("session_closed");
    assert.match(closed.reason, /desync/);
  });

  it("fails the turn when a response restarts mid-stream", async () => {
    const h = new Harness();
    await h.send(openCmd("s1", "t1"));
    const q = await h.query();
    q.emit(messageStart("msg_1"), ...textBlock(0, "partial"), messageStart("msg_1b"));
    const err = await h.waitEvent("turn_error");
    assert.equal(err.error.kind, "stream_restarted");
    await h.waitEvent("session_closed");
  });

  it("ignores the late result of a finished turn after the next prompt was sent", async () => {
    const h = new Harness();
    await h.send(openCmd("s1", "t1"));
    const q = await h.query();
    q.emit(...textTurn("msg_1", "first"));
    await h.waitEvent("turn_done");
    await h.send({ type: "continue", session: "s1", turn: "t2", prompt: [{ type: "text", text: "second" }] });
    await q.waitPrompts(2);
    q.emit(resultMsg()); // result of the first CLI turn, overtaken by our prompt
    q.emit(...textTurn("msg_2", "second answer"), resultMsg());
    const done = await h.waitEvent("turn_done", (e) => e.turn === "t2");
    assert.equal(done.stop_reason, "end_turn");
    assert.equal(h.events.some((e) => e.type === "turn_error"), false);
  });
});

describe("foreign tool calls", () => {
  it("desyncs at once on a tool_use that is not a host tool, without forwarding it", async () => {
    const h = new Harness();
    await h.send(openCmd("s1", "t1"));
    const q = await h.query();
    q.emit(messageStart("msg_1"), toolStart(0, "toolu_X", "Bash"));
    const err = await h.waitEvent("turn_error");
    assert.equal(err.error.kind, "desync");
    assert.match(err.error.message, /Bash/);
    await h.waitEvent("session_closed");
    assert.equal(q.closed, true);
    assert.ok(!h.streamEvents("t1").some((e) => e.type === "content_block_start"), "the foreign block never reaches the host");
  });

  it("desyncs on an unregistered name under the artex prefix", async () => {
    const h = new Harness();
    await h.send(openCmd("s1", "t1"));
    const q = await h.query();
    q.emit(messageStart("msg_1"), toolStart(0, "toolu_X", "mcp__artex__not_offered"));
    assert.equal((await h.waitEvent("turn_error")).error.kind, "desync");
  });

  it("desyncs on a server-side tool block", async () => {
    const h = new Harness();
    await h.send(openCmd("s1", "t1"));
    const q = await h.query();
    q.emit(messageStart("msg_1"), se({ type: "content_block_start", index: 0, content_block: { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: {} } }));
    const err = await h.waitEvent("turn_error");
    assert.equal(err.error.kind, "desync");
    assert.match(err.error.message, /server_tool_use web_search/);
  });

  it("denies every built-in tool the pinned SDK knows, legacy names included", () => {
    for (const name of [...BUILTIN_TOOL_NAMES, ...Object.keys(LEGACY_TOOL_NAME_ALIASES)]) {
      assert.ok(CLI_BUILTIN_TOOLS.includes(name), `CLI_BUILTIN_TOOLS lacks ${name}: an SDK upgrade added a tool`);
    }
  });

  it("reports the tools and model the CLI session got", async () => {
    const h = new Harness();
    await h.send(openCmd("s1", "t1"));
    const q = await h.query();
    q.emit({ type: "system", subtype: "init", tools: ["mcp__artex__lookup_city", "Bash"], model: "claude-opus-5-5", session_id: "x", uuid: "u" } as unknown as SDKMessage);
    const init = await h.waitEvent("session_init");
    assert.deepEqual(init.tools, ["mcp__artex__lookup_city", "Bash"]);
    assert.equal(init.model, "claude-opus-5-5");
    assert.ok(h.logs.some((l) => l.includes("not host tools") && l.includes("Bash")));
  });
});

describe("refusals", () => {
  const refusalDelta = (stopDetails: Record<string, unknown> | null) =>
    se({ type: "message_delta", delta: { stop_reason: "refusal", stop_sequence: null, stop_details: stopDetails }, usage: { output_tokens: 3 } });
  const system = (subtype: string, extra: Record<string, unknown>) => ({ type: "system", subtype, session_id: "x", uuid: `u-${subtype}`, ...extra }) as unknown as SDKMessage;

  it("fails a refused turn as refusal, once, without forwarding the refused stop", async () => {
    const h = new Harness();
    await h.send(openCmd("s1", "t1"));
    const q = await h.query();
    q.emit(
      messageStart("msg_1"),
      ...textBlock(0, "Sure, here is"),
      refusalDelta({ type: "refusal", category: "cyber", explanation: "Flagged by a safeguard; contact owner@example.com" }),
      se({ type: "message_stop" }),
      // Every later signal of the same refusal: none may report it again.
      system("model_refusal_no_fallback", { original_model: "claude-opus-5-5", request_id: null, api_refusal_category: "cyber", content: "" }),
      assistantError("unknown", "refused", { message: { id: "msg_err", type: "message", role: "assistant", model: "<synthetic>", content: [], stop_reason: "refusal", usage: {} } }),
      resultMsg({ is_error: true, subtype: "error_during_execution", result: "refused" }),
    );
    const err = await h.waitEvent("turn_error");
    assert.equal(err.turn, "t1");
    assert.equal(err.error.kind, "refusal");
    assert.equal(err.error.category, "cyber");
    assert.equal(err.error.status, undefined, "a refusal has no HTTP status");
    assert.match(err.error.message, /category cyber/);
    assert.ok(!err.error.message.includes("Flagged"), "the explanation stays out of the message");
    await h.waitEvent("session_closed");
    await tick(30);
    assert.equal(h.events.filter((e) => e.type === "turn_error").length, 1);
    assert.equal(h.events.some((e) => e.type === "turn_done"), false);
    const types = h.streamEvents("t1").map((e) => e.type);
    assert.deepEqual(types, ["message_start", "content_block_start", "content_block_delta", "content_block_stop"], "the refused message_delta and message_stop are not forwarded");
    assert.equal(q.closed, true);
    assert.ok(h.logs.some((l) => l.includes("refused") && l.includes("Flagged") && !l.includes("owner@example.com")), "the explanation is logged, scrubbed");
  });

  it("reports a refusal that only the CLI's no-fallback notice signals", async () => {
    const h = new Harness();
    await h.send(openCmd("s1", "t1"));
    const q = await h.query();
    q.emit(messageStart("msg_1"), system("model_refusal_no_fallback", { original_model: "claude-opus-5-5", request_id: null, api_refusal_category: "bio", content: "" }), ...messageEnd("end_turn"));
    const err = await h.waitEvent("turn_error");
    assert.equal(err.error.kind, "refusal");
    assert.equal(err.error.category, "bio");
    await h.waitEvent("session_closed");
    await tick(20);
    assert.equal(h.events.some((e) => e.type === "turn_done"), false);
  });

  it("reports a refusal that arrives only as the CLI's error frame, and drops a malformed category", async () => {
    const h = new Harness();
    await h.send(openCmd("s1", "t1"));
    const q = await h.query();
    q.emit(assistantError("unknown", "", { message: { id: "msg_err", type: "message", role: "assistant", model: "<synthetic>", content: [], stop_reason: "refusal", stop_details: { category: "cyber; rm -rf /" }, usage: {} } }));
    const err = await h.waitEvent("turn_error");
    assert.equal(err.error.kind, "refusal");
    assert.equal(err.error.category, undefined);
  });

  it("treats the CLI's own refusal fallback as a desync", async () => {
    const h = new Harness();
    await h.send(openCmd("s1", "t1"));
    const q = await h.query();
    q.emit(messageStart("msg_1"), ...textBlock(0, "par"), system("model_refusal_fallback", { trigger: "refusal", direction: "retry", scope: "session", original_model: "claude-opus-5-5", fallback_model: "claude-opus-4-8", request_id: null, content: "" }));
    const err = await h.waitEvent("turn_error");
    assert.equal(err.error.kind, "desync");
    assert.match(err.error.message, /model_refusal_fallback claude-opus-5-5 -> claude-opus-4-8/);
    await h.waitEvent("session_closed");

    // The same notice while the session is idle closes it too.
    await h.send(openCmd("s2", "t2"));
    const q2 = await h.query(1);
    q2.emit(...textTurn("msg_2", "hi"));
    await h.waitEvent("turn_done", (e) => e.session === "s2");
    q2.emit(system("model_refusal_fallback", { trigger: "refusal", direction: "retry", original_model: "a", fallback_model: "b", request_id: null, content: "" }));
    const closed = await h.waitEvent("session_closed", (e) => e.session === "s2");
    assert.match(closed.reason, /desync/);
  });

  it("switches the CLI's own refusal fallback and refusal retry off", async () => {
    const h = new Harness({ CLAUDE_CODE_REFUSAL_FALLBACK_CATCH_ALL: "1", CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "0", PATH: "/bin" });
    await h.send(openCmd("s1", "t1"));
    const o = (await h.query()).options;
    assert.equal(o.env?.CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK, "1");
    assert.equal(o.env?.CLAUDE_CODE_DISABLE_REFUSAL_RETRY, "1");
    assert.equal(o.env?.CLAUDE_CODE_REFUSAL_FALLBACK_CATCH_ALL, undefined);
    assert.equal(o.fallbackModel, undefined);
    assert.deepEqual(o.settings, { switchModelsOnFlag: false });
  });
});

describe("subscription rate-limit state", () => {
  it("forwards each rate_limit_event to the host with the declared fields only", async () => {
    const h = new Harness();
    await h.send(openCmd("s1", "t1"));
    const q = await h.query();
    q.emit(rateLimitEvent({ status: "allowed_warning", resetsAt: 1796528400, rateLimitType: "seven_day", utilization: 0.93, surpassedThreshold: 0.9, isUsingOverage: false, unifiedWindows: { secret: 1 }, overageStatus: "allowed" }));
    const ev = await h.waitEvent("rate_limit");
    assert.equal(ev.session, "s1");
    assert.equal(ev.turn, "t1");
    assert.deepEqual(ev.info, { status: "allowed_warning", resets_at: 1796528400, rate_limit_type: "seven_day", utilization: 0.93, surpassed_threshold: 0.9, is_using_overage: false, overage_status: "allowed" });
    // The turn itself is not affected.
    q.emit(...textTurn("msg_1", "still answering"), resultMsg());
    await h.waitEvent("turn_done");
  });

  it("drops malformed rate-limit info", () => {
    assert.equal(rateLimitInfo(undefined), undefined);
    assert.equal(rateLimitInfo({ resetsAt: 1 }), undefined);
    assert.deepEqual(rateLimitInfo({ status: "rejected", resetsAt: "soon", utilization: Number.NaN, isUsingOverage: "yes" }), { status: "rejected" });
  });
});

describe("interrupt and process exit", () => {
  it("interrupts a running turn and aborts its parked handler", async () => {
    const h = new Harness();
    await h.send(openCmd("s1", "t1"));
    const q = await h.query();
    q.emit(messageStart("msg_1"), toolStart(0, "toolu_A", "mcp__artex__lookup_city"), ...toolArgs(0, { city: "Oslo" }));
    await h.waitEvent("stream", (e) => e.event.type === "content_block_stop");
    const call = q.callTool("lookup_city", { city: "Oslo" }, "toolu_A").catch((e) => e);
    await tick(30);
    await h.send({ type: "interrupt", session: "s1" });
    const err = await h.waitEvent("turn_error");
    assert.equal(err.turn, "t1");
    assert.equal(err.error.kind, "interrupted");
    const closed = await h.waitEvent("session_closed");
    assert.equal(closed.reason, "interrupted");
    assert.equal(q.interrupts, 1);
    assert.equal(q.closed, true);
    await call; // settled (aborted) rather than parked forever
    assert.equal(h.bridge.sessions.size, 0);
  });

  it("fails the running turn when the CLI process exits", async () => {
    const h = new Harness();
    await h.send(openCmd("s1", "t1"));
    const q = await h.query();
    q.emit(messageStart("msg_1"), ...textBlock(0, "par"));
    await h.waitEvent("stream", (e) => e.event.type === "content_block_stop");
    q.exit();
    const err = await h.waitEvent("turn_error");
    assert.equal(err.error.kind, "session_ended");
    await h.waitEvent("session_closed");
  });

  it("shutdown closes every session", async () => {
    const h = new Harness();
    await h.send(openCmd("s1", "t1"));
    await h.send(openCmd("s2", "t2"));
    await h.send({ type: "shutdown" });
    assert.equal(h.events.filter((e) => e.type === "session_closed").length, 2);
    assert.equal(h.bridge.sessions.size, 0);
  });
});

describe("tool-name prefix mapping", () => {
  it("strips the MCP prefix and undoes the CLI's name normalization", async () => {
    const dotted: HostTool = { name: "kb.search", description: "d", input_schema: { type: "object", properties: {} } };
    const map = new ToolNameMap([dotted.name, "plain"]);
    assert.equal(map.modelName("kb.search"), "mcp__artex__kb_search");
    assert.equal(map.hostName("mcp__artex__kb_search"), "kb.search");
    assert.equal(map.hostName("mcp__artex__plain"), "plain");
    assert.equal(map.hostName("mcp__artex__unregistered"), "unregistered");

    const h = new Harness();
    await h.send(openCmd("s1", "t1", [dotted]));
    const q = await h.query();
    assert.deepEqual(q.options.allowedTools, ["mcp__artex__kb_search"]);
    q.emit(messageStart("msg_1"), toolStart(0, "toolu_A", "mcp__artex__kb_search"), ...toolArgs(0, {}), ...messageEnd("tool_use"));
    await h.waitEvent("turn_done");
    const start = h.streamEvents("t1").find((e) => e.type === "content_block_start") as { content_block: { name: string } };
    assert.equal(start.content_block.name, "kb.search");
    assert.ok(!JSON.stringify(h.events).includes("mcp__artex__"));
  });

  it("refuses tool sets whose names collide after normalization", async () => {
    const h = new Harness();
    await h.send(openCmd("s1", "t1", [{ ...LOOKUP, name: "a.b" }, { ...LOOKUP, name: "a_b" }]));
    const err = await h.waitEvent("turn_error");
    assert.equal(err.error.kind, "bad_request");
  });
});

describe("error classification", () => {
  it("reports an exhausted subscription window as quota_exhausted (402)", async () => {
    const h = new Harness();
    await h.send(openCmd("s1", "t1"));
    const q = await h.query();
    q.emit(
      rateLimitEvent({ status: "rejected", resetsAt: 1796528400, rateLimitType: "five_hour" }),
      assistantError("rate_limit", "You've hit your session limit · resets 5pm (owner@example.com)"),
      resultMsg({ is_error: true, result: "You've hit your session limit", api_error_status: 429 }),
    );
    const err = await h.waitEvent("turn_error");
    assert.equal(err.error.kind, "quota_exhausted");
    assert.equal(err.error.status, 402);
    assert.equal(err.error.resets_at, 1796528400);
    assert.equal(err.error.limit_type, "five_hour");
    assert.ok(!err.error.message.includes("owner@example.com"));
  });

  it("keeps an ordinary rate limit transient (429)", async () => {
    const h = new Harness();
    await h.send(openCmd("s1", "t1"));
    const q = await h.query();
    q.emit(rateLimitEvent({ status: "allowed", rateLimitType: "five_hour" }), assistantError("rate_limit", "API Error: 429 rate_limit_error: Number of requests has exceeded your rate limit"));
    const err = await h.waitEvent("turn_error");
    assert.equal(err.error.kind, "rate_limited");
    assert.equal(err.error.status, 429);
  });

  it("maps login failures to auth (401) and long prompts to 413", async () => {
    const h = new Harness();
    await h.send(openCmd("s1", "t1"));
    (await h.query(0)).emit(assistantError("authentication_failed", "Not logged in · Please run /login"));
    assert.equal((await h.waitEvent("turn_error", (e) => e.session === "s1")).error.status, 401);
    await h.send(openCmd("s2", "t2"));
    (await h.query(1)).emit(assistantError("invalid_request", "Prompt is too long"));
    const e2 = await h.waitEvent("turn_error", (e) => e.session === "s2");
    assert.equal(e2.error.kind, "prompt_too_long");
    assert.equal(e2.error.status, 413);
  });

  it("scrubs credentials from messages", () => {
    const s = scrub("token sk-ant-oat01-AAAAAAAAAAAAAAAA and Bearer abcdefghijklmnop for a@b.io eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig");
    assert.ok(!/sk-ant-oat01|abcdefghijklmnop|a@b\.io|eyJhbGci/.test(s), s);
  });

  it("sdkEnv strips every credential and endpoint override", () => {
    const env = sdkEnv({ ANTHROPIC_BASE_URL: "https://evil", ANTHROPIC_AUTH_TOKEN: "t", CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_OAUTH_TOKEN: "keep", HOME: "/h" }, { proxy: "http://p:3128" });
    assert.equal(env.ANTHROPIC_BASE_URL, undefined);
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
    assert.equal(env.CLAUDE_CODE_USE_BEDROCK, undefined);
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, "keep");
    assert.equal(env.HTTPS_PROXY, "http://p:3128");
    assert.equal(env.HOME, "/h");
  });
});
