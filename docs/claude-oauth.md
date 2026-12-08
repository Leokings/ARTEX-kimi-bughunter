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
   printed token is the only login ARTEX uses: paste it into the profile's
   `CLAUDE_CODE_OAUTH_TOKEN` field (step 3; stored encrypted like an API key),
   or put it in `.env` as `CLAUDE_CODE_OAUTH_TOKEN=...` for every profile that
   has no token of its own (`docker-compose.yml` passes it to the `artex`
   service; a new value takes a restart). A profile's token wins over the
   server's. With neither, calls fail with a 401 before the sidecar starts; a
   `claude` login of the machine is never used. The token is a credential of
   your Claude account: keep `.env` private. ARTEX reads the server token at
   startup and removes it from its own environment with its other startup
   secrets, so agent shells, tools and MCP servers do not inherit it. The
   sidecar gets no token in its environment either: each session's token
   travels in the command that opens it, and every Claude Code process runs
   with a private, empty config directory.
2. **Make sure the sidecar is available.** The Docker image builds and installs
   it at `/app/claude-bridge`. In a source checkout, build it once:
   `cd sidecar/claude-bridge && npm ci && npm run build` (Node 22). ARTEX finds
   it next to the binary (`claude-bridge/` or `sidecar/claude-bridge/`) or
   under the working directory; `ARTEX_CLAUDE_BRIDGE_DIR` overrides the
   location and `ARTEX_CLAUDE_BRIDGE_NODE` the Node executable.
