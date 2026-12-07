package server

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/Autumn-27/artex/agent"
)

// GET /api/llm/claude-usage feeds the dashboard's Claude subscription panel:
// how much of the five-hour window, the weekly window and the Fable weekly
// window is used and when each resets. The backend reads them from the Claude
// OAuth usage endpoint with agent.ClaudeUsageToken (the CLI login file named
// by ARTEX_CLAUDE_LOGIN_FILE, else the login the claude-oauth sidecar uses);
// the token never leaves the server.
//
// The upstream answer is cached for claudeUsageTTL, so any number of open
// dashboards cost one upstream request per TTL. The endpoint rate-limits hard
// (a 429 with Retry-After of up to an hour); a refused or failed fetch keeps
// the last good windows (marked stale) and is not retried before the backoff.

// claudeUsageURL is a variable for tests only.
var claudeUsageURL = "https://api.anthropic.com/api/oauth/usage"

const (
	// claudeUsageBeta is the beta header OAuth-authenticated api.anthropic.com
	// calls carry.
	claudeUsageBeta = "oauth-2025-04-20"
	claudeUsageTTL  = 60 * time.Second
	// claudeUsageAuthBackoff applies to answers that a retry will not change
	// soon (401, 403, a 429 without Retry-After).
	claudeUsageAuthBackoff = 5 * time.Minute
	claudeUsageMaxBackoff  = time.Hour
	claudeUsageTimeout     = 10 * time.Second
	// claudeUsageScopedModel is the display name of the per-model weekly window
	// shown as the panel's third row. The server lists those windows in
	// limits[] as {"kind":"weekly_scoped","scope":{"model":{"display_name":...}}}.
	claudeUsageScopedModel = "Fable"
)

// Reasons in claudeUsageResponse.Reason.
const (
	claudeUsageNoCredentials = "no_credentials"
	claudeUsageLoginExpired  = "login_expired"
	claudeUsageUnauthorized  = "unauthorized"   // 401
	claudeUsageForbidden     = "forbidden"      // 403, e.g. a token without the user:profile scope
	claudeUsageRateLimited   = "rate_limited"   // 429
	claudeUsageUpstreamError = "upstream_error" // other status or an unreadable body
	claudeUsageNetworkError  = "network_error"
)

// claudeUsageWindow is one panel row. Utilization is the percent used (0-100)
// as the server reports it; ResetsAt is RFC 3339 UTC. Available is false when
// the server did not report the window (absent, null, or no utilization).
type claudeUsageWindow struct {
	Available   bool     `json:"available"`
	Utilization *float64 `json:"utilization"`
	ResetsAt    *string  `json:"resets_at"`
	Label       string   `json:"label,omitempty"` // server display name (model-scoped windows)
}

type claudeUsageWindows struct {
	FiveHour claudeUsageWindow `json:"five_hour"`
	SevenDay claudeUsageWindow `json:"seven_day"`
	Fable    claudeUsageWindow `json:"fable"`
}

// claudeUsageResponse is the JSON of GET /api/llm/claude-usage.
type claudeUsageResponse struct {
	// "ok": Windows holds data from the usage endpoint (Stale when the latest
	// attempt failed and these are from an earlier one); "unavailable": no data.
	Status        string             `json:"status"`
	Reason        string             `json:"reason,omitempty"`
	Error         string             `json:"error,omitempty"`
	Source        string             `json:"source,omitempty"` // env | login
	Stale         bool               `json:"stale"`
	FetchedAt     *string            `json:"fetched_at"`      // when Windows were read from upstream
	CheckedAt     *string            `json:"checked_at"`      // last upstream attempt
	NextRefreshAt *string            `json:"next_refresh_at"` // earliest next upstream attempt
	Windows       claudeUsageWindows `json:"windows"`
}

// claudeUsageError is a failed fetch: a reason code for the UI, a short
// message without secrets, and how long to wait before the next attempt.
type claudeUsageError struct {
	reason string
	msg    string
	wait   time.Duration
}

