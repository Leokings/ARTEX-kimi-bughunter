# claude-oauth: running ARTEX on a Claude subscription

The `claude-oauth` LLM format runs the planner, workers, main agent and chat on
your own Claude subscription (a `claude setup-token` token) instead of an API
key. It drives the
[Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview), which
runs the unmodified Claude Code binary, through a small Node sidecar
(`sidecar/claude-bridge`). Everything above the model call (tools, sandbox,
guards, approvals, goals, budgets, compaction) works as with any other format.

**Check Anthropic's terms before you use this.** Anthropic's documentation says
subscription (OAuth) login is designed for ordinary use of Claude Code and
Anthropic's own applications, tells developers building on the Agent SDK to use
API keys, and does not allow third parties to offer claude.ai login or route
requests through subscription credentials for their users. It does not say that
one operator running their own subscription through the Agent SDK in self-hosted
software is allowed. Read the
[legal and compliance page](https://code.claude.com/docs/en/legal-and-compliance)
and the terms of your plan and decide for yourself; Anthropic may enforce these
restrictions without notice. If in doubt, use an API-key profile instead.

## Setup

1. **Get a token.** Run `claude setup-token` on a machine with a browser. The
   printed token is the only login ARTEX uses, and only in the UI: paste it
   into the profile's `CLAUDE_CODE_OAUTH_TOKEN` field (step 3; stored encrypted
   like an API key). There is no server-wide token and no environment-only
   setup. A profile without a token fails with `no usable Claude token (401)`
   before the sidecar starts; a `claude` login of the machine is never used.
   A `CLAUDE_CODE_OAUTH_TOKEN` in the server's environment is ignored and
   removed with the other startup secrets, so agent shells, tools and MCP
   servers do not inherit it. The sidecar gets no token in its environment
   either: each session's token travels in the command that opens it, and every
   Claude Code process runs with a private, empty config directory.
2. **Make sure the sidecar is available.** The Docker image builds and installs
   it at `/app/claude-bridge`. In a source checkout, build it once:
   `cd sidecar/claude-bridge && npm ci && npm run build` (Node 22). ARTEX finds
   it next to the binary (`claude-bridge/` or `sidecar/claude-bridge/`) or
   under the working directory, and runs it with `node` from `PATH`.
