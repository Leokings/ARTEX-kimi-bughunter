<div align="center">

<img src="web/public/logo.svg" width="84" alt="ARTEX logo" />

# ARTEX · Claude subscription bridge

**Upstream [ARTEX](https://github.com/BaaRai/ARTEX), plus a bridge that runs it on your Claude Code subscription.**

[Bridge guide](docs/claude-oauth.md) · [Sidecar protocol](sidecar/claude-bridge/PROTOCOL.md) · [Upstream ARTEX](https://github.com/BaaRai/ARTEX) · [Install guide](INSTALL.md)

</div>

---

> **中文简介**：这是 [BaaRai/ARTEX](https://github.com/BaaRai/ARTEX) 的 fork，只多了一层订阅桥接：
> 让 ARTEX 走 Claude Code 订阅的流量。新增一种 LLM 格式 `claude-oauth`，由一个 Node sidecar 驱动
> Claude Agent SDK（底下跑的是原版 Claude Code CLI），planner、worker、主代理和聊天全部用
> `claude setup-token` 拿到的订阅凭据，不再按 token 付 API 费。额度快用完时任务会在干净的节点挂起，
> 窗口重置后自己续跑，绝不切到付费 API。除此之外和上游完全一致，可以直接合并上游更新。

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
  and talks to it over stdio (JSON lines, [protocol v3](sidecar/claude-bridge/PROTOCOL.md)).
  One sidecar serves all sessions; each live session is one Claude Code CLI process.
- **Prompt cache survives.** ARTEX sends the whole conversation on every call. The provider
  remembers what each SDK session has already consumed and forwards only the new user message
  (tool results or text). Compaction, a tool-set change, a resumed run or a desynced session
  opens a new session that replays the history as a transcript.
- **ARTEX's tools only.** Host tools are served to the CLI as an in-process MCP server
  (`mcp__artex__<name>`); the CLI's built-in tools are removed and denied by name. A tool call is
  held open until ARTEX executes it through its usual sandbox and approval gates.
- **Quota-aware, never silently paid.** The CLI's rate-limit events drive a subscription hold.
  At `ARTEX_CLAUDE_BRIDGE_QUOTA_STOP` (default 90%) of the limiting window, on a used-up window,
  or once requests start being served from extra usage, no new call starts: workers block at a
  clean checkpoint, the planner pauses, the task timeout stops running, and the task resumes by
  itself after the reset. Subscription work never fails over to another profile.
- **Refusal fallback.** If a safeguard refuses a turn, that conversation moves to
  `ARTEX_CLAUDE_BRIDGE_REFUSAL_FALLBACK` (default `claude-opus-5`) on the same subscription,
  rebuilt from ARTEX's own history without the refused reply.
- **Usage panel.** The dashboard shows the five-hour, weekly and Fable weekly windows.

![One tool-use turn and its continuation](docs/diagrams/claude-bridge-sequence.svg)

> Read Anthropic's [legal and compliance page](https://code.claude.com/docs/en/legal-and-compliance)
> and your plan's terms before using subscription login this way. If in doubt, use an API-key
> profile; the rest of ARTEX works the same with any provider.

## Quick start (Docker)

```bash
git clone https://github.com/cos7/ARTEX-claude-bughunter.git
cd ARTEX-claude-bughunter
cp .env.example .env
#   POSTGRES_PASSWORD, ARTEX_RUNNER_TOKEN   as upstream
#   CLAUDE_CODE_OAUTH_TOKEN=...             run `claude setup-token` on a machine with a browser
#   ARTEX_CLAUDE_LOGIN_FILE=...             optional: host ~/.claude/.credentials.json, for the usage panel
docker compose build artex artex-runner
docker compose --profile build-only build artex-worker artex-egress-proxy
docker compose up -d
```

Then in the panel: **System → LLM Profiles → New**, format *Claude subscription (OAuth)*. The
default model is `claude-opus-5-5` at `high` effort; *Test connection* makes one real call.
Bind the profile to the roles you want, or set `ARTEX_LLM_PROVIDER=claude-oauth` for an
environment-only setup.

From source: build the sidecar once (`cd sidecar/claude-bridge && npm ci && npm run build`,
Node 22), log in with `claude`, then follow upstream's [install guide](INSTALL.md).
All settings (`ARTEX_CLAUDE_BRIDGE_*`) are in [docs/claude-oauth.md](docs/claude-oauth.md).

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
