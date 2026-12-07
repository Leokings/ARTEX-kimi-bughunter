package agent

import (
	"fmt"
	"log/slog"
	"regexp"
	"strings"
	"time"
)

const claudeRefusalFallback = "claude-opus-5"

var bridgeModelDateSuffix = regexp.MustCompile(`-\d{8}$`)

func sameBridgeModel(a, b string) bool {
	key := func(m string) string {
		m = strings.TrimSuffix(strings.ToLower(strings.TrimSpace(m)), "[1m]")
		return bridgeModelDateSuffix.ReplaceAllString(m, "")
	}
	return key(a) == key(b)
}

type bridgeDemotion struct {
	from, to, category string
	last               time.Time
}

// No HTTP status in the text, so the upper layers' bounded retries reissue it.
type bridgeRefusalError struct {
	category string
	message  string
	note     string
}

func (e *bridgeRefusalError) Error() string {
	s := "claude-oauth: refusal: " + e.message
	if e.note != "" {
		s += " (" + e.note + ")"
	}
	return s
}

var bridgeRefusalCategory = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,64}$`)

func newBridgeRefusalError(e *bridgeError) *bridgeRefusalError {
	cat := strings.TrimSpace(e.Category)
	if !bridgeRefusalCategory.MatchString(cat) {
		cat = ""
	}
	msg := scrubBridgeText(strings.TrimSpace(e.Message))
	if msg == "" {
		msg = "the model's safeguards stopped this turn"
	}
	return &bridgeRefusalError{category: cat, message: msg}
}

func (p *claudeBridgeProvider) callModel(key, override string) string {
	if override != "" {
		return override
	}
	if key != "" {
		p.mu.Lock()
		defer p.mu.Unlock()
		if d, ok := p.demoted[key]; ok {
			d.last = time.Now()
			p.demoted[key] = d
			return d.to
		}
	}
	return p.model
}

func (p *claudeBridgeProvider) onRefusal(key, current string, re *bridgeRefusalError, inPlace bool) (to, why string) {
	target := claudeRefusalFallback
	switch {
	case sameBridgeModel(current, target):
		re.note = "already on the refusal fallback model " + target
		return "", ""
	case key == "" && !inPlace:
		re.note = "a call without a session id switches models only while it can retry in place"
		return "", ""
	}
	category := re.category
	if category == "" {
		category = "none given"
	}
	why = fmt.Sprintf("refusal fallback: the model refused a turn (category %s), moving from %s to %s", category, current, target)
	if key != "" {
		now := time.Now()
		p.mu.Lock()
		p.setDemotion(key, bridgeDemotion{from: current, to: target, category: re.category, last: now})
		if g, ok := p.gone[key]; ok {
			g.why = why
			p.gone[key] = g
		}
		p.mu.Unlock()
		re.note = "the conversation continues on " + target
	}
	slog.Info("[claude-bridge] refusal fallback", "key", key, "from", current, "to", target, "category", re.category)
	return target, why
}

func (p *claudeBridgeProvider) setDemotion(key string, d bridgeDemotion) {
	if len(p.demoted) >= 256 {
		cutoff := time.Now().Add(-p.host.idle)
		for k, old := range p.demoted {
			if old.last.Before(cutoff) {
				delete(p.demoted, k)
			}
		}
	}
	p.demoted[key] = d
}