3. **Create a profile.** System → LLM Profiles → New, format *Claude OAuth*.
   Paste the token into `CLAUDE_CODE_OAUTH_TOKEN` (write-only; left empty, the
   saved token is kept, as with an API key). The
   model defaults to `opus` (the Claude CLI's alias for the newest Opus) and
   the reasoning effort to `high`, for every role that runs on the profile
   (planner, workers, main agent, chat, helpers); any other full model ID or a
   CLI alias (`sonnet`, `haiku`) and any effort level can be set instead. The
   model picker lists the models the Anthropic Models API (`GET /v1/models`,
   through the profile's proxy) returns for the token, or Claude Code's own
   list when that request fails or returns nothing. Thinking *Enabled* maps to adaptive thinking with summarized
   display, *Disabled* turns it off. *Test connection* makes one real call.
4. **Know what happens at the limit.** A subscription's work never moves to
   another profile: not through the failover pool, not through a task's
   profile chain, not through a circuit breaker. When a window is used up,
   close to it, or the subscription starts serving requests from paid extra
   usage, the task stops at a clean point and waits for the window to reset,
   then resumes on its own (next section). Do not add an API-key profile as a
   fallback for this; if one exists, the subscription profile is still the end
   of every chain it is in.

Fixed behaviour: sessions idle for 30 minutes are closed, and the sidecar
stops after that much inactivity; at most 16 sessions are live, the least
recently used idle one is closed beyond that; new work stops at 90% of a usage
window; a refused turn moves to `claude-opus-5` (see below). A profile proxy must be `http://` or
`https://`; the CLI uses it for its API traffic. Proxy variables inherited from
the environment are not used.

Opus at high effort on every role uses the subscription fastest. With many
parallel workers, binding the worker role (or a task chain) to a second
claude-oauth profile with `sonnet` keeps the planner and main agent on Opus
while stretching the window.

## When the subscription runs out

The Claude CLI reports the subscription's state on every change: whether the
limiting window (five-hour, weekly, per model) is fine, past a warning
threshold, or refused, how much of it is used, when it resets, and whether
requests are being served from extra usage. ARTEX holds the subscription (no
new model call starts on it) when the following happens; the hold belongs to
the token, so profiles on another token keep running:

- the window is refused (used up);
- the reported usage of the window reaches 90%. The CLI reports usage only for the currently limiting window
  and not on every request, sometimes only as the warning threshold passed;
  when a report carries no figure (a bare warning), ARTEX does not act on it;
- requests are being served from paid extra usage (`is_using_overage`, extra
  usage in use, or the extra-usage budget is the limiting window).

A turn that is already running finishes; the next call of every planner,
worker, main agent, chat and helper on the subscription fails at once, without
reaching the API. The hold lasts until the reported reset time plus one
minute (30 minutes when no reset time is known; the call after that probes the
window, and a refused call costs nothing).

For a task, the refused call is a checkpoint, not a failure:

- **Workers** stop between two model turns. The intent is set to *blocked*
  with the reason `llm_quota_exhausted`, the same as for an exhausted profile
  chain; its transcript keeps everything up to the last completed turn and tool
  results, and the intent continues from there when it is reopened. Workers do
  not claim other intents while the task waits.
- **The planner** does not plan while the task waits; a refused round is not
  counted as a planning failure.
- **Goal decomposition** of a new task is deferred, not failed; it runs when the
  wait ends.
- **The main agent** answers a message sent during the wait with an error that
  names the reset time. The message stays in its conversation and is answered
  together with the next one.
- **Chat** conversations show the same error; resend after the reset.
- The task's **timeout** does not run while it waits (the waited time is
  credited back, as for a pause).

The task's activity shows when the wait started (with the reset time) and when
it ended, and its LLM button reads *Subscription limit · resumes …*. The wait
is stored in the database, so it survives a restart, and the subscription stays
held until then. When the reset time has passed, ARTEX reopens the blocked
intents and wakes the task by itself. To resume earlier (for example after
upgrading the plan), open the task's LLM settings and save: this lifts the hold
and reopens the intents. If the window is still used up, the first call is
refused and the task waits again; if the hold was for extra usage, resuming by
hand lets the next calls run on extra usage.

![Subscription hold and task wait](diagrams/claude-bridge-states.svg)

An ordinary transient rate limit (HTTP 429 that is not a used-up window) is
retried as before and does not hold anything. Other failures of a
subscription profile (login problems, an overloaded API, a failure of the
local bridge) also stay on the profile: they are retried a bounded number of
times and then reported, never handed to another profile.

### Usage panel on the dashboard

The dashboard's *Claude subscription usage* panel shows, for each token that
has been used, the latest reading of each usage window: percent used, time
until reset and when the reading arrived. The readings are the rate-limit
reports the CLI sends with Claude responses (the same reports the hold above
acts on); the sidecar relays them and the backend keeps the latest one per
token and window in memory. The panel makes no requests of its own and uses
no quota.

Each token is listed under the names of the claude-oauth profiles saved with
it. The five-hour and weekly windows are always listed (*No data yet* until a
report for them arrives); other windows (per-model weekly, extra usage) appear
once reported. Since the CLI reports a window when its state changes, not on
every request, a reading can be some minutes old; a window whose reset time has
passed shows as reset rather than with its old figure. Rows at or past 90% are
highlighted, and a held token shows *Paused until* with the hold's end. The
readings start empty when the server starts: the panel fills in after the
first Claude call.

`GET /api/llm/claude-usage` (any signed-in user) returns them; no token is
returned or logged:

```jsonc
{
  "stop": 0.9,                         // share of a window at which new work stops
  "credentials": [{
    "credential": "token:3f9a1c0d5e7b2a64",   // ClaudeCredentialKey, not the token
    "profiles": ["Claude Max", "Claude planner"],
    "hold": null,                      // or {"reason":"near_limit","window":"seven_day",
                                       //     "until":"...","resets_at":"..."}
    "windows": [
      {"window": "five_hour", "utilization": 0.37, "resets_at": "2026-12-08T21:00:00Z",
       "status": "allowed", "reset": false, "using_overage": false,
       "observed_at": "2026-12-08T18:02:11Z"},
      {"window": "seven_day", "utilization": null, "resets_at": null,
       "reset": true, "using_overage": false, "observed_at": "2026-12-01T09:40:00Z"}
    ]
  }]
}
```

`utilization` is a fraction (0..1), null when the report had no figure or the
window has reset since.

## When a safeguard refuses a turn

When the model's safeguards stop a reply (stop reason `refusal`, for example a
reply flagged by the cyber safeguards), ARTEX does not take the refused reply
as an answer. It moves that conversation to the refusal fallback model,
`claude-opus-5` (Opus 5; the profile default is `opus`, the newest Opus), in
the same profile and on the same
subscription. Effort, thinking, tools and system prompt stay as the profile
sets them; the conversation is rebuilt on the new model from ARTEX's own
history, which does not contain the refused reply.

