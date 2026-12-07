// Re-entrant bridge prototype: one long-lived Agent SDK query() in
// streaming-input mode; host tools are registered on an in-process MCP server
// built from the low-level MCP Server API (raw JSON Schema, no Zod); every
// tools/call is parked until the outside host hands back a result keyed by
// tool_use_id.
import { EventEmitter } from "node:events";
import {
  query,
  type HookCallback,
  type McpSdkServerConfigWithInstance,
  type Options,
  type Query,
  type SDKMessage,
  type SDKResultMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { AsyncQueue, canonicalJson, log } from "./common.js";

export const SERVER_NAME = "artex";
/** _meta key the CLI stamps on tools/call requests (found in the CLI bundle, verified at runtime by 03-parallel). */
export const TOOL_USE_ID_META = "claudecode/toolUseId";

export interface HostTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  /** Maps to MCP annotations.readOnlyHint. The CLI only runs read-only tools concurrently. */
  readOnly?: boolean;
}

export type Correlation = "meta" | "fallback" | "none";

export interface ToolCallRecord {
  seq: number;
  toolUseId?: string;
  metaToolUseId?: string;
  fallbackToolUseId?: string;
  correlation: Correlation;
  name: string; // bare name as the CLI sends it in tools/call
  args: unknown;
  invokedAtMs: number;
  settledAtMs?: number;
  outcome?: "resolved-after-park" | "pre-resolved" | "aborted";
  abortReason?: string;
}

export interface AssembledMessage {
  id: string;
  model?: string;
  content: any[];
  stop_reason: string | null;
  stop_sequence?: string | null;
  usage: Record<string, unknown>;
  startedAtMs: number;
  stoppedAtMs?: number;
}

export interface BridgeOptions {
  tools: HostTool[];
  systemPrompt: string;
  model: string;
  env: Record<string, string | undefined>;
  cwd: string;
  /** Per-server MCP tool-call wall-clock timeout in ms (overrides MCP_TOOL_TIMEOUT for this server). */
  serverTimeoutMs?: number;
  maxTurns?: number;
  thinking?: Options["thinking"];
  includePartialMessages?: boolean;
  /** Ignore the _meta id and correlate by (name, canonical args) against streamed tool_use blocks. */
  forceFallbackCorrelation?: boolean;
  /** Register a PreToolUse hook that records tool_use_id, for cross-checking. */
  preToolUseHook?: boolean;
  extraOptions?: Partial<Options>;
  stderr?: (s: string) => void;
  verbose?: boolean;
}

interface Parked {
  rec: ToolCallRecord;
  resolve: (r: CallToolResult) => void;
}

interface ToolUseBlock {
  id: string;
  name: string;
  input: unknown;
}

export class ReentrantBridge extends EventEmitter {
  readonly input = new AsyncQueue<SDKUserMessage>();
  q!: Query;
  readonly rawMessages: SDKMessage[] = [];
  readonly assembled: AssembledMessage[] = [];
  readonly calls: ToolCallRecord[] = [];
  readonly hookRecords: { tool_use_id: string; tool_name: string; tool_input: unknown; atMs: number }[] = [];
  readonly results: SDKResultMessage[] = [];

  private parked = new Map<string, Parked>(); // by toolUseId
  private readyResults = new Map<string, CallToolResult>(); // host answered before handler was invoked
  private settledIds = new Set<string>();
  private unbound: ToolUseBlock[] = []; // tool_use blocks not yet matched to a handler call
  private cur?: AssembledMessage;
  private partialJson = new Map<number, string>();
  private seq = 0;
  private t0 = Date.now();
  done: Promise<void> = Promise.resolve();

  constructor(readonly opts: BridgeOptions) {
    super();
    this.setMaxListeners(100);
  }

  now(): number {
    return Date.now() - this.t0;
  }

