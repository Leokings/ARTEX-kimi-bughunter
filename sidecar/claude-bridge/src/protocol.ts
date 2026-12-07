// PROTOCOL.md documents this file and must change with it.

export const PROTOCOL_VERSION = 4;

export interface HostTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export interface TextBlock {
  type: "text";
  text: string;
}

export interface ToolResult {
  tool_use_id: string;
  content: TextBlock[];
  is_error?: boolean;
}

export type ThinkingOption =
  | { type: "adaptive"; display?: "summarized" | "omitted" }
  | { type: "enabled"; budget_tokens?: number; display?: "summarized" | "omitted" }
  | { type: "disabled" };

export type EffortOption = "low" | "medium" | "high" | "xhigh" | "max";

export interface SessionOptions {
  model?: string;
  system: string;
  tools: HostTool[];
  thinking?: ThinkingOption;
  effort?: EffortOption;
  max_output_tokens?: number;
  proxy?: string;
  oauth_token?: string;
}

export interface ModelsOptions {
  oauth_token?: string;
  proxy?: string;
}

export interface ModelEntry {
  value: string;
  resolved_model?: string;
  display_name?: string;
  description?: string;
}

export type Command =
  | { type: "open"; session: string; turn: string; options: SessionOptions; prompt: TextBlock[] }
  | { type: "continue"; session: string; turn: string; tool_results?: ToolResult[]; prompt?: TextBlock[] }
  | { type: "interrupt"; session: string }
  | { type: "close"; session: string }
  | { type: "models"; id: string; options?: ModelsOptions }
  | { type: "shutdown" };

export type ErrorKind =
  | "quota_exhausted"
  | "rate_limited"
  | "overloaded"
  | "server"
  | "auth"
  | "invalid_request"
  | "prompt_too_long"
  | "model_not_found"
  | "max_output_tokens"
  | "refusal"
  | "desync"
  | "interrupted"
  | "stream_restarted"
  | "unstreamed"
  | "session_ended"
  | "bad_request"
  | "unknown";

export interface BridgeError {
  kind: ErrorKind;
  message: string;
  status?: number;
  resets_at?: number;
  limit_type?: string;
  category?: string;
}

export interface RateLimitInfo {
  status: string;
  resets_at?: number;
  rate_limit_type?: string;
  utilization?: number;
  surpassed_threshold?: number;
  is_using_overage?: boolean;
  overage_in_use?: boolean;
  overage_status?: string;
}

export type BridgeEvent =
  | { type: "ready"; protocol: number; sdk_version: string }
  | { type: "stream"; session: string; turn: string; event: Record<string, unknown> }
  | { type: "turn_done"; session: string; turn: string; stop_reason: string | null; tool_use_ids: string[] }
  | { type: "turn_error"; session: string; turn: string; error: BridgeError }
  | { type: "session_closed"; session: string; reason: string }
  | { type: "rate_limit"; session: string; turn?: string; info: RateLimitInfo }
  | { type: "session_init"; session: string; tools: string[]; model?: string }
  | { type: "models"; id: string; models: ModelEntry[] }
  | { type: "error"; session?: string; id?: string; message: string; error?: BridgeError };
