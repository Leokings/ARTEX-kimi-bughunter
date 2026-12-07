package agent

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"iter"
	"log/slog"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/Autumn-27/artex/llmrec"
	"github.com/Autumn-27/norma/llm"
	"github.com/Autumn-27/norma/transcript"
)

// Must match PROTOCOL_VERSION in sidecar/claude-bridge/src/protocol.ts.
const bridgeProtocolVersion = 4

const (
	defaultClaudeOAuthModel  = "opus"
	defaultClaudeOAuthEffort = "high"
)

type bridgeThinking struct {
	Type    string `json:"type"`
	Display string `json:"display,omitempty"`
}

type bridgeTool struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	InputSchema map[string]any `json:"input_schema"`
}

type bridgeSessionOptions struct {
	Model           string          `json:"model,omitempty"`
	System          string          `json:"system"`
	Tools           []bridgeTool    `json:"tools"`
	Thinking        *bridgeThinking `json:"thinking,omitempty"`
	Effort          string          `json:"effort,omitempty"`
	MaxOutputTokens int             `json:"max_output_tokens,omitempty"`
	Proxy           string          `json:"proxy,omitempty"`
	OAuthToken      string          `json:"oauth_token,omitempty"`
}

type bridgeOpenCmd struct {
	Type    string               `json:"type"`
	Session string               `json:"session"`
	Turn    string               `json:"turn"`
	Options bridgeSessionOptions `json:"options"`
	Prompt  []bridgeText         `json:"prompt"`
}

type bridgeContinueCmd struct {
	Type        string             `json:"type"`
	Session     string             `json:"session"`
	Turn        string             `json:"turn"`
	ToolResults []bridgeToolResult `json:"tool_results,omitempty"`
	Prompt      []bridgeText       `json:"prompt,omitempty"`
}

type bridgeSessionCmd struct {
	Type    string `json:"type"`
	Session string `json:"session"`
}

type claudeBridgeProvider struct {
	host       *bridgeHost
	model      string
	thinking   string
	effort     string
	proxy      string
	token      string
	credential string

	mu       sync.Mutex
	sessions map[string]*bridgeSession
	gone     map[string]bridgeGone
	demoted  map[string]bridgeDemotion
}

type bridgeGone struct {
	why      string
	rebuilds int
	at       time.Time
}

type bridgeSession struct {
	owner   *claudeBridgeProvider
	host    *bridgeHost
	key     string
	id      string
	gen     uint64
	optsFP  bridgeOptionsFP
	model   string
	demoted bool

	mu       sync.Mutex
	busy     bool
	dead     bool
	opened   bool
	lastUsed time.Time
	synced   []string
	pending  []string

	rebuilds    int
	openedFor   string
	turns       int
	toolCalls   int
	usage       llm.Usage
	initTools   []string
	initModel   string
	closeLogged bool
}

func (s *bridgeSession) isBusy() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.busy
}

func (s *bridgeSession) lastUse() time.Time {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.lastUsed
}

var bridgeEffortLevels = map[string]bool{"low": true, "medium": true, "high": true, "xhigh": true, "max": true}

func newClaudeOAuthProvider(c Config) (llm.Provider, error) {
	return newClaudeBridgeProvider(c, sharedBridgeHost())
}

func validateClaudeBridgeProxy(proxy string) error {
	if proxy == "" {
		return nil
	}
	// Never quote the proxy: it may carry credentials.
	u, err := url.Parse(proxy)
	if err != nil || u.Host == "" {
		return errors.New("claude-oauth: proxy address is not a valid URL")
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return errors.New("claude-oauth: the Claude CLI supports http and https proxies only")
	}
	return nil
}

func newClaudeBridgeProvider(c Config, host *bridgeHost) (*claudeBridgeProvider, error) {
	proxy := strings.TrimSpace(c.Proxy)
	if err := validateClaudeBridgeProxy(proxy); err != nil {
		return nil, err
	}
	token := strings.TrimSpace(c.APIKey)
	effort := strings.ToLower(strings.TrimSpace(c.ReasoningEffort))
	switch {
	case effort == "":
		effort = defaultClaudeOAuthEffort
	case !bridgeEffortLevels[effort]:
		effort = ""
	}
	model := strings.TrimSpace(c.Model)
	if model == "" {
		model = defaultClaudeOAuthModel
	}
	return &claudeBridgeProvider{
		host:       host,
		model:      model,
		thinking:   strings.TrimSpace(c.ThinkingType),
		effort:     effort,
		proxy:      proxy,
		token:      token,
		credential: ClaudeCredentialKey(token),
		sessions:   map[string]*bridgeSession{},
		gone:       map[string]bridgeGone{},
		demoted:    map[string]bridgeDemotion{},
	}, nil
}