  // ------------------------------------------------------------ MCP server
  buildServer(): McpSdkServerConfigWithInstance {
    // No `capabilities` in the constructor options: McpServer would then install
    // its own Zod-based tools/list + tools/call handlers and refuse ours.
    const mcp = new McpServer({ name: SERVER_NAME, version: "0.0.1" });
    mcp.server.registerCapabilities({ tools: {} });
    mcp.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: this.opts.tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.input_schema as { type: "object"; [k: string]: unknown },
        ...(t.readOnly ? { annotations: { readOnlyHint: true } } : {}),
        // Same flag createSdkMcpServer({alwaysLoad}) sets: keep the schema in the
        // prompt instead of deferring it behind tool search.
        _meta: { "anthropic/alwaysLoad": true },
      })),
    }));
    mcp.server.setRequestHandler(CallToolRequestSchema, (req, extra) => this.onToolCall(req.params, extra));
    return {
      type: "sdk",
      name: SERVER_NAME,
      instance: mcp,
      ...(this.opts.serverTimeoutMs !== undefined ? { timeout: this.opts.serverTimeoutMs } : {}),
    };
  }

  private async onToolCall(
    params: { name: string; arguments?: Record<string, unknown>; _meta?: Record<string, unknown> },
    extra: { signal: AbortSignal; _meta?: Record<string, unknown>; requestId: string | number },
  ): Promise<CallToolResult> {
    const metaId =
      (typeof params._meta?.[TOOL_USE_ID_META] === "string" ? (params._meta[TOOL_USE_ID_META] as string) : undefined) ??
      (typeof extra._meta?.[TOOL_USE_ID_META] === "string" ? (extra._meta[TOOL_USE_ID_META] as string) : undefined);
    const rec: ToolCallRecord = {
      seq: ++this.seq,
      metaToolUseId: metaId,
      correlation: "none",
      name: params.name,
      args: params.arguments ?? {},
      invokedAtMs: this.now(),
    };
    this.calls.push(rec);

    if (metaId && !this.opts.forceFallbackCorrelation) {
      rec.toolUseId = metaId;
      rec.correlation = "meta";
      this.unbound = this.unbound.filter((b) => b.id !== metaId);
    } else {
      const fb = await this.correlateByArgs(params.name, rec.args);
      rec.fallbackToolUseId = fb;
      if (fb) {
        rec.toolUseId = fb;
        rec.correlation = "fallback";
      }
    }
    this.emit("invoked", rec);
    if (this.opts.verbose) log("handler.invoked", { seq: rec.seq, name: rec.name, toolUseId: rec.toolUseId, via: rec.correlation, metaId, args: rec.args });

    if (!rec.toolUseId) {
      rec.outcome = "aborted";
      rec.abortReason = "no tool_use_id could be determined";
      return { content: [{ type: "text", text: "bridge error: cannot correlate this call" }], isError: true };
    }
    const id = rec.toolUseId;
    const early = this.readyResults.get(id);
    if (early) {
      this.readyResults.delete(id);
      rec.outcome = "pre-resolved";
      rec.settledAtMs = this.now();
      this.settledIds.add(id);
      this.emit("settled", rec);
      return early;
    }
    return new Promise<CallToolResult>((resolve) => {
      const onAbort = () => {
        if (!this.parked.has(id)) return;
        this.parked.delete(id);
        rec.outcome = "aborted";
        rec.abortReason = String(extra.signal.reason ?? "aborted");
        rec.settledAtMs = this.now();
        this.emit("aborted", rec);
        log("handler.aborted", { toolUseId: id, reason: rec.abortReason, parkedForMs: rec.settledAtMs - rec.invokedAtMs });
        resolve({ content: [{ type: "text", text: "cancelled" }], isError: true });
      };
      this.parked.set(id, {
        rec,
        resolve: (r) => {
          extra.signal.removeEventListener("abort", onAbort);
          resolve(r);
        },
      });
      extra.signal.addEventListener("abort", onAbort, { once: true });
      this.emit("parked", rec);
    });
  }

  /** Fallback correlation: match (bare name, canonical args) against streamed tool_use blocks. */
  private async correlateByArgs(bareName: string, args: unknown, waitMs = 10_000): Promise<string | undefined> {
    const want = canonicalJson(args);
    const fullName = `mcp__${SERVER_NAME}__${bareName}`;
    const find = () => {
      const i = this.unbound.findIndex((b) => (b.name === fullName || b.name === bareName) && canonicalJson(b.input) === want);
      if (i < 0) return undefined;
      return this.unbound.splice(i, 1)[0].id;
    };
    const hit = find();
    if (hit) return hit;
    // The CLI's control request can reach us before we have drained the stream
    // event that carried the block; wait for it briefly.
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      await new Promise((r) => this.once("tool_use_block", r));
      const h = find();
      if (h) return h;
    }
    return undefined;
  }

  // ------------------------------------------------------------ host API
  /** Hand a host-side tool result back. Returns what happened to it. */
  resolveTool(toolUseId: string, result: CallToolResult): "resolved-parked" | "stored-until-invoked" | "stale" {
    const p = this.parked.get(toolUseId);
    if (p) {
      this.parked.delete(toolUseId);
      p.rec.outcome = "resolved-after-park";
      p.rec.settledAtMs = this.now();
      this.settledIds.add(toolUseId);
      p.resolve(result);
      this.emit("settled", p.rec);
      return "resolved-parked";
    }
    const known = this.calls.find((c) => c.toolUseId === toolUseId);
    if (known && (known.outcome === "aborted" || this.settledIds.has(toolUseId))) return "stale";
    this.readyResults.set(toolUseId, result);
    return "stored-until-invoked";
  }

  parkedIds(): string[] {
    return [...this.parked.keys()];
  }

  send(text: string, priority?: SDKUserMessage["priority"]): void {
    this.input.push({
      type: "user",
      message: { role: "user", content: text },
      parent_tool_use_id: null,
      ...(priority ? { priority } : {}),
    });
  }

  // ------------------------------------------------------------ lifecycle
  start(firstPrompt: string): void {
    const hooks: Options["hooks"] = {};
    if (this.opts.preToolUseHook) {
      const h: HookCallback = async (input) => {
        if (input.hook_event_name === "PreToolUse") {
          this.hookRecords.push({ tool_use_id: input.tool_use_id, tool_name: input.tool_name, tool_input: input.tool_input, atMs: this.now() });
          if (this.opts.verbose) log("hook.PreToolUse", { tool_use_id: input.tool_use_id, tool_name: input.tool_name });
        }
        return { continue: true };
      };
      hooks.PreToolUse = [{ hooks: [h] }];
    }
    const options: Options = {
      model: this.opts.model,
      systemPrompt: this.opts.systemPrompt,
      tools: [],
      mcpServers: { [SERVER_NAME]: this.buildServer() },
      allowedTools: this.opts.tools.map((t) => `mcp__${SERVER_NAME}__${t.name}`),
      permissionMode: "dontAsk",
      includePartialMessages: this.opts.includePartialMessages ?? true,
      settingSources: [],
      strictMcpConfig: true,
      persistSession: false,
      cwd: this.opts.cwd,
      env: this.opts.env,
      ...(this.opts.maxTurns ? { maxTurns: this.opts.maxTurns } : {}),
      ...(this.opts.thinking ? { thinking: this.opts.thinking } : {}),
      hooks,
      stderr: (s) => this.opts.stderr?.(s),
      ...this.opts.extraOptions,
    };
    this.send(firstPrompt);
    this.q = query({ prompt: this.input, options });
    this.done = this.pump();
  }

  private async pump(): Promise<void> {
    try {
      for await (const m of this.q) {
        this.rawMessages.push(m);
        this.emit("sdk", m);
        if (m.type === "stream_event") this.onStreamEvent(m.event as any);
        else if (m.type === "assistant" && !(this.opts.includePartialMessages ?? true)) {
          for (const b of (m.message.content as any[]) ?? []) if (b.type === "tool_use") this.addBlock(b);
        } else if (m.type === "result") {
          this.results.push(m);
          this.emit("result", m);
        }
      }
      this.emit("end");
    } catch (e) {
      this.emit("error", e);
      throw e;
    }
  }

  private addBlock(b: ToolUseBlock): void {
    this.unbound.push({ id: b.id, name: b.name, input: b.input });
    this.emit("tool_use_block", b);
  }

  private onStreamEvent(ev: any): void {
    switch (ev.type) {
      case "message_start":
        this.cur = {
          id: ev.message.id,
          model: ev.message.model,
          content: [],
          stop_reason: null,
          usage: { ...(ev.message.usage ?? {}) },
          startedAtMs: this.now(),
        };
        this.partialJson.clear();
        break;
      case "content_block_start": {
        if (!this.cur) break;
        const b = structuredClone(ev.content_block);
        if (b.type === "tool_use") this.partialJson.set(ev.index, "");
        this.cur.content[ev.index] = b;
        break;
      }
      case "content_block_delta": {
        const b = this.cur?.content[ev.index];
        if (!b) break;
        const d = ev.delta;
        if (d.type === "text_delta") b.text = (b.text ?? "") + d.text;
        else if (d.type === "thinking_delta") b.thinking = (b.thinking ?? "") + d.thinking;
        else if (d.type === "signature_delta") b.signature = (b.signature ?? "") + d.signature;
        else if (d.type === "input_json_delta") this.partialJson.set(ev.index, (this.partialJson.get(ev.index) ?? "") + d.partial_json);
        break;
      }
      case "content_block_stop": {
        const b = this.cur?.content[ev.index];
        if (b?.type === "tool_use") {
          const s = this.partialJson.get(ev.index) ?? "";
          b.input = s ? JSON.parse(s) : {};
          this.addBlock(b);
        }
        break;
      }
      case "message_delta":
        if (!this.cur) break;
        this.cur.stop_reason = ev.delta?.stop_reason ?? null;
        this.cur.stop_sequence = ev.delta?.stop_sequence ?? null;
        Object.assign(this.cur.usage, ev.usage ?? {});
        break;
      case "message_stop":
        if (!this.cur) break;
        this.cur.stoppedAtMs = this.now();
        this.assembled.push(this.cur);
        this.emit("assistant", this.cur);
        this.cur = undefined;
        break;
    }
  }

  /** Resolve with the next emitted value of `event` that satisfies `pred`. */
  next<T = any>(event: string, pred: (x: T) => boolean = () => true, timeoutMs = 10 * 60_000): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off(event, h);
        reject(new Error(`timeout waiting for ${event}`));
      }, timeoutMs);
      const h = (x: T) => {
        if (!pred(x)) return;
        clearTimeout(timer);
        this.off(event, h);
        resolve(x);
      };
      this.on(event, h);
    });
  }

  close(): void {
    try {
      this.input.end();
    } catch {}
    try {
      this.q?.close();
    } catch {}
  }
}