func (e *claudeUsageError) Error() string { return e.msg }

type claudeUsageFetchFunc func(ctx context.Context, token, proxy string) (claudeUsageWindows, error)

type claudeUsageCache struct {
	token func(time.Time) (token, source string, err error)
	fetch claudeUsageFetchFunc

	mu        sync.Mutex
	key       [32]byte // sha256 of the token the state below belongs to
	windows   *claudeUsageWindows
	fetchedAt time.Time
	checkedAt time.Time
	nextAt    time.Time
	lastErr   *claudeUsageError
	lastLog   string
}

var claudeUsage = &claudeUsageCache{token: agent.ClaudeUsageToken, fetch: fetchClaudeUsage}

func (s *Server) getClaudeUsage(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, claudeUsage.get(r.Context(), time.Now(), s.claudeUsageProxy))
}

// get returns the cached state, refreshing it from upstream when it is due.
// One caller fetches at a time; the others wait for it and share the result.
func (c *claudeUsageCache) get(ctx context.Context, now time.Time, proxy func() string) claudeUsageResponse {
	token, source, err := c.token(now)
	if err != nil {
		reason := claudeUsageNoCredentials
		if errors.Is(err, agent.ErrClaudeLoginExpired) {
			reason = claudeUsageLoginExpired
		}
		out := claudeUsageResponse{Status: "unavailable", Reason: reason, Error: err.Error(), Source: source}
		if reason == claudeUsageLoginExpired {
			// The login is refreshed outside ARTEX (by the CLI): keep showing
			// the last reading, marked stale, until it is.
			c.mu.Lock()
			if c.windows != nil {
				out.Status, out.Windows, out.Stale = "ok", *c.windows, true
				out.FetchedAt = rfc3339OrNil(c.fetchedAt)
			}
			c.mu.Unlock()
		}
		return out
	}
	key := sha256.Sum256([]byte(token))

	c.mu.Lock()
	defer c.mu.Unlock()
	if key != c.key {
		// Another login (or a refreshed machine token): earlier data and
		// backoff belong to the old one.
		c.key, c.windows, c.lastErr, c.lastLog = key, nil, nil, ""
		c.fetchedAt, c.checkedAt, c.nextAt = time.Time{}, time.Time{}, time.Time{}
	}
	if c.nextAt.IsZero() || !now.Before(c.nextAt) {
		p := ""
		if proxy != nil {
			p = proxy()
		}
		fctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), claudeUsageTimeout)
		windows, ferr := c.fetch(fctx, token, p)
		cancel()
		c.checkedAt = now
		if ferr == nil {
			c.windows, c.fetchedAt, c.lastErr = &windows, now, nil
			c.nextAt = now.Add(claudeUsageTTL)
			c.logOnce("")
		} else {
			var ue *claudeUsageError
			if !errors.As(ferr, &ue) {
				ue = &claudeUsageError{reason: claudeUsageNetworkError, msg: "usage request failed", wait: claudeUsageTTL}
			}
			c.lastErr = ue
			c.nextAt = now.Add(ue.wait)
			c.logOnce(ue.reason + ": " + ue.msg)
		}
	}
	return c.response(source)
}

func (c *claudeUsageCache) response(source string) claudeUsageResponse {
	out := claudeUsageResponse{Status: "unavailable", Source: source,
		CheckedAt: rfc3339OrNil(c.checkedAt), NextRefreshAt: rfc3339OrNil(c.nextAt)}
	if c.windows != nil {
		out.Status, out.Windows, out.FetchedAt = "ok", *c.windows, rfc3339OrNil(c.fetchedAt)
	}
	if c.lastErr != nil {
		out.Reason, out.Error, out.Stale = c.lastErr.reason, c.lastErr.msg, c.windows != nil
	}
	return out
}