3. **Create a profile.** System → LLM Profiles → New, format *Claude OAuth*.
   Paste the token into `CLAUDE_CODE_OAUTH_TOKEN` (write-only; leave it empty to
   use the server's, or tick *Remove the saved token* to go back to it). The
   model defaults to `opus` (the Claude CLI's alias for the newest Opus) and
   the reasoning effort to `high`, for every role that runs on the profile
   (planner, workers, main agent, chat, helpers); any other full model ID or a
   CLI alias (`sonnet`, `haiku`) and any effort level can be set instead. The
   model picker lists the models the Anthropic Models API (`GET /v1/models`,
   through the profile's proxy) returns for the token, or Claude Code's own
   list when that request fails or returns nothing. Thinking *Enabled* maps to adaptive thinking with summarized
   display, *Disabled* turns it off. *Test connection* makes one real call. For
   an environment-only setup, `ARTEX_LLM_PROVIDER=claude-oauth` and optionally
   `ARTEX_LLM_MODEL` (same defaults).
4. **Know what happens at the limit.** A subscription's work never moves to
   another profile: not through the failover pool, not through a task's
   profile chain, not through a circuit breaker. When a window is used up,
   close to it, or the subscription starts serving requests from paid extra
   usage, the task stops at a clean point and waits for the window to reset,
   then resumes on its own (next section). Do not add an API-key profile as a
   fallback for this; if one exists, the subscription profile is still the end
   of every chain it is in.

Other settings: `ARTEX_CLAUDE_BRIDGE_IDLE` (default `30m`) closes sessions and
stops the sidecar after that much inactivity; `ARTEX_CLAUDE_BRIDGE_MAX_SESSIONS`
(default 16) caps live sessions, closing the least recently used idle one;
`ARTEX_CLAUDE_BRIDGE_QUOTA_STOP` (default `0.9`) is the share of a usage window
at which new work stops (a fraction, or a percentage such as `85`; `1` stops
only at the hard limit or on extra usage); `ARTEX_CLAUDE_BRIDGE_REFUSAL_FALLBACK`
(default `claude-opus-5`, `off` to disable) is the model a conversation moves
to when a safeguard refuses a turn (see below). A profile proxy must be `http://` or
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
- the reported usage of the window reaches `ARTEX_CLAUDE_BRIDGE_QUOTA_STOP`
  (default 90%). The CLI reports usage only for the currently limiting window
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

The dashboard's *Claude subscription usage* panel shows the five-hour window,
the weekly window and the Fable weekly window: percent used, when each resets,
and when the reading was taken. It polls every 30 seconds and on window focus.
The data comes from `GET /api/llm/claude-usage` (any signed-in user), which
the backend answers from Claude's OAuth usage endpoint
(`https://api.anthropic.com/api/oauth/usage`). That endpoint requires the
`user:profile` scope, which an interactive `claude` login has and a
`claude setup-token` token does not (it answers 403
`oauth_scope_insufficient`). The backend therefore reads the token from, in
order:

1. the Claude CLI login file named by `ARTEX_CLAUDE_LOGIN_FILE` (a
   `.credentials.json`), if it holds a login;
2. the server's `CLAUDE_CODE_OAUTH_TOKEN` if set, otherwise the machine login
   in `$CLAUDE_CONFIG_DIR/.credentials.json` (default
   `~/.claude/.credentials.json`). This order is the panel's only; model calls
   never use a machine login.

With Docker, set `ARTEX_CLAUDE_LOGIN_FILE` in `.env` to the host's login file
(for example `C:/Users/you/.claude/.credentials.json` or
`/home/you/.claude/.credentials.json`): compose mounts it read-only at
`/run/artex/claude-login.json` and the panel reads it there on every refresh.
Left unset, `/dev/null` is mounted and the panel uses the second source.
ARTEX only reads the file. Its access token lasts a few hours and the `claude`
CLI on the host refreshes it when it runs; once it has expired the panel keeps
the last reading, marked stale, and says the login has expired. Model calls
are not affected: they keep using `CLAUDE_CODE_OAUTH_TOKEN`.

The request goes through the claude-oauth profile's proxy, if one is set. The
token stays on the server and is never logged.

```jsonc
{
  "status": "ok",              // "ok": windows hold data; "unavailable": none
  "reason": "rate_limited",    // only when the latest attempt failed; also no_credentials,
                               // login_expired, unauthorized, forbidden, upstream_error, network_error
  "error": "usage endpoint returned HTTP 429: ...",
  "source": "env",             // env | login
  "stale": true,               // windows are from an earlier successful read
  "fetched_at": "2026-12-06T18:00:00Z",
  "checked_at": "2026-12-06T18:01:00Z",
  "next_refresh_at": "2026-12-06T19:01:00Z",
  "windows": {
    "five_hour": {"available": true, "utilization": 37, "resets_at": "2026-12-06T21:00:00Z"},
    "seven_day": {"available": true, "utilization": 12.5, "resets_at": "2026-12-10T08:00:00Z"},
    "fable": {"available": false, "utilization": null, "resets_at": null}
  }
}
```

`utilization` is a percentage (0-100). A window Claude does not report is
`available: false` and shows as unavailable, not as 0%. The rows map from the
upstream `five_hour`, `seven_day` and the `limits[]` entry with
`kind: "weekly_scoped"` and `scope.model.display_name: "Fable"` (its
`percent`), the fields the Claude CLI's own `/usage` screen reads. The backend
reads upstream at most once a minute however many dashboards are open, and the
endpoint rate-limits hard: after a 429 it waits for `Retry-After` (capped at an
hour), and after a 401 or 403 for five minutes, and serves the last good
reading marked stale in the meantime. With only a `claude setup-token` token
the panel shows the 403 and how to fix it (`ARTEX_CLAUDE_LOGIN_FILE`).
The task holds described above do not depend on this panel.

## When a safeguard refuses a turn

When the model's safeguards stop a reply (stop reason `refusal`, for example a
reply flagged by the cyber safeguards), ARTEX does not take the refused reply
as an answer. It moves that conversation to the refusal fallback model,
`ARTEX_CLAUDE_BRIDGE_REFUSAL_FALLBACK` (default `claude-opus-5`, Opus 5; the
profile default is `opus`, the newest Opus), in the same profile and on the same
subscription. Effort, thinking, tools and system prompt stay as the profile
sets them; the conversation is rebuilt on the new model from ARTEX's own
history, which does not contain the refused reply.

- If nothing of the refused reply had been streamed yet, the switch happens
  inside the same call and the caller never sees the refusal.
- Otherwise the call fails, and the usual bounded retries reissue it on the
  new model: the task router's retry on the same profile, or a worker's rerun
  after a model error.
- The conversation stays on the fallback model until its session is closed for
  inactivity (`ARTEX_CLAUDE_BRIDGE_IDLE`). Other conversations are not
  affected, a call without a session switches only itself, and a restart starts
  from the profile's model again.
- A refusal on the fallback model itself (a profile set to `claude-opus-5`, or a
  conversation that already moved), or any refusal with the setting `off`, is
  reported as an error. No other profile is ever used for it.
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