func (p *claudeBridgeProvider) sessionOptions(req llm.CompletionRequest, token string) bridgeSessionOptions {
	o := bridgeSessionOptions{Model: p.model, Effort: p.effort, MaxOutputTokens: req.MaxTokens, Proxy: p.proxy, OAuthToken: token}
	var segs []string
	for _, s := range req.System {
		if s = strings.TrimSpace(s); s != "" {
			segs = append(segs, s)
		}
	}
	o.System = strings.Join(segs, "\n\n")
	o.Tools = make([]bridgeTool, 0, len(req.Tools))
	for _, t := range req.Tools {
		schema := t.InputSchema
		if schema == nil {
			schema = map[string]any{"type": "object", "properties": map[string]any{}}
		}
		o.Tools = append(o.Tools, bridgeTool{Name: t.Name, Description: t.Description, InputSchema: schema})
	}
	thinking := p.thinking
	if req.Thinking != "" {
		thinking = req.Thinking
	}
	switch thinking {
	case "enabled":
		o.Thinking = &bridgeThinking{Type: "adaptive", Display: "summarized"}
	case "disabled":
		o.Thinking = &bridgeThinking{Type: "disabled"}
	}
	return o
}

func (p *claudeBridgeProvider) Stream(ctx context.Context, req llm.CompletionRequest) iter.Seq2[llm.StreamEvent, error] {
	return func(yield func(llm.StreamEvent, error) bool) {
		if err := p.run(ctx, req, yield); err != nil {
			yield(llm.StreamEvent{}, pinBridgeError(err))
		}
	}
}

func (p *claudeBridgeProvider) Complete(ctx context.Context, req llm.CompletionRequest) (llm.Message, string, llm.Usage, error) {
	acc := llm.NewAccumulator()
	for ev, err := range p.Stream(ctx, req) {
		if err != nil {
			return llm.Message{}, "", acc.Usage, err
		}
		acc.Add(ev)
	}
	return acc.Message(), acc.StopReason, acc.Usage, nil
}

type bridgeTurn struct {
	s      *bridgeSession
	cmd    any
	turnID string
	cont   bool
}

type bridgeCallProgress struct {
	emitted bool
	output  bool
}

func (p *claudeBridgeProvider) run(ctx context.Context, req llm.CompletionRequest, yield func(llm.StreamEvent, error) bool) error {
	hist := normalizeBridgeHistory(req.Messages)
	if len(hist) == 0 {
		return errors.New("claude-oauth: the request has no messages")
	}
	token, err := resolveClaudeToken(p.token)
	if err != nil {
		return err
	}
	opts := p.sessionOptions(req, token)
	digests := bridgeHistoryDigests(hist)
	key := transcript.SessionIDFrom(ctx)
	persistent := key != "" && len(req.Tools) > 0
	capt := llmrec.CaptureFrom(ctx)
	if held := p.host.quotas.of(p.credential).check(time.Now()); held != nil {
		return held
	}
	var prog bridgeCallProgress
	retryWhy, override := "", ""
	localRetried, refusalSwitched := false, false
	for {
		proc, err := p.host.ensure(ctx)
		if err != nil {
			return err
		}
		opts.Model = p.callModel(key, override)
		fp := bridgeOptionsDigest(opts, p.credential)
		t := p.plan(key, persistent, proc.gen, fp, opts, hist, digests, retryWhy)
		retry, stopped, err := p.turn(ctx, proc, t, digests, capt, yield, &prog)
		if stopped || err == nil {
			return nil
		}
		var refused *bridgeRefusalError
		if errors.As(err, &refused) {
			inPlace := !prog.output && !refusalSwitched && ctx.Err() == nil
			if to, why := p.onRefusal(key, opts.Model, refused, inPlace); to != "" && inPlace {
				refusalSwitched, override, retryWhy = true, to, why
				continue
			}
			return err
		}
		if retry != "" && !prog.emitted && !localRetried && ctx.Err() == nil {
			localRetried, retryWhy = true, retry
			continue
		}
		return err
	}
}

