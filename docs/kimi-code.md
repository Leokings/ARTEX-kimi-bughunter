# Running ARTEX on a Kimi Code subscription

This fork adds a **Kimi Code** option to the `claude-oauth` bridge. The bridge
already runs the real Claude Code CLI for every ARTEX role; Kimi Code's own docs
configure Claude Code by pointing it at Kimi's Anthropic-compatible endpoint, so
a Kimi Code profile is a `claude-oauth` profile with Kimi's base URL and your
Kimi Code API key. Sessions, tools, sandbox, approvals, budgets and evidence work
exactly as in [the Claude bridge](claude-oauth.md).

> **Read Kimi's terms first.** Kimi's Kimi Code community guidelines say the
> subscription is for personal, *interactive* use and name non-interactive
> automation as outside normal use; Kimi may limit concurrency or suspend
> accounts. ARTEX runs agents autonomously. You run this at your own risk. A
> pay-as-you-go Moonshot API key on the plain `anthropic` or `openai` format
> avoids the question entirely and needs no fork.

## Setup

1. Build and start ARTEX as in the [README](../README.md#quick-start-docker)
   (the sidecar is built into the image).
2. In the Kimi Code console, create an API key.
3. In ARTEX: **System → LLM Profiles → New**, format **Kimi Code
   (subscription)**.
   - **Kimi Code endpoint**: *International* (`https://api.kimi.ai/coding`) or
     *Mainland China* (`https://api.kimi.com/coding`). A key only works on the
     domain of its account.
   - **Kimi Code API key**: paste the key. It is stored encrypted, shown only as
     a hint, and sent only to the endpoint and proxy it was saved with.
   - **Model**: the picker lists Kimi's model IDs. The default is `k3.1-pro`.
     Type IDs exactly: Kimi runs an unknown ID on its fallback model without
     an error.
   - **Context window**: set it to match your plan (`1000` K for 1M-context
     plans, `256` K for Plus/Moderato), so ARTEX compacts in time.
4. **Test connection** makes one real call. Then bind the profile to the roles
   you want, or set it as active.

## What the bridge does differently on Kimi

| | Claude subscription | Kimi Code |
|---|---|---|
| CLI credential | `CLAUDE_CODE_OAUTH_TOKEN` | `ANTHROPIC_API_KEY` + `ANTHROPIC_BASE_URL` |
| Model list | Anthropic Models API | Kimi's fixed list, no request is made |
| Background model slots | Claude defaults | all pinned to the profile model |
| Telemetry / update checks to Anthropic | CLI default | off (`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`) |
| Refusal fallback | moves to `claude-opus-5` | none (Kimi serves no Claude model) |
| Thinking off | sent as `disabled` | never sent (K3.1 Pro rejects it with HTTP 400) |
| Usage panel and quota hold | from Claude rate-limit reports | not available: Kimi sends none |

Because Kimi sends no usage reports, ARTEX cannot pause a task before Kimi's
five-hour window runs out. When Kimi starts rejecting calls (HTTP 429, "You've
reached your concurrent request limit", or a used-up quota), the calls fail
like any rate-limited provider. Keep the planner and workers few, and use
ARTEX's run budgets (`ARTEX_TASK_BUDGET_TOKENS`, see `.env.example`) to cap a
task. If Extra Usage is on in your Kimi account, calls past the quota are billed.

## Other Anthropic-compatible coding plans

The same profile works with any `https` Anthropic-compatible endpoint: pick
**Kimi Code (subscription)**, then save the profile with a different base URL
through the API. Such a profile has no model list (type the ID) and no default
model.

## Files

```
agent/claude_bridge_endpoint.go     endpoint mode: Kimi URLs, model list, URL checks
agent/claude_bridge.go              base_url option, thinking rule, protocol v5
agent/claude_bridge_refusal.go      no refusal fallback on an endpoint
sidecar/claude-bridge/src/env.ts    CLI environment for an endpoint session
server/claude_oauth.go              model list and saved-key route per endpoint
web/src/app/(main)/system/llm/      Kimi Code option in the profile form
```