export function textResult(text: string): CallToolResult {
  return { content: [{ type: "text", text }] };
}

/** Short summary of an SDK message for logs. */
export function brief(m: SDKMessage): string {
  switch (m.type) {
    case "stream_event": {
      const e: any = m.event;
      if (e.type === "content_block_delta") return `stream_event/${e.type}/${e.delta?.type}`;
      if (e.type === "content_block_start") return `stream_event/${e.type}/${e.content_block?.type}`;
      if (e.type === "message_delta") return `stream_event/message_delta stop_reason=${e.delta?.stop_reason}`;
      return `stream_event/${e.type}`;
    }
    case "assistant":
      return `assistant id=${m.message.id} blocks=${(m.message.content as any[]).map((b) => b.type).join(",")} stop_reason=${m.message.stop_reason}`;
    case "user":
      return `user ${Array.isArray(m.message.content) ? (m.message.content as any[]).map((b) => b.type + (b.tool_use_id ? `(${b.tool_use_id})` : "")).join(",") : "text"}`;
    case "result":
      return `result/${m.subtype} stop_reason=${(m as any).stop_reason} turns=${m.num_turns}`;
    case "system":
      return `system/${(m as any).subtype}`;
    default:
      return `${(m as any).type}/${(m as any).subtype ?? ""}`;
  }
}
