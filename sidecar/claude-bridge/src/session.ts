import { mkdtempSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { AccountInfo, McpSdkServerConfigWithInstance, ModelInfo, Options, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { oauthToken, sdkEnv } from "./env.js";
import { bridgeError, classifyAssistantError, classifyText, refusalError, scrub, type RateLimitState } from "./errors.js";
import { CLI_BUILTIN_TOOLS, MODEL_PREFIX, SERVER_NAME, ToolNameMap } from "./names.js";
import type { BridgeError, BridgeEvent, RateLimitInfo, SessionOptions, TextBlock, ToolResult } from "./protocol.js";
import { AsyncQueue, canonicalJson, sleep } from "./util.js";

export const TOOL_USE_ID_META = "claudecode/toolUseId";
export const SERVER_TIMEOUT_MS = 2_147_483_647;
export const SESSION_TITLE = "artex-bridge";

export interface QueryLike extends AsyncIterable<SDKMessage> {
  interrupt(): Promise<unknown>;
  close(): void;
  supportedModels(): Promise<ModelInfo[]>;
  accountInfo(): Promise<AccountInfo>;
}

export type QueryFn = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => QueryLike;

export interface SessionDeps {
  queryFn: QueryFn;
  emit: (ev: BridgeEvent) => void;
  log: (msg: string, fields?: Record<string, unknown>) => void;
  baseEnv: Readonly<Record<string, string | undefined>>;
  tmpRoot: string;
  configDir: string;
  onClosed: (s: Session) => void;
  correlateWaitMs?: number;
  interruptWaitMs?: number;
}

type State = "active" | "idle" | "closed";

interface ToolBlock {
  id: string;
  name: string;
  json: string;
}

interface CurrentMessage {
  id: string;
  stopped: boolean;
  stopReason: string | null;
  toolUseIds: string[];
  blocks: Map<number, ToolBlock>;
}

interface Parked {
  resolve: (r: CallToolResult) => void;
}

export class Session {
  private state: State = "active";
  private turn: string | undefined;
  private q: QueryLike | undefined;
  private readonly input = new AsyncQueue<SDKUserMessage>();
  private readonly names: ToolNameMap;
  private readonly cwd: string;
  private closing = false;

  private cur: CurrentMessage | undefined;
  private readonly seenMessageIds = new Set<string>();
  private expected: string[] = [];
  private readonly parked = new Map<string, Parked>();
  private readonly ready = new Map<string, CallToolResult>();
  private readonly delivered = new Set<string>();
  private unbound: ToolBlock[] = [];
  private blockWaiters: (() => void)[] = [];
  private rateLimit: RateLimitState | undefined;
  private promptsPushed = 0;
  private resultsSeen = 0;

  constructor(
    readonly id: string,
    private readonly opts: SessionOptions,
    private readonly deps: SessionDeps,
  ) {
    this.names = new ToolNameMap(opts.tools.map((t) => t.name));
    this.cwd = mkdtempSync(join(deps.tmpRoot, "artex-claude-bridge-"));
  }

  get isClosed(): boolean {
    return this.state === "closed";
  }

  start(turn: string, prompt: TextBlock[]): void {
    this.turn = turn;
    this.state = "active";
    if (this.names.collisions.length > 0) {
      this.failTurn(bridgeError("bad_request", `tool names collide after MCP normalization: ${this.names.collisions.join(", ")}`));
      return;
    }
    if (prompt.length === 0) {
      this.failTurn(bridgeError("bad_request", "open needs a non-empty prompt"));
      return;
    }
    try {
      this.pushPrompt(prompt);
      this.q = this.deps.queryFn({ prompt: this.input, options: this.buildOptions() });
    } catch (e) {
      this.failTurn(classifyText(String((e as Error)?.message ?? e)));
      return;
    }
    void this.pump(this.q);
  }

  continueTurn(turn: string, toolResults: ToolResult[] | undefined, prompt: TextBlock[] | undefined): void {
    if (this.state !== "idle") {
      this.deps.emit({ type: "turn_error", session: this.id, turn, error: bridgeError("bad_request", `session is ${this.state}`) });
      if (this.state !== "closed") this.close("protocol misuse");
      return;
    }
    this.turn = turn;
    this.state = "active";
    const results = toolResults ?? [];
    const extra = (prompt ?? []).filter((b) => b.type === "text");
    if (this.expected.length > 0) {
      const want = [...this.expected].sort().join(",");
      const got = results.map((r) => r.tool_use_id).sort().join(",");
      if (want !== got) {
        this.failTurn(bridgeError("bad_request", `tool results do not match the pending calls (want ${want}, got ${got || "none"})`));
        return;
      }
      const lastId = this.expected[this.expected.length - 1];
      this.expected = [];
      for (const r of results) {
        const content: TextBlock[] = [...(r.content ?? [])];
        if (r.tool_use_id === lastId) content.push(...extra);
        this.settle(r.tool_use_id, { content: content.map((b) => ({ type: "text" as const, text: b.text })), ...(r.is_error ? { isError: true } : {}) });
      }
      return;
    }
    if (results.length > 0) {
      this.failTurn(bridgeError("bad_request", "tool results sent but no tool call is pending"));
      return;
    }
    if (extra.length === 0) {
      this.failTurn(bridgeError("bad_request", "continue needs tool results or a prompt"));
      return;
    }
    try {
      this.pushPrompt(extra);
    } catch {
      this.failTurn(bridgeError("session_ended", "session input is closed"));
    }
  }

  private pushPrompt(blocks: TextBlock[]): void {
    this.input.push(userMessage(blocks));
    this.promptsPushed++;
  }

  async interrupt(): Promise<void> {
    if (this.state === "closed") return;
    this.closing = true;
    if (this.state === "active" && this.turn !== undefined) {
      this.deps.emit({ type: "turn_error", session: this.id, turn: this.turn, error: bridgeError("interrupted", "interrupted by the host") });
      this.turn = undefined;
    }
    if (this.q) {
      await Promise.race([this.q.interrupt().catch(() => undefined), sleep(this.deps.interruptWaitMs ?? 3000)]);
    }
    this.close("interrupted");
  }

  close(reason: string): void {
    if (this.state === "closed") return;
    this.state = "closed";
    this.closing = true;
    for (const p of this.parked.values()) p.resolve({ content: [{ type: "text", text: "session closed" }], isError: true });
    this.parked.clear();
    this.ready.clear();
    for (const w of this.blockWaiters.splice(0)) w();
    this.input.end();
    try {
      this.q?.close();
    } catch {
      // already gone
    }
    try {
      rmSync(this.cwd, { recursive: true, force: true });
    } catch {
      // EBUSY on Windows while the CLI still holds it: retry in the background.
      void rm(this.cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined);
    }
    this.deps.emit({ type: "session_closed", session: this.id, reason });
    this.deps.onClosed(this);
  }

  private buildOptions(): Options {
    const o = this.opts;
    const thinking = o.thinking
      ? o.thinking.type === "enabled"
        ? { type: "enabled" as const, ...(o.thinking.budget_tokens ? { budgetTokens: o.thinking.budget_tokens } : {}), ...(o.thinking.display ? { display: o.thinking.display } : {}) }
        : o.thinking
      : undefined;
    const allowed = new Set<string>();
    for (const t of o.tools) allowed.add(this.names.modelName(t.name));
    return {
      ...(o.model ? { model: o.model } : {}),
      ...(o.system ? { systemPrompt: o.system } : {}),
      tools: [],
      disallowedTools: [...CLI_BUILTIN_TOOLS],
      ...(o.tools.length > 0 ? { mcpServers: { [SERVER_NAME]: this.buildServer() } } : {}),
      allowedTools: [...allowed],
      permissionMode: "dontAsk",
      includePartialMessages: true,
      settingSources: [],
      strictMcpConfig: true,
      persistSession: false,
      verbatimPrompts: true,
      title: SESSION_TITLE,
      settings: { switchModelsOnFlag: false },
      cwd: this.cwd,
      env: sdkEnv(this.deps.baseEnv, { oauthToken: oauthToken(o.oauth_token), configDir: this.deps.configDir, proxy: o.proxy, maxOutputTokens: o.max_output_tokens }),
      ...(thinking ? { thinking } : {}),
      ...(o.effort ? { effort: o.effort } : {}),
      stderr: (s: string) => {
        const line = scrub(s);
        if (line) this.deps.log("cli stderr", { session: this.id, line });
      },
    };
  }

  private buildServer(): McpSdkServerConfigWithInstance {
    // No capabilities in the constructor: McpServer's own handlers would reject raw JSON Schema.
    const mcp = new McpServer({ name: SERVER_NAME, version: "1.0.0" });
    mcp.server.registerCapabilities({ tools: {} });
    mcp.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: this.opts.tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: (t.input_schema && typeof t.input_schema === "object" && "type" in t.input_schema
          ? t.input_schema
          : { type: "object", ...(t.input_schema ?? {}) }) as { type: "object"; [k: string]: unknown },
        _meta: { "anthropic/alwaysLoad": true },
      })),
    }));
    mcp.server.setRequestHandler(CallToolRequestSchema, (req, extra) => this.onToolCall(req.params, extra));
    return { type: "sdk", name: SERVER_NAME, instance: mcp, timeout: SERVER_TIMEOUT_MS };
  }

  private async pump(q: QueryLike): Promise<void> {
    try {
      for await (const m of q) {
        if (this.state === "closed") break;
        if (this.closing) continue;
        this.onMessage(m);
      }
      if (this.state !== "closed" && !this.closing) this.ended("the Claude Code process ended");
    } catch (e) {
      if (this.state !== "closed" && !this.closing) this.ended(String((e as Error)?.message ?? e));
    }
  }

  private ended(why: string): void {
    if (this.state === "active" && this.turn !== undefined) {
      const err = classifyText(why);
      this.failTurn(err.kind === "unknown" ? bridgeError("session_ended", why) : err);
      return;
    }
    this.close(`ended: ${scrub(why)}`);
  }

  private onMessage(m: SDKMessage): void {
    switch (m.type) {
      case "stream_event":
        if ((m as { parent_tool_use_id?: string | null }).parent_tool_use_id) return;
        this.onStreamEvent(m.event as unknown as Record<string, any>);
        return;
      case "assistant": {
        if (m.parent_tool_use_id) return;
        const frame = m as typeof m & { apiError?: string; api_error?: string };
        const msg = m.message as unknown as { stop_reason?: unknown; stop_details?: { category?: unknown; explanation?: unknown } | null } | undefined;
        if (msg?.stop_reason === "refusal") {
          this.refused(msg.stop_details?.category, msg.stop_details?.explanation, "assistant frame");
          return;
        }
        if (m.error) {
          const text = textOf(m.message?.content);
          const err = classifyAssistantError(m.error, text, this.rateLimit, frame.apiError ?? frame.api_error);
          if (this.state === "active") this.failTurn(err);
          else this.desync(`API error outside a host turn (${err.kind})`);
          return;
        }
        const id = m.message?.id;
        if (id && !this.seenMessageIds.has(id)) {
          if (this.state === "active") this.failTurn(bridgeError("unstreamed", "response arrived without stream events"));
          else this.desync("response outside a host turn");
        }
        return;
      }
      case "user": {
        if (m.parent_tool_use_id) return;
        const content = m.message?.content;
        if (!Array.isArray(content)) return;
        for (const b of content as { type?: string; tool_use_id?: string }[]) {
          if (b?.type === "tool_result" && b.tool_use_id && !this.delivered.has(b.tool_use_id)) {
            this.desync(`the CLI produced a result for ${b.tool_use_id} that the host did not supply`);
            return;
          }
        }
        return;
      }
      case "result": {
        this.resultsSeen++;
        // An earlier CLI turn's result can arrive after the next host turn opened.
        if (this.state !== "active" || this.resultsSeen < this.promptsPushed) return;
        const r = m as { is_error?: boolean; subtype?: string; result?: string; errors?: string[]; api_error_status?: number | null };
        const text = [r.result, ...(r.errors ?? [])].filter(Boolean).join("; ") || r.subtype || "turn failed";
        if (r.is_error || r.subtype !== "success") this.failTurn(classifyText(text, r.api_error_status ?? undefined, this.rateLimit));
        else this.failTurn(bridgeError("unknown", "the turn ended without a model response"));
        return;
      }
      case "rate_limit_event": {
        const info = rateLimitInfo((m as { rate_limit_info?: unknown }).rate_limit_info);
        if (info) {
          this.rateLimit = { status: info.status, resetsAt: info.resets_at, rateLimitType: info.rate_limit_type };
          if (info.status !== "allowed" || info.is_using_overage || info.overage_in_use) this.deps.log("rate limit", { session: this.id, ...info });
          this.deps.emit({ type: "rate_limit", session: this.id, ...(this.turn !== undefined ? { turn: this.turn } : {}), info });
        }
        return;
      }
      case "system": {
        const sub = (m as { subtype?: string }).subtype;
        if (sub === "compact_boundary") this.deps.log("the CLI compacted the session history", { session: this.id });
        if (sub === "init") this.onInit(m as { tools?: unknown; model?: unknown });
        if (sub === "model_refusal_fallback") {
          const f = m as { original_model?: unknown; fallback_model?: unknown };
          this.desync(`the CLI switched models after a refusal on its own (model_refusal_fallback ${scrub(String(f.original_model ?? "?"))} -> ${scrub(String(f.fallback_model ?? "?"))})`);
        }
        if (sub === "model_refusal_no_fallback") {
          const r = m as { api_refusal_category?: unknown; api_refusal_explanation?: unknown };
          this.refused(r.api_refusal_category, r.api_refusal_explanation, "model_refusal_no_fallback");
        }
        return;
      }
      default:
        return;
    }
  }

  private onStreamEvent(ev: Record<string, any>): void {
    switch (ev?.type) {
      case "message_start": {
        if (this.state !== "active") {
          this.desync("the model started a turn the host did not ask for");
          return;
        }
        if (this.cur && !this.cur.stopped) {
          this.failTurn(bridgeError("stream_restarted", "the response restarted before it finished"));
          return;
        }
        const id = String(ev.message?.id ?? "");
        if (id) this.seenMessageIds.add(id);
        this.cur = { id, stopped: false, stopReason: null, toolUseIds: [], blocks: new Map() };
        this.unbound = [];
        this.forward(ev);
        return;
      }
      case "content_block_start": {
        if (!this.cur || this.state !== "active") return;
        const cb = ev.content_block;
        const blockType = String(cb?.type ?? "");
        if (blockType.endsWith("tool_use")) {
          // Any other tool would run outside ARTEX's sandbox and approvals.
          const name = String(cb?.name ?? "");
          if (blockType !== "tool_use" || !this.names.has(name)) {
            this.desync(`the model called ${blockType} ${scrub(name) || "(unnamed)"}, which is not one of this session's host tools`);
            return;
          }
          const host = this.names.hostName(name);
          this.cur.toolUseIds.push(String(cb.id));
          this.cur.blocks.set(Number(ev.index), { id: String(cb.id), name: host, json: "" });
          this.forward({ ...ev, content_block: { ...cb, name: host } });
          return;
        }
        this.forward(ev);
        return;
      }
      case "content_block_delta": {
        if (!this.cur || this.state !== "active") return;
        if (ev.delta?.type === "input_json_delta") {
          const b = this.cur.blocks.get(Number(ev.index));
          if (b) b.json += String(ev.delta.partial_json ?? "");
        }
        this.forward(ev);
        return;
      }
      case "content_block_stop": {
        if (!this.cur || this.state !== "active") return;
        const b = this.cur.blocks.get(Number(ev.index));
        if (b) {
          this.unbound.push(b);
          for (const w of this.blockWaiters.splice(0)) w();
        }
        this.forward(ev);
        return;
      }
      case "message_delta": {
        if (!this.cur || this.state !== "active") return;
        if (ev.delta?.stop_reason === "refusal") {
          const details = ev.delta?.stop_details ?? ev.stop_details;
          this.refused(details?.category, details?.explanation, "stream");
          return;
        }
        this.cur.stopReason = ev.delta?.stop_reason ?? this.cur.stopReason;
        this.forward(ev);
        return;
      }
      case "message_stop": {
        if (!this.cur || this.state !== "active") return;
        this.forward(ev);
        this.cur.stopped = true;
        const turn = this.turn!;
        this.expected = [...this.cur.toolUseIds];
        this.state = "idle";
        this.turn = undefined;
        this.deps.emit({ type: "turn_done", session: this.id, turn, stop_reason: this.cur.stopReason, tool_use_ids: [...this.cur.toolUseIds] });
        return;
      }
      default:
        return;
    }
  }

  private forward(event: Record<string, unknown>): void {
    if (this.turn === undefined) return;
    this.deps.emit({ type: "stream", session: this.id, turn: this.turn, event });
  }

  private onInit(m: { tools?: unknown; model?: unknown }): void {
    const tools = Array.isArray(m.tools) ? m.tools.filter((t): t is string => typeof t === "string") : [];
    const foreign = tools.filter((t) => !t.startsWith(MODEL_PREFIX));
    if (foreign.length > 0) this.deps.log("the CLI offers tools that are not host tools", { session: this.id, tools: foreign });
    this.deps.emit({ type: "session_init", session: this.id, tools, ...(typeof m.model === "string" ? { model: m.model } : {}) });
  }

  private async onToolCall(
    params: { name: string; arguments?: Record<string, unknown>; _meta?: Record<string, unknown> },
    extra: { signal: AbortSignal; _meta?: Record<string, unknown> },
  ): Promise<CallToolResult> {
    if (this.state === "closed") return errorResult("session closed");
    const metaId = pickString(params._meta?.[TOOL_USE_ID_META]) ?? pickString(extra._meta?.[TOOL_USE_ID_META]);
    let id = metaId;
    if (id) {
      this.unbound = this.unbound.filter((b) => b.id !== id);
    } else {
      id = await this.correlate(params.name, params.arguments ?? {});
    }
    if (this.isClosed) return errorResult("session closed");
    if (!id) {
      this.desync(`cannot tell which tool call ${params.name} belongs to`);
      return errorResult("bridge error: cannot correlate this call");
    }
    const known = this.cur?.toolUseIds.includes(id) ?? false;
    if (!known) {
      this.desync(`the CLI ran tool call ${id}, which the host never saw`);
      return errorResult("bridge error: unknown tool call");
    }
    const early = this.ready.get(id);
    if (early) {
      this.ready.delete(id);
      this.delivered.add(id);
      return early;
    }
    const callId = id;
    return new Promise<CallToolResult>((resolve) => {
      const onAbort = () => {
        if (!this.parked.has(callId)) return;
        this.parked.delete(callId);
        resolve(errorResult("cancelled"));
        if (!this.closing) this.desync(`the CLI abandoned tool call ${callId}: ${scrub(String(extra.signal.reason ?? "aborted"))}`);
      };
      this.parked.set(callId, {
        resolve: (r) => {
          extra.signal.removeEventListener("abort", onAbort);
          resolve(r);
        },
      });
      if (extra.signal.aborted) onAbort();
      else extra.signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private settle(id: string, result: CallToolResult): void {
    const p = this.parked.get(id);
    if (p) {
      this.parked.delete(id);
      this.delivered.add(id);
      p.resolve(result);
      return;
    }
    this.ready.set(id, result);
  }

  private async correlate(hostName: string, args: unknown): Promise<string | undefined> {
    const want = canonicalJson(args);
    const find = (): string | undefined => {
      const i = this.unbound.findIndex((b) => b.name === hostName && canonicalJson(parseJson(b.json)) === want);
      return i < 0 ? undefined : this.unbound.splice(i, 1)[0].id;
    };
    const deadline = Date.now() + (this.deps.correlateWaitMs ?? 10_000);
    for (;;) {
      const hit = find();
      if (hit || this.state === "closed") return hit;
      const left = deadline - Date.now();
      if (left <= 0) return undefined;
      // The control request can overtake the stream event that completes the block.
      await Promise.race([new Promise<void>((r) => this.blockWaiters.push(r)), sleep(left)]);
    }
  }

  private failTurn(err: BridgeError): void {
    if (this.state === "closed") return;
    const turn = this.turn;
    this.turn = undefined;
    if (turn !== undefined) this.deps.emit({ type: "turn_error", session: this.id, turn, error: err });
    this.close(`turn failed: ${err.kind}`);
  }

  private refused(category: unknown, explanation: unknown, via: string): void {
    if (this.state === "closed") return;
    const err = refusalError(category);
    this.deps.log("the model refused the turn", {
      session: this.id,
      via,
      ...(err.category ? { category: err.category } : {}),
      ...(typeof explanation === "string" && explanation ? { explanation: scrub(explanation) } : {}),
    });
    if (this.state === "active" && this.turn !== undefined) {
      this.failTurn(err);
      return;
    }
    this.desync(`a refusal (${via}) arrived outside a host turn`);
  }

  private desync(why: string): void {
    if (this.state === "closed") return;
    this.deps.log("desync, closing session", { session: this.id, why });
    if (this.state === "active" && this.turn !== undefined) {
      this.failTurn(bridgeError("desync", why));
      return;
    }
    this.close(`desync: ${scrub(why)}`);
  }
}

function userMessage(blocks: TextBlock[]): SDKUserMessage {
  return {
    type: "user",
    message: { role: "user", content: blocks.map((b) => ({ type: "text" as const, text: b.text })) },
    parent_tool_use_id: null,
  };
}

function errorResult(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

function pickString(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}

function parseJson(s: string): unknown {
  if (!s.trim()) return {};
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

export function rateLimitInfo(raw: unknown): RateLimitInfo | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.status !== "string" || !r.status) return undefined;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const str = (v: unknown) => (typeof v === "string" && v ? scrub(v) : undefined);
  const bool = (v: unknown) => (typeof v === "boolean" ? v : undefined);
  const out: RateLimitInfo = { status: scrub(r.status) };
  const fields: [keyof RateLimitInfo, unknown][] = [
    ["resets_at", num(r.resetsAt)],
    ["rate_limit_type", str(r.rateLimitType)],
    ["utilization", num(r.utilization)],
    ["surpassed_threshold", num(r.surpassedThreshold)],
    ["is_using_overage", bool(r.isUsingOverage)],
    ["overage_in_use", bool(r.overageInUse)],
    ["overage_status", str(r.overageStatus)],
  ];
  for (const [k, v] of fields) if (v !== undefined) (out as unknown as Record<string, unknown>)[k] = v;
  return out;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && typeof b === "object" && (b as { type?: string }).type === "text")
    .map((b) => String((b as { text?: unknown }).text ?? ""))
    .join(" ");
}
