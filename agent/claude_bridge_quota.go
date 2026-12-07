package agent

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"strings"
	"sync"
	"time"
)

const (
	claudeQuotaStop         = 0.9
	claudeQuotaFallbackWait = 30 * time.Minute
	claudeQuotaResetGrace   = time.Minute
)

const (
	ClaudeQuotaExhausted  = "exhausted"
	ClaudeQuotaNearLimit  = "near_limit"
	ClaudeQuotaExtraUsage = "extra_usage"
	ClaudeQuotaManual     = "restored"
)

// Its text carries "status 402": IsQuotaExhaustedMessage and the retry filter read it.
type ClaudeQuotaError struct {
	Reason     string
	LimitType  string
	Used       float64
	Stop       float64
	ResetsAt   time.Time
	Until      time.Time
	Credential string
}

func (e *ClaudeQuotaError) Error() string {
	var b strings.Builder
	b.WriteString("claude-oauth: status 402: ")
	switch e.Reason {
	case ClaudeQuotaNearLimit:
		fmt.Fprintf(&b, "Claude subscription paused near its usage limit (%.0f%% of the %s window used, stop threshold %.0f%%", e.Used*100, e.window(), e.Stop*100)
	case ClaudeQuotaExtraUsage:
		fmt.Fprintf(&b, "Claude subscription paused: requests were being served from paid extra usage (%s window", e.window())
	default:
		b.WriteString("Claude subscription usage limit reached (quota exhausted")
		if e.LimitType != "" {
			b.WriteString(", " + e.LimitType + " window")
		}
	}
	if !e.ResetsAt.IsZero() {
		b.WriteString(", resets " + e.ResetsAt.UTC().Format(time.RFC3339))
	} else if !e.Until.IsZero() {
		b.WriteString(", reset time unknown, retrying after " + e.Until.UTC().Format(time.RFC3339))
	}
	b.WriteString("); no other LLM profile is used, work resumes after the reset")
	return b.String()
}

func (e *ClaudeQuotaError) window() string {
	if e.LimitType == "" {
		return "current"
	}
	return e.LimitType
}

func (e *ClaudeQuotaError) PinnedToProfile() bool { return true }

func ClaudeQuotaFrom(err error) (*ClaudeQuotaError, bool) {
	var qe *ClaudeQuotaError
	if errors.As(err, &qe) && qe != nil {
		return qe, true
	}
	return nil, false
}

type bridgeRateLimit struct {
	Status             string   `json:"status"`
	ResetsAt           int64    `json:"resets_at,omitempty"`
	RateLimitType      string   `json:"rate_limit_type,omitempty"`
	Utilization        *float64 `json:"utilization,omitempty"`
	SurpassedThreshold *float64 `json:"surpassed_threshold,omitempty"`
	IsUsingOverage     bool     `json:"is_using_overage,omitempty"`
	OverageInUse       bool     `json:"overage_in_use,omitempty"`
	OverageStatus      string   `json:"overage_status,omitempty"`
}

func ClaudeCredentialKey(token string) string {
	token = strings.TrimSpace(token)
	if token == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(token))
	return "token:" + hex.EncodeToString(sum[:8])
}

type bridgeQuota struct {
	credential string
	stop       float64

	mu   sync.Mutex
	hold *ClaudeQuotaError
}

func newBridgeQuota(stop float64) *bridgeQuota {
	if !(stop > 0 && stop <= 1) {
		stop = claudeQuotaStop
	}
	return &bridgeQuota{stop: stop}
}

type bridgeQuotas struct {
	stop float64

	mu sync.Mutex
	by map[string]*bridgeQuota
}

func newBridgeQuotas(stop float64) *bridgeQuotas {
	return &bridgeQuotas{stop: stop, by: map[string]*bridgeQuota{}}
}

func (qs *bridgeQuotas) of(credential string) *bridgeQuota {
	qs.mu.Lock()
	defer qs.mu.Unlock()
	q := qs.by[credential]
	if q == nil {
		q = newBridgeQuota(qs.stop)
		q.credential = credential
		qs.by[credential] = q
	}
	return q
}

func (q *bridgeQuota) check(now time.Time) *ClaudeQuotaError {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.hold == nil {
		return nil
	}
	if !now.Before(q.hold.Until) {
		slog.Info("[claude-bridge] subscription hold expired, accepting calls again", "credential", q.credential, "reason", q.hold.Reason, "window", q.hold.LimitType)
		q.hold = nil
		return nil
	}
	cp := *q.hold
	return &cp
}