func (p *claudeBridgeProvider) plan(key string, persistent bool, gen uint64, fp bridgeOptionsFP, opts bridgeSessionOptions, hist []llm.Message, digests []string, retryWhy string) bridgeTurn {
	turnID := p.host.nextID("t")
	if !persistent {
		return p.openTurn(p.newSession("", gen, fp, opts.Model), turnID, opts, hist)
	}
	p.mu.Lock()
	old := p.sessions[key]
	why := ""
	if old != nil {
		old.mu.Lock()
		if old.busy {
			old.mu.Unlock()
			p.mu.Unlock()
			return p.openTurn(p.newSession("", gen, fp, opts.Model), turnID, opts, hist)
		}
		why = bridgeRebuildReason(old, gen, fp, digests)
		if why == "" {
			if results, prompt, ok := bridgeDelta(hist[len(hist)-1], old.pending); ok {
				old.busy = true
				old.lastUsed = time.Now()
				old.mu.Unlock()
				p.mu.Unlock()
				cmd := bridgeContinueCmd{Type: "continue", Session: old.id, Turn: turnID, ToolResults: results, Prompt: prompt}
				return bridgeTurn{s: old, cmd: cmd, turnID: turnID, cont: true}
			}
			why = "the new message does not continue the session"
		}
		old.mu.Unlock()
	}
	s := p.newSession(key, gen, fp, opts.Model)
	if old != nil {
		s.rebuilds = old.rebuilds + 1
	} else if g, ok := p.gone[key]; ok {
		s.rebuilds, why = g.rebuilds+1, g.why
	}
	delete(p.gone, key)
	if retryWhy != "" {
		why = retryWhy
	}
	s.openedFor = why
	p.sessions[key] = s
	p.mu.Unlock()
	if old != nil {
		p.retire(old, "replaced: "+why, false)
	}
	if why != "" {
		slog.Info("[claude-bridge] rebuilding session", "key", key, "session", s.id, "reason", why, "rebuild", s.rebuilds, "messages", len(hist))
	}
	p.host.track(s)
	return p.openTurn(s, turnID, opts, hist)
}

func bridgeRebuildReason(old *bridgeSession, gen uint64, fp bridgeOptionsFP, digests []string) string {
	switch {
	case old.dead:
		return "the session was closed"
	case old.gen != gen:
		return "the sidecar restarted"
	case old.optsFP != fp:
		return old.optsFP.changed(fp)
	case len(digests) != len(old.synced)+1 || !sameDigests(digests[:len(old.synced)], old.synced):
		return "history diverged (compaction, a resumed run or an edited transcript)"
	}
	return ""
}

func (p *claudeBridgeProvider) newSession(key string, gen uint64, fp bridgeOptionsFP, model string) *bridgeSession {
	return &bridgeSession{owner: p, host: p.host, key: key, id: p.host.nextID("s"), gen: gen, optsFP: fp, model: model, demoted: model != p.model, busy: true, lastUsed: time.Now()}
}

func (p *claudeBridgeProvider) openTurn(s *bridgeSession, turnID string, opts bridgeSessionOptions, hist []llm.Message) bridgeTurn {
	cmd := bridgeOpenCmd{Type: "open", Session: s.id, Turn: turnID, Options: opts, Prompt: bridgeSeedPrompt(hist)}
	return bridgeTurn{s: s, cmd: cmd, turnID: turnID}
}