- If nothing of the refused reply had been streamed yet, the switch happens
  inside the same call and the caller never sees the refusal.
- Otherwise the call fails, and the usual bounded retries reissue it on the
  new model: the task router's retry on the same profile, or a worker's rerun
  after a model error.
- The conversation stays on the fallback model until its session is closed for
  inactivity (30 minutes). Other conversations are not
  affected, a call without a session switches only itself, and a restart starts
  from the profile's model again.
- A refusal on the fallback model itself (a profile set to `claude-opus-5`, or a
  conversation that already moved) is reported as an error. No other profile is ever used for it.
- Opus 5 runs on the same subscription and counts against the same limits
  (including the weekly Opus window); a used-up window holds it like any other
  (previous section).

The Claude CLI has its own refusal handling (retrying on another model and
switching the session, or retrying on the same model); the bridge turns both
off so that only ARTEX decides. Each switch is logged at info level as
`[claude-bridge] refusal fallback` with the session key, both models and the
refusal category; a session's close line says whether it ran on the fallback
model (`demoted`).

## How it works

![Bridge layer deployment view](diagrams/bridge-deployment.svg)

Every ARTEX model call carries the whole conversation; an SDK session is
stateful. For each ARTEX session (a worker, the planner, a chat) the provider
keeps one SDK session in the sidecar and remembers which history it has
consumed. A call that only adds the next user message (the results of the
tools the model called, or new text) is forwarded as just that message, so the
session's prompt cache keeps working. Any other change (compaction, a resumed
run, a newly unlocked tool, a changed system prompt, a session that died or
fell out of step) opens a new session whose first message replays the history
as a transcript. Calls without tools (compaction summaries, side questions,
helpers) run as one-shot sessions.

Host tools are served to the SDK as an in-process MCP server; when the model
calls one, the sidecar reports the turn to ARTEX and holds the call open until
ARTEX has executed the tool (through its usual sandbox and approval gates) and
sends the result back. If the CLI ever runs a turn that ARTEX did not ask for,
or the model calls any tool that is not one of ARTEX's (the CLI's own tools are
removed and also denied by name), the session is torn down and rebuilt on the
next call. A local failure of the bridge (the sidecar exiting, the CLI falling
out of step) is retried once on a fresh session when nothing has been streamed
yet. Every rebuild is logged at info level with its reason, and each session
logs its turns, tool calls, rebuild count and token usage (cache reads and
writes included) when it closes.

![One tool-use turn and its continuation](diagrams/claude-bridge-sequence.svg)

The protocol between ARTEX and the sidecar is in
`sidecar/claude-bridge/PROTOCOL.md`; the classes on both sides are in
[diagrams/claude-bridge-classes.svg](diagrams/claude-bridge-classes.svg), and the
design notes (in Chinese) in [claude-oauth-design.zh.md](claude-oauth-design.zh.md).
The diagrams are generated by `docs/diagrams/gen_bridge_diagrams.py`.

## Differences from a direct API provider

- **Prompt caching is lost on every session rebuild.** A rebuild sends the whole
  history again as one new message, which is cache-written in full. Compaction,
  a tool set change and a restart each cost one rebuild; steady tool loops do
  not.
- **Thinking from earlier turns is not replayed.** Signed thinking blocks cannot
  be carried into a new session, so a rebuilt session sees earlier reasoning
  only through the visible text and tool calls.
- **The history in a rebuilt session is a transcript.** Earlier turns arrive as
  text inside one user message (roles, text, tool calls with ids and inputs, tool
  results), not as native turns. Models follow it well, but it is not identical.
- **The CLI adds its own system text.** Every request carries a short billing
  header, a one-line Agent SDK identity, an environment note (an empty temporary
  working directory, the OS and the date) and a reminder that includes the
  account's email address. None of this can be turned off from the SDK.
- **Subscription limits are shared** by the planner, every worker, the main
  agent, chat, side questions and anything else using the same Claude account,
  including your own interactive use of Claude.
- **Not applied:** the profile's rate limits, custom session header, custom
  User-Agent, temperature and stop sequences, and the connection retry settings
  (the CLI retries on its own). The per-reply output cap is applied when a
  session opens.
- **Recording.** Token usage is recorded as for other providers. With LLM
  recording on, the raw request/response of a call is the protocol command sent
  to the sidecar (with the token redacted) and the sidecar's event lines, not the HTTP exchange with the
  API: the CLI's own request body (including the text it adds), its HTTP status
  codes and headers, and its internal retries are not visible to ARTEX.
- **Resources.** Each live session is one Claude Code CLI process (plus one
  Node sidecar for all of them); parallel workers mean parallel CLI processes.
