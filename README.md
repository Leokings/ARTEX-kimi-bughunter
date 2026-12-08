<div align="center">

<img src="web/public/logo.svg" width="84" alt="ARTEX logo" />

# ARTEX · Claude and Kimi Code subscription bridge

**Upstream [ARTEX](https://github.com/BaaRai/ARTEX), plus a bridge that runs it on your Claude Code or Kimi Code subscription.**

> This repository is a fork of [cos7/ARTEX-claude-bughunter](https://github.com/cos7/ARTEX-claude-bughunter)
> that adds a **Kimi Code** profile option: the same Claude Code CLI bridge, pointed at Kimi's
> Anthropic-compatible endpoint with a Kimi Code API key. See the **[Kimi Code guide](docs/kimi-code.md)**,
> and read Kimi's terms: Kimi Code subscriptions are meant for interactive use.

[Kimi Code guide](docs/kimi-code.md) · [Bridge guide](docs/claude-oauth.md) · [Sidecar protocol](sidecar/claude-bridge/PROTOCOL.md) · [Upstream ARTEX](https://github.com/BaaRai/ARTEX) · [Install guide](INSTALL.md)

</div>


## What this is

ARTEX is a self-hosted, multi-agent penetration testing platform: a planner splits a goal into
intents, sandboxed workers run real tools, and findings stay bound to the traffic that proves
them. Upstream supports Anthropic/OpenAI-compatible APIs and Ollama, all billed per token.

This fork adds one thing: a **`claude-oauth` LLM format**. Each ARTEX role keeps a session in
the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview), which runs the
unmodified Claude Code CLI logged in with your subscription, so model calls count against your
Claude plan's usage windows instead of an API bill. Everything above the model call (tools,
sandbox, scope, approvals, budgets, compaction, evidence) is upstream ARTEX, unchanged.

Everything else in this repository is upstream. The fork tracks `BaaRai/ARTEX` and keeps its own
changes small so upstream releases merge cleanly; upstream's documentation applies as is
([architecture](docs/ARCHITECTURE.md), [sandbox](docs/SANDBOX.md), [operations](docs/OPS.md)).

![Bridge deployment view](docs/diagrams/bridge-deployment.svg)

## How the bridge works

- **Go provider + Node sidecar.** `agent/claude_bridge*.go` starts `sidecar/claude-bridge`
  and talks to it over stdio (JSON lines, [protocol v4](sidecar/claude-bridge/PROTOCOL.md)).
  One sidecar serves all sessions; each live session is one Claude Code CLI process.
- **Prompt cache survives.** ARTEX sends the whole conversation on every call. The provider
  remembers what each SDK session has already consumed and forwards only the new user message
  (tool results or text). Compaction, a tool-set change, a resumed run or a desynced session
  opens a new session that replays the history as a transcript.
- **ARTEX's tools only.** Host tools are served to the CLI as an in-process MCP server
  (`mcp__artex__<name>`); the CLI's built-in tools are removed and denied by name. A tool call is
  held open until ARTEX executes it through its usual sandbox and approval gates.
- **Quota-aware, never silently paid.** The CLI's rate-limit events drive a subscription hold.
  At 90% of the limiting window, on a used-up window,
  or once requests start being served from extra usage, no new call starts: workers block at a
  clean checkpoint, the planner pauses, the task timeout stops running, and the task resumes by
  itself after the reset. Subscription work never fails over to another profile.
- **Refusal fallback.** If a safeguard refuses a turn, that conversation moves to
  `claude-opus-5` on the same subscription,
  rebuilt from ARTEX's own history without the refused reply.
- **Usage panel.** The dashboard shows each subscription login's five-hour, weekly and other
  usage windows, read from the rate-limit reports that come with every Claude response.

![One tool-use turn and its continuation](docs/diagrams/claude-bridge-sequence.svg)

> Read Anthropic's [legal and compliance page](https://code.claude.com/docs/en/legal-and-compliance)
> and your plan's terms before using subscription login this way. If in doubt, use an API-key
> profile; the rest of ARTEX works the same with any provider.

## Quick start (Docker)

```bash
git clone https://github.com/Leokings/ARTEX-kimi-bughunter.git
cd ARTEX-kimi-bughunter
cp .env.example .env
#   POSTGRES_PASSWORD, ARTEX_RUNNER_TOKEN   as upstream
docker compose build artex artex-runner
docker compose --profile build-only build artex-worker artex-egress-proxy
docker compose up -d
```

Then in the panel: **System → LLM Profiles → New**, format *Claude OAuth*. Run
`claude setup-token` on a machine with a browser and paste the token into the profile's
`CLAUDE_CODE_OAUTH_TOKEN` field; tokens live only in profiles (no server-wide token, no
environment-only setup, never a machine `claude` login). The model picker lists what the
Anthropic Models API returns for the token. The default model is `opus` at `high` effort;
*Test connection* makes one real call. Bind the profile to the roles you want.

**Kimi Code instead:** pick format *Kimi Code (subscription)*, choose the International or
Mainland China endpoint, paste your Kimi Code API key, keep the default model `k3.1-pro` (or
pick another from the list), *Test connection*, and bind it. Details in [docs/kimi-code.md](docs/kimi-code.md).

From source: build the sidecar once (`cd sidecar/claude-bridge && npm ci && npm run build`,
Node 22), get a token with `claude setup-token`, then follow upstream's [install guide](INSTALL.md).
Details are in [docs/claude-oauth.md](docs/claude-oauth.md).

## What the fork changes

```
sidecar/claude-bridge/       Node sidecar driving the Claude Agent SDK
agent/claude_bridge*.go      claude-oauth provider: sessions, history diff, quota hold, refusal fallback
server/task_llm_wait.go      task waits on a held subscription, auto-resume after reset
server/claude_usage.go       usage panel backend
db/migrations_fork/          the fork's own schema track, applied after upstream's migrations
docs/claude-oauth*.md        user guide, design notes (Chinese), implementation notes
docs/diagrams/               diagrams, generated by gen_bridge_diagrams.py
```

Fork schema changes live in `db/migrations_fork/` with their own numbering and table
(`fork_schema_migrations`), so they never collide with upstream's migrations.

## Staying in sync with upstream

```bash
git remote add upstream https://github.com/BaaRai/ARTEX.git
git fetch upstream
git merge upstream/main
```

## License

AGPL-3.0, same as upstream. See [LICENSE](LICENSE).
