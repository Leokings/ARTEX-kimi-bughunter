# claude-bridge protocol (version 3)

The Go provider (`agent/claude_bridge*.go`) starts `node dist/main.js` and talks
to it over stdio:

- **stdin**: commands, one JSON object per line.
- **stdout**: events, one JSON object per line.
- **stderr**: human-readable logs only (credential-scrubbed). Never parsed.

The sidecar writes `{"type":"ready","protocol":3,"sdk_version":"0.3.337"}` once
at startup; the host refuses any other protocol version. Version 2 added the
`rate_limit` and `session_init` events and the foreign-tool desync rule.
Version 3 added the `refusal` turn error (with `category`): a refused reply no
longer ends in `turn_done`, so a version 2 sidecar would hand a newer host a
refusal as an ordinary answer. When stdin closes it closes every session and exits, so a dead host
never leaves Claude Code processes behind.

A **session** is one Agent SDK `query()` (one Claude Code CLI process). Its id
is chosen by the host and is unique per sidecar process. A **turn** is one host
`Stream` call; the host picks a fresh turn id for each and the sidecar tags every
event of that turn with it, so stale events are recognisable.

## Commands

### `open`

```json
{"type":"open","session":"s1","turn":"t1",
 "options":{"model":"claude-opus-5-5","system":"...","tools":[{"name":"...","description":"...","input_schema":{}}],
            "thinking":{"type":"adaptive","display":"summarized"},"effort":"high",
            "max_output_tokens":32768,"proxy":"http://host:3128"},
 "prompt":[{"type":"text","text":"..."}]}
```

Starts a session and its first turn with `prompt` as the opening user message.
Only `system` and `tools` are required (the host always sends a model and an
effort: its defaults are `claude-opus-5-5` and `high`). `thinking` is the SDK `ThinkingConfig`
(`budget_tokens` for `budgetTokens`), `effort` the SDK effort level,
`max_output_tokens` becomes `CLAUDE_CODE_MAX_OUTPUT_TOKENS`, `proxy` becomes
`HTTPS_PROXY`/`HTTP_PROXY` (proxy variables inherited by the sidecar are never
used). Tool names reach the model as `mcp__artex__<name>`; schemas are served
byte-identical. The CLI's built-in tools are removed (`tools: []`) and also
denied by name (`disallowedTools`, the SDK's `BUILTIN_TOOL_NAMES` and legacy
aliases), so the model has no tool of its own. The CLI's own reactions to a
refused reply are off: its refusal fallback (`CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK=1`
and the `switchModelsOnFlag: false` setting) and its same-model refusal retry
(`CLAUDE_CODE_DISABLE_REFUSAL_RETRY=1`). The host decides what follows a refusal.

### `continue`

```json
{"type":"continue","session":"s1","turn":"t2",
 "tool_results":[{"tool_use_id":"toolu_1","content":[{"type":"text","text":"..."}],"is_error":false}],
 "prompt":[{"type":"text","text":"..."}]}
```

The next turn of an idle session. Exactly one of these shapes:

- After a turn that ended with tool calls: `tool_results` for exactly the
  `tool_use_ids` of that turn's `turn_done`, in any order. Optional `prompt`
  blocks (extra user content the host sent with the results) are appended to
  the result of the last tool call in block order, since the CLI has no other
  slot for them inside a tool round.
- Otherwise: `prompt` only, a new user message.

Anything else fails the turn with `bad_request` and closes the session.

### `interrupt`

`{"type":"interrupt","session":"s1"}`: stops the running turn (SDK
`interrupt()`, bounded to a few seconds), reports `turn_error` `interrupted` for
it, and closes the session. An interrupted session never matches the host's
history again, so it is not reused.

### `close`

`{"type":"close","session":"s1"}`: closes the session; parked tool handlers
return an error to the CLI, which is then stopped. Its temp working directory
is removed.

### `shutdown`

`{"type":"shutdown"}`: closes every session and exits.

## Events

### `stream`

```json
{"type":"stream","session":"s1","turn":"t1","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}}}
```