func (q *bridgeQuota) set(h *ClaudeQuotaError) *ClaudeQuotaError {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.hold != nil && !h.Until.After(q.hold.Until) {
		cp := *q.hold
		return &cp
	}
	h.Credential = q.credential
	q.hold = h
	slog.Warn("[claude-bridge] subscription held: no new turns until the window resets",
		"credential", q.credential, "reason", h.Reason, "window", h.LimitType, "resets_at", timeOrEmpty(h.ResetsAt), "until", h.Until.UTC().Format(time.RFC3339))
	cp := *h
	return &cp
}

func (q *bridgeQuota) release() {
	q.mu.Lock()
	had := q.hold != nil
	q.hold = nil
	q.mu.Unlock()
	if had {
		slog.Info("[claude-bridge] subscription hold released by the operator", "credential", q.credential)
	}
}

func (q *bridgeQuota) observe(info bridgeRateLimit, now time.Time) {
	h := &ClaudeQuotaError{LimitType: info.RateLimitType}
	if info.ResetsAt > 0 {
		h.ResetsAt = time.Unix(info.ResetsAt, 0)
	}
	switch {
	case info.IsUsingOverage || info.OverageInUse || info.RateLimitType == "overage":
		// A rejected window kept going on extra usage spends money: stop.
		h.Reason = ClaudeQuotaExtraUsage
	case info.Status == "rejected":
		h.Reason = ClaudeQuotaExhausted
	case info.Status == "allowed_warning" || info.Status == "allowed":
		used, ok := info.used()
		if !ok {
			if info.Status == "allowed_warning" {
				slog.Info("[claude-bridge] subscription usage warning without a utilization figure", "window", info.RateLimitType, "resets_at", info.ResetsAt)
			}
			return
		}
		if used < q.stop {
			return
		}
		h.Reason, h.Used, h.Stop = ClaudeQuotaNearLimit, used, q.stop
	default:
		return
	}
	h.Until = holdUntil(h.ResetsAt, now)
	q.set(h)
}

func (i bridgeRateLimit) used() (float64, bool) {
	best, ok := 0.0, false
	for _, v := range []*float64{i.Utilization, i.SurpassedThreshold} {
		if v != nil && !math.IsNaN(*v) && *v >= 0 {
			best, ok = math.Max(best, *v), true
		}
	}
	return best, ok
}

func (q *bridgeQuota) exhausted(e *bridgeError, now time.Time) *ClaudeQuotaError {
	h := &ClaudeQuotaError{Reason: ClaudeQuotaExhausted, LimitType: scrubBridgeText(e.LimitType)}
	if e.ResetsAt > 0 {
		h.ResetsAt = time.Unix(e.ResetsAt, 0)
	}
	h.Until = holdUntil(h.ResetsAt, now)
	return q.set(h)
}

func holdUntil(resetsAt, now time.Time) time.Time {
	if resetsAt.After(now) {
		return resetsAt.Add(claudeQuotaResetGrace)
	}
	return now.Add(claudeQuotaFallbackWait)
}

func timeOrEmpty(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return t.UTC().Format(time.RFC3339)
}

func HoldClaudeSubscription(credential string, until time.Time, limitType string) {
	if !until.After(time.Now()) {
		return
	}
	sharedBridgeHost().quotas.of(credential).set(&ClaudeQuotaError{Reason: ClaudeQuotaManual, LimitType: limitType, ResetsAt: until, Until: until})
}

func ClaudeSubscriptionHold(credential string) *ClaudeQuotaError {
	return sharedBridgeHost().quotas.of(credential).check(time.Now())
}

func ReleaseClaudeSubscription(credential string) {
	sharedBridgeHost().quotas.of(credential).release()
}

type bridgeCallError struct{ err error }

func (e *bridgeCallError) Error() string         { return e.err.Error() }
func (e *bridgeCallError) Unwrap() error         { return e.err }
func (e *bridgeCallError) PinnedToProfile() bool { return true }

func pinBridgeError(err error) error {
	// Cancellation stays the bare context error callers compare against.
	if err == nil || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return err
	}
	var pinned interface{ PinnedToProfile() bool }
	if errors.As(err, &pinned) {
		return err
	}
	return &bridgeCallError{err: err}
}