// logOnce logs a change of the fetch outcome (never the token or a body).
func (c *claudeUsageCache) logOnce(state string) {
	if state == c.lastLog {
		return
	}
	c.lastLog = state
	if state == "" {
		log.Printf("[claude-usage] usage endpoint reachable again")
	} else {
		log.Printf("[claude-usage] usage fetch failed (%s)", state)
	}
}

func rfc3339OrNil(t time.Time) *string {
	if t.IsZero() {
		return nil
	}
	s := t.UTC().Format(time.RFC3339)
	return &s
}

// claudeUsageProxy is the proxy of the claude-oauth profile (the default one
// first): the sidecar sends the subscription's API traffic through it, so the
// usage request takes the same way. Only http(s) proxies are used, as for the
// sidecar; otherwise the request goes direct.
func (s *Server) claudeUsageProxy() string {
	if s == nil || s.m == nil || s.m.pg == nil {
		return ""
	}
	ps, err := s.m.pg.ListProfiles()
	if err != nil {
		return ""
	}
	best := ""
	for _, p := range ps {
		if p.Format != string(agent.FormatClaudeOAuth) || strings.TrimSpace(p.Proxy) == "" {
			continue
		}
		if p.IsDefault {
			return strings.TrimSpace(p.Proxy)
		}
		if best == "" {
			best = strings.TrimSpace(p.Proxy)
		}
	}
	return best
}

func fetchClaudeUsage(ctx context.Context, token, proxy string) (claudeUsageWindows, error) {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.Proxy = nil // like the sidecar: only a profile proxy, never the environment's
	if proxy != "" {
		if u, err := url.Parse(proxy); err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Host != "" {
			tr.Proxy = http.ProxyURL(u)
		}
	}
	client := &http.Client{Transport: tr, Timeout: claudeUsageTimeout}
	defer tr.CloseIdleConnections()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, claudeUsageURL, nil)
	if err != nil {
		return claudeUsageWindows{}, &claudeUsageError{reason: claudeUsageNetworkError, msg: "usage request could not be built", wait: claudeUsageTTL}
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("anthropic-beta", claudeUsageBeta)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "artex-claude-usage")
	resp, err := client.Do(req)
	if err != nil {
		// url.Error text carries the URL and the network failure, not headers.
		return claudeUsageWindows{}, &claudeUsageError{reason: claudeUsageNetworkError, msg: truncateUsageMsg(err.Error()), wait: claudeUsageTTL}
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		return claudeUsageWindows{}, claudeUsageHTTPError(resp.StatusCode, resp.Header.Get("Retry-After"), body)
	}
	windows, err := parseClaudeUsage(body)
	if err != nil {
		return claudeUsageWindows{}, &claudeUsageError{reason: claudeUsageUpstreamError, msg: err.Error(), wait: claudeUsageTTL}
	}
	return windows, nil
}