The Messages API stream events of the turn, unchanged except that a
`tool_use` `content_block_start` carries the host tool name (prefix stripped,
the CLI's `[^A-Za-z0-9_-]` to `_` normalization undone). Order:
`message_start`, then per block `content_block_start`, deltas (`text_delta`,
`thinking_delta`, `signature_delta`, `input_json_delta`), `content_block_stop`,
then `message_delta` (stop reason, usage) and `message_stop`. Usage is on
`message_start` and `message_delta`, in Anthropic's echo form.

### `turn_done`

```json
{"type":"turn_done","session":"s1","turn":"t1","stop_reason":"tool_use","tool_use_ids":["toolu_1"]}
```

Sent right after the turn's `message_stop`. A reply whose `message_delta` has
stop reason `refusal` never gets one: it ends in `turn_error` `refusal`. The
session is idle afterwards. If
`tool_use_ids` is non-empty the CLI is waiting for those results: its handlers
are parked (or not invoked yet) and the next command must be a `continue` with
`tool_results`.

### `rate_limit`

```json
{"type":"rate_limit","session":"s1","turn":"t1",
 "info":{"status":"allowed_warning","resets_at":1796528400,"rate_limit_type":"seven_day",
         "utilization":0.91,"surpassed_threshold":0.9,"is_using_overage":false}}
```

Every SDK `rate_limit_event` (the CLI sends one when the subscription's
rate-limit state changes), with the fields of `SDKRateLimitInfo` the host uses,
renamed to snake case and type-checked; any of them may be absent: `status`
(`allowed`, `allowed_warning`, `rejected`, for the currently limiting window),
`resets_at` (unix seconds), `rate_limit_type` (`five_hour`, `seven_day`,
`seven_day_opus`, `seven_day_sonnet`, `seven_day_overage_included`, `overage`),
`utilization` and `surpassed_threshold` (fractions of the limit),
`is_using_overage`, `overage_in_use`, `overage_status`. `turn` is the running
host turn, if any. The event changes nothing in the session; the host decides
(it stops starting new turns when a window is used up, past its stop
threshold, or being served from extra usage, and lets the running turn finish).

### `session_init`

`{"type":"session_init","session":"s1","tools":["mcp__artex__lookup"],"model":"claude-opus-5-5"}`:
the CLI's `system/init` for the session: the tools the session has (anything
but the session's `mcp__artex__*` tools is logged as a warning on both sides)
and the model it resolved. Sent once, during the first turn.

### `turn_error`

```json
{"type":"turn_error","session":"s1","turn":"t1",
 "error":{"kind":"quota_exhausted","message":"You've hit your session limit · resets 5pm","status":402,"resets_at":1796528400,"limit_type":"five_hour"}}
```

The turn failed; a `session_closed` follows unless the session was already
gone. `message` is scrubbed of anything credential-shaped. `status` is the HTTP
status the host should report:

| kind | status | meaning |
|---|---|---|
| `quota_exhausted` | 402 | subscription window or extra-usage budget used up (rate-limit event `rejected`, the CLI's usage-limit wording, or `billing_error`); the host holds the whole subscription until `resets_at` |
| `rate_limited` | 429 | ordinary rate limiting the CLI could not retry away |
| `overloaded` | 529 | service overloaded |
| `server` | 500 | API server error |
| `auth` | 401 | not logged in, token invalid/expired, account blocked |
| `invalid_request` | 400 | request rejected |
| `prompt_too_long` | 413 | context window exceeded |
| `model_not_found` | 404 | unknown model |
| `max_output_tokens` | 400 | response exceeded the output cap |
| `refusal` | none | the model's safeguards stopped the reply (stop reason `refusal`); `category` is `stop_details.category` (`cyber`, `bio`, ...) when the response had one. The refused `message_delta` and `message_stop` are not forwarded and the session is closed. The host switches to its refusal fallback model |
| `bad_request` | 400 | protocol misuse by the host |
| `desync` | none | the CLI did something the host did not ask for (see below) |
| `interrupted` | none | `interrupt` command |
| `stream_restarted` | none | a response restarted before `message_stop` |
| `unstreamed` | none | a response arrived without stream events |
| `session_ended` | none | the CLI process ended, or the session no longer exists |
| `unknown` | none | anything else |

### `session_closed`

`{"type":"session_closed","session":"s1","reason":"desync: ..."}`: the session
is gone (closed by the host, failed turn, desync, CLI exit). Later commands for
it get `turn_error` `session_ended`.

### `error`

`{"type":"error","session":"s1","message":"..."}`: a command could not be
parsed or dispatched.

## Desync

The host resends its whole history on every call and only reuses a session
whose history matches; the sidecar's job is to guarantee that a live session
never contains a turn the host did not ask for. It closes the session when:

- a `message_start` arrives while no host turn is open (for example after the
  CLI timed out a parked handler and continued on its own);
- the CLI reports a `tool_result` the host did not supply;
- the CLI aborts a parked handler that the host did not interrupt;
- a tool call arrives that is not part of the reported assistant message, or
  cannot be correlated to one;
- the model starts a `tool_use` block whose name is not one of the session's own
  `mcp__artex__*` tools, or any other tool block (`server_tool_use`,
  `mcp_tool_use`, ...). This is checked on `content_block_start`, before the
  CLI can run the call, and the block is not forwarded;
- the CLI reports `model_refusal_fallback` (it retried a refused reply on
  another model and swapped the session model by itself, which it should not
  do with its fallback switched off).

A refusal is reported once, from whichever signal comes first: the stream's
`message_delta` (the usual one), the CLI's `model_refusal_no_fallback` notice,
or its refusal error frame. The first closes the session, so the others are
never read. One that arrives while no host turn is open is a desync.

The local failure kinds (`desync`, `stream_restarted`, `unstreamed`,
`session_ended`, `unknown`, and a sidecar exit) carry no HTTP status. The host
rebuilds the session and retries once when nothing has reached its caller yet,
and never treats them as a reason to use another LLM profile. `refusal` carries
no HTTP status either but is not a local failure: the host reopens the
conversation on its refusal fallback model, in the same profile (design doc
7.1).

Handlers find their call by `_meta["claudecode/toolUseId"]`; if it is missing
they match (tool name, canonical arguments) against the streamed blocks.