func sameDigests(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func (p *claudeBridgeProvider) turn(ctx context.Context, proc *bridgeProc, t bridgeTurn, digests []string, capt *llmrec.Capture, yield func(llm.StreamEvent, error) bool, prog *bridgeCallProgress) (retry string, stopped bool, err error) {
	s := t.s
	var raw bytes.Buffer
	status := 0
	defer func() {
		if capt != nil {
			rc := capt.TeeResponse(status, io.NopCloser(bytes.NewReader(raw.Bytes())))
			_, _ = io.Copy(io.Discard, rc)
		}
	}()
	sub, err := p.host.subscribe(proc, s.id)
	if err != nil {
		p.forget(s, "the sidecar exited")
		return "the sidecar exited", false, err
	}
	defer p.host.unsubscribe(s.id, sub)
	capt.SetRequest(bridgeCaptureBody(t.cmd))
	if !t.cont {
		s.mu.Lock()
		s.opened = true
		s.mu.Unlock()
		p.host.bindCredential(proc.gen, s.id, p.credential)
	}
	if err := proc.send(t.cmd); err != nil {
		p.forget(s, "the sidecar exited")
		return "the sidecar exited", false, err
	}
	acc := llm.NewAccumulator()
	for {
		ev, err := sub.next(ctx)
		if err != nil {
			p.account(s, acc.Usage)
			if ctx.Err() != nil {
				p.abandon(s, "the call was cancelled")
				return "", false, ctx.Err()
			}
			p.forget(s, "the sidecar exited")
			return "the sidecar exited", false, err
		}
		if ev.Turn != "" && ev.Turn != t.turnID {
			continue
		}
		raw.Write(ev.raw)
		switch ev.Type {
		case "stream":
			se, ok := translateBridgeEvent(ev.Event)
			if !ok {
				continue
			}
			acc.Add(se)
			prog.emitted = true
			if se.Type != llm.SEMessageStart {
				prog.output = true
			}
			if !yield(se, nil) {
				p.account(s, acc.Usage)
				p.abandon(s, "the caller stopped reading")
				return "", true, nil
			}
		case "session_init":
			p.noteInit(s, ev.Tools, ev.Model)
		case "turn_done":
			status = 200
			s.mu.Lock()
			s.turns++
			s.toolCalls += len(ev.ToolUseIDs)
			s.mu.Unlock()
			p.account(s, acc.Usage)
			p.finish(s, digests, acc.Message(), ev.ToolUseIDs)
			return "", false, nil
		case "turn_error":
			be := ev.Error
			if be == nil {
				be = &bridgeError{Kind: "unknown", Message: "turn failed"}
			}
			p.account(s, acc.Usage)
			p.forget(s, "turn failed: "+be.Kind)
			status = be.Status
			if be.Kind == "quota_exhausted" {
				return "", false, p.host.quotas.of(p.credential).exhausted(be, time.Now())
			}
			if bridgeLocalFailure(be.Kind) || (t.cont && be.Kind == "bad_request") {
				return "previous attempt failed: " + be.Kind, false, be.err()
			}
			return "", false, be.err()
		case "session_closed":
			p.account(s, acc.Usage)
			p.forget(s, "closed by the sidecar: "+scrubBridgeText(ev.Reason))
			return "session closed: " + scrubBridgeText(ev.Reason), false, fmt.Errorf("claude-oauth: session_ended: %s", scrubBridgeText(ev.Reason))
		case "error":
			p.account(s, acc.Usage)
			p.abandon(s, "protocol error")
			return "", false, fmt.Errorf("claude-oauth: bridge: %s", scrubBridgeText(ev.Message))
		}
	}
}

func bridgeLocalFailure(kind string) bool {
	switch kind {
	case "desync", "stream_restarted", "unstreamed", "session_ended", "unknown":
		return true
	}
	return false
}

func (p *claudeBridgeProvider) noteInit(s *bridgeSession, tools []string, model string) {
	s.mu.Lock()
	s.initTools, s.initModel = append([]string(nil), tools...), model
	s.mu.Unlock()
	var foreign []string
	for _, t := range tools {
		if !strings.HasPrefix(t, bridgeToolPrefix) {
			foreign = append(foreign, t)
		}
	}
	if len(foreign) > 0 {
		slog.Warn("[claude-bridge] the CLI session offers tools that are not ARTEX tools", "session", s.id, "tools", foreign)
	}
}

const bridgeToolPrefix = "mcp__artex__"

func (p *claudeBridgeProvider) account(s *bridgeSession, u llm.Usage) {
	s.mu.Lock()
	s.usage.Add(u)
	s.mu.Unlock()
}

func (p *claudeBridgeProvider) finish(s *bridgeSession, digests []string, reply llm.Message, toolUseIDs []string) {
	if s.key == "" {
		s.mu.Lock()
		s.dead, s.busy = true, false
		s.mu.Unlock()
		p.logClose(s, "one-shot call done")
		p.host.sendAsync(s.gen, bridgeSessionCmd{Type: "close", Session: s.id})
		return
	}
	synced := append(append([]string(nil), digests...), bridgeHistoryDigests(normalizeBridgeHistory([]llm.Message{reply}))...)
	s.mu.Lock()
	s.synced = synced
	s.pending = append([]string(nil), toolUseIDs...)
	s.busy = false
	s.lastUsed = time.Now()
	dead := s.dead
	s.mu.Unlock()
	if !dead {
		p.host.track(s) // the idle reaper may have untracked it while it was busy
	}
}

func (p *claudeBridgeProvider) abandon(s *bridgeSession, why string) {
	p.forget(s, "interrupted: "+why)
	p.host.sendAsync(s.gen, bridgeSessionCmd{Type: "interrupt", Session: s.id})
}

func (p *claudeBridgeProvider) forget(s *bridgeSession, why string) {
	s.mu.Lock()
	s.dead, s.busy = true, false
	s.mu.Unlock()
	p.mu.Lock()
	if s.key != "" && p.sessions[s.key] == s {
		delete(p.sessions, s.key)
		p.rememberGone(s, why)
	}
	p.mu.Unlock()
	p.host.untrack(s)
	p.logClose(s, why)
}

func (p *claudeBridgeProvider) rememberGone(s *bridgeSession, why string) {
	if len(p.gone) >= 256 {
		cutoff := time.Now().Add(-p.host.idle)
		for k, g := range p.gone {
			if g.at.Before(cutoff) {
				delete(p.gone, k)
			}
		}
		if len(p.gone) >= 256 {
			p.gone = map[string]bridgeGone{}
		}
	}
	p.gone[s.key] = bridgeGone{why: why, rebuilds: s.rebuilds, at: time.Now()}
}

func (p *claudeBridgeProvider) logClose(s *bridgeSession, why string) {
	s.mu.Lock()
	if s.closeLogged {
		s.mu.Unlock()
		return
	}
	s.closeLogged = true
	attrs := []any{"session", s.id, "key", s.key, "reason", why, "turns", s.turns, "tool_calls", s.toolCalls,
		"rebuilds", s.rebuilds, "opened_for", s.openedFor, "model", s.model, "demoted", s.demoted,
		"input_tokens", s.usage.InputTokens, "output_tokens", s.usage.OutputTokens,
		"cache_read_tokens", s.usage.CacheReadTokens, "cache_write_tokens", s.usage.CacheWriteTokens}
	oneShot := s.key == ""
	s.mu.Unlock()
	if oneShot {
		slog.Debug("[claude-bridge] session closed", attrs...)
		return
	}
	slog.Info("[claude-bridge] session closed", attrs...)
}

func (p *claudeBridgeProvider) retire(s *bridgeSession, reason string, onlyIdle bool) {
	s.mu.Lock()
	if onlyIdle && s.busy {
		s.mu.Unlock()
		return
	}
	wasDead, opened := s.dead, s.opened
	s.dead = true
	s.mu.Unlock()
	p.mu.Lock()
	if s.key != "" && p.sessions[s.key] == s {
		delete(p.sessions, s.key)
		if onlyIdle {
			p.rememberGone(s, reason)
		}
		if reason == bridgeIdleReap {
			delete(p.demoted, s.key)
		}
	}
	p.mu.Unlock()
	p.host.untrack(s)
	if !wasDead && opened {
		p.logClose(s, reason)
		p.host.sendAsync(s.gen, bridgeSessionCmd{Type: "close", Session: s.id})
	}
}

func (e *bridgeError) err() error {
	msg := scrubBridgeText(strings.TrimSpace(e.Message))
	switch e.Kind {
	case "quota_exhausted":
		detail := "quota exhausted"
		if e.LimitType != "" {
			detail += ", " + scrubBridgeText(e.LimitType) + " window"
		}
		if e.ResetsAt > 0 {
			detail += ", resets " + time.Unix(e.ResetsAt, 0).UTC().Format(time.RFC3339)
		}
		return fmt.Errorf("claude-oauth: status 402: Claude subscription usage limit reached (%s)", detail)
	case "auth":
		return &ClaudeAuthError{msg: fmt.Sprintf("claude-oauth: status 401: Claude rejected the token (%s); paste a new token from `claude setup-token` into the profile's CLAUDE_CODE_OAUTH_TOKEN field.", msg)}
	case "refusal":
		return newBridgeRefusalError(e)
	}
	if e.Status > 0 {
		return fmt.Errorf("claude-oauth: status %d: %s: %s", e.Status, e.Kind, msg)
	}
	return fmt.Errorf("claude-oauth: %s: %s", e.Kind, msg)
}

type ClaudeAuthError struct{ msg string }

func (e *ClaudeAuthError) Error() string { return e.msg }

func IsClaudeAuthError(err error) bool {
	var ae *ClaudeAuthError
	return errors.As(err, &ae)
}

func bridgeCaptureBody(cmd any) string {
	if open, ok := cmd.(bridgeOpenCmd); ok && open.Options.OAuthToken != "" {
		open.Options.OAuthToken = "<redacted>"
		cmd = open
	}
	body, err := json.Marshal(cmd)
	if err != nil {
		return ""
	}
	return string(body)
}

type bridgeUsage struct {
	InputTokens              int `json:"input_tokens"`
	OutputTokens             int `json:"output_tokens"`
	CacheReadInputTokens     int `json:"cache_read_input_tokens"`
	CacheCreationInputTokens int `json:"cache_creation_input_tokens"`
}

func (u bridgeUsage) norm() llm.Usage {
	return llm.Usage{
		InputTokens:      u.InputTokens + u.CacheReadInputTokens + u.CacheCreationInputTokens,
		OutputTokens:     u.OutputTokens,
		CacheReadTokens:  u.CacheReadInputTokens,
		CacheWriteTokens: u.CacheCreationInputTokens,
	}
}

func translateBridgeEvent(raw json.RawMessage) (llm.StreamEvent, bool) {
	var f struct {
		Type         string `json:"type"`
		ContentBlock struct {
			Type string `json:"type"`
			ID   string `json:"id"`
			Name string `json:"name"`
			Data string `json:"data"`
		} `json:"content_block"`
		Delta struct {
			Type        string `json:"type"`
			Text        string `json:"text"`
			PartialJSON string `json:"partial_json"`
			Thinking    string `json:"thinking"`
			Signature   string `json:"signature"`
			StopReason  string `json:"stop_reason"`
		} `json:"delta"`
		Usage   *bridgeUsage `json:"usage"`
		Message struct {
			Usage *bridgeUsage `json:"usage"`
		} `json:"message"`
	}
	if err := json.Unmarshal(raw, &f); err != nil {
		return llm.StreamEvent{}, false
	}
	switch f.Type {
	case "message_start":
		ev := llm.StreamEvent{Type: llm.SEMessageStart}
		if f.Message.Usage != nil {
			ev.Usage = f.Message.Usage.norm()
			ev.Usage.OutputTokens = 0
		}
		return ev, true
	case "content_block_start":
		switch f.ContentBlock.Type {
		case "tool_use":
			return llm.StreamEvent{Type: llm.SEToolUseStart, ToolID: f.ContentBlock.ID, ToolName: f.ContentBlock.Name}, true
		case "redacted_thinking":
			return llm.StreamEvent{Type: llm.SERedactedThinking, Text: f.ContentBlock.Data}, true
		}
	case "content_block_delta":
		switch f.Delta.Type {
		case "text_delta":
			return llm.StreamEvent{Type: llm.SETextDelta, Text: f.Delta.Text}, true
		case "thinking_delta":
			return llm.StreamEvent{Type: llm.SEThinkingDelta, Text: f.Delta.Thinking}, true
		case "signature_delta":
			return llm.StreamEvent{Type: llm.SEThinkingSignature, Text: f.Delta.Signature}, true
		case "input_json_delta":
			return llm.StreamEvent{Type: llm.SEToolInputJSON, Text: f.Delta.PartialJSON}, true
		}
	case "message_delta":
		ev := llm.StreamEvent{Type: llm.SEMessageDelta, StopReason: f.Delta.StopReason}
		if f.Usage != nil {
			ev.Usage = f.Usage.norm()
		}
		return ev, true
	case "message_stop":
		return llm.StreamEvent{Type: llm.SEMessageStop}, true
	}
	return llm.StreamEvent{}, false
}