func claudeUsageHTTPError(status int, retryAfter string, body []byte) *claudeUsageError {
	msg := fmt.Sprintf("usage endpoint returned HTTP %d", status)
	var e struct {
		Error struct {
			Type    string `json:"type"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if json.Unmarshal(body, &e) == nil && e.Error.Message != "" {
		msg += ": " + truncateUsageMsg(e.Error.Message)
	}
	switch status {
	case http.StatusUnauthorized:
		return &claudeUsageError{reason: claudeUsageUnauthorized, msg: msg, wait: claudeUsageAuthBackoff}
	case http.StatusForbidden:
		return &claudeUsageError{reason: claudeUsageForbidden, msg: msg, wait: claudeUsageAuthBackoff}
	case http.StatusTooManyRequests:
		return &claudeUsageError{reason: claudeUsageRateLimited, msg: msg, wait: retryAfterWait(retryAfter)}
	}
	return &claudeUsageError{reason: claudeUsageUpstreamError, msg: msg, wait: claudeUsageTTL}
}

// retryAfterWait reads a Retry-After header (seconds or an HTTP date), bounded
// to [claudeUsageTTL, claudeUsageMaxBackoff].
func retryAfterWait(v string) time.Duration {
	v = strings.TrimSpace(v)
	d := claudeUsageAuthBackoff
	if n, err := strconv.Atoi(v); err == nil {
		d = time.Duration(n) * time.Second
	} else if t, err := http.ParseTime(v); err == nil {
		d = time.Until(t)
	}
	return min(max(d, claudeUsageTTL), claudeUsageMaxBackoff)
}

func truncateUsageMsg(s string) string {
	s = strings.TrimSpace(s)
	if len(s) > 200 {
		s = s[:200] + "…"
	}
	return s
}

// parseClaudeUsage maps the usage endpoint's JSON to the panel rows:
//
//	five_hour: {"utilization": <percent>, "resets_at": <time>}       -> FiveHour
//	seven_day: {"utilization": <percent>, "resets_at": <time>}       -> SevenDay
//	limits[]:  {"kind": "weekly_scoped", "scope": {"model": {"display_name": "Fable"}},
//	            "percent": <percent>, "resets_at": <time>}           -> Fable
//
// A time is an RFC 3339 string or unix seconds. These are the fields the
// Claude CLI's own /usage screen reads from the same endpoint.
func parseClaudeUsage(body []byte) (claudeUsageWindows, error) {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(body, &raw); err != nil || raw == nil {
		return claudeUsageWindows{}, errors.New("usage endpoint returned a body that is not a JSON object")
	}
	_, has5 := raw["five_hour"]
	_, has7 := raw["seven_day"]
	_, hasL := raw["limits"]
	if !has5 && !has7 && !hasL {
		return claudeUsageWindows{}, errors.New("usage endpoint returned no usage windows")
	}
	var out claudeUsageWindows
	out.FiveHour = parseUsageWindow(raw["five_hour"])
	out.SevenDay = parseUsageWindow(raw["seven_day"])
	var limits []json.RawMessage
	if json.Unmarshal(raw["limits"], &limits) == nil {
		for _, l := range limits {
			var e struct {
				Kind  string `json:"kind"`
				Scope struct {
					Model struct {
						DisplayName string `json:"display_name"`
					} `json:"model"`
				} `json:"scope"`
				Percent  *float64        `json:"percent"`
				ResetsAt json.RawMessage `json:"resets_at"`
			}
			if json.Unmarshal(l, &e) != nil || e.Kind != "weekly_scoped" ||
				!strings.EqualFold(strings.TrimSpace(e.Scope.Model.DisplayName), claudeUsageScopedModel) {
				continue
			}
			out.Fable = usageWindow(e.Percent, e.ResetsAt)
			out.Fable.Label = strings.TrimSpace(e.Scope.Model.DisplayName)
			break
		}
	}
	return out, nil
}

func parseUsageWindow(raw json.RawMessage) claudeUsageWindow {
	var w struct {
		Utilization *float64        `json:"utilization"`
		ResetsAt    json.RawMessage `json:"resets_at"`
	}
	if len(raw) == 0 || json.Unmarshal(raw, &w) != nil {
		return claudeUsageWindow{}
	}
	return usageWindow(w.Utilization, w.ResetsAt)
}

func usageWindow(util *float64, resetsAt json.RawMessage) claudeUsageWindow {
	if util == nil || math.IsNaN(*util) || math.IsInf(*util, 0) {
		return claudeUsageWindow{}
	}
	u := *util
	return claudeUsageWindow{Available: true, Utilization: &u, ResetsAt: usageTime(resetsAt)}
}

func usageTime(raw json.RawMessage) *string {
	if len(raw) == 0 {
		return nil
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		if t, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(s)); err == nil {
			return rfc3339OrNil(t)
		}
		return nil
	}
	var n float64
	if json.Unmarshal(raw, &n) == nil && n > 0 {
		if n > 1e12 { // milliseconds
			n /= 1000
		}
		return rfc3339OrNil(time.Unix(int64(n), 0))
	}
	return nil
}
