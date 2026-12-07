package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/Autumn-27/artex/agent"
)

// A body in the shape the usage endpoint answers with: the fields the Claude
// CLI's /usage screen reads (five_hour, seven_day, limits[] weekly_scoped by
// model display name), plus neighbours the panel ignores.
const claudeUsageSample = `{
  "five_hour": {"utilization": 37, "resets_at": "2026-12-06T21:00:00.123456+00:00"},
  "seven_day": {"utilization": 12.5, "resets_at": "2026-12-10T08:00:00Z"},
  "seven_day_opus": null,
  "seven_day_sonnet": {"utilization": 3, "resets_at": "2026-12-10T08:00:00Z"},
  "extra_usage": {"is_enabled": false},
  "limits": [
    {"kind": "monthly_spend", "percent": 99},
    {"kind": "weekly_scoped", "scope": {"model": {"display_name": "Other"}}, "percent": 80, "resets_at": 1796528400},
    {"kind": "weekly_scoped", "scope": {"model": {"display_name": "Fable"}}, "percent": 64, "percent_precise": 64.2, "resets_at": 1796528400}
  ]
}`

func TestParseClaudeUsageMapsRows(t *testing.T) {
	w, err := parseClaudeUsage([]byte(claudeUsageSample))
	if err != nil {
		t.Fatal(err)
	}
	check := func(name string, got claudeUsageWindow, util float64, resets string) {
		t.Helper()
		if !got.Available || got.Utilization == nil || *got.Utilization != util {
			t.Errorf("%s = %+v, want utilization %v", name, got, util)
		}
		if got.ResetsAt == nil || *got.ResetsAt != resets {
			t.Errorf("%s resets_at = %v, want %s", name, got.ResetsAt, resets)
		}
	}
	check("five_hour", w.FiveHour, 37, "2026-12-06T21:00:00Z")
	check("seven_day", w.SevenDay, 12.5, "2026-12-10T08:00:00Z")
	check("fable", w.Fable, 64, time.Unix(1796528400, 0).UTC().Format(time.RFC3339))
	if w.Fable.Label != "Fable" {
		t.Errorf("fable label = %q", w.Fable.Label)
	}
}

// A window the server leaves out, sends as null or without a utilization is
// unavailable, never 0%.
func TestParseClaudeUsageMissingWindowsAreUnavailable(t *testing.T) {
	w, err := parseClaudeUsage([]byte(`{"five_hour": null, "seven_day": {"utilization": null, "resets_at": null}, "limits": []}`))
	if err != nil {
		t.Fatal(err)
	}
	for name, got := range map[string]claudeUsageWindow{"five_hour": w.FiveHour, "seven_day": w.SevenDay, "fable": w.Fable} {
		if got.Available || got.Utilization != nil {
			t.Errorf("%s = %+v, want unavailable", name, got)
		}
	}
	b, _ := json.Marshal(w.FiveHour)
	if string(b) != `{"available":false,"utilization":null,"resets_at":null}` {
		t.Errorf("unavailable window JSON = %s", b)
	}
	if _, err := parseClaudeUsage([]byte(`{"error": {"type": "x"}}`)); err == nil {
		t.Error("a body without any usage window parsed as usage")
	}
	if _, err := parseClaudeUsage([]byte(`[]`)); err == nil {
		t.Error("a non-object body parsed as usage")
	}
}

func TestClaudeUsageHTTPErrors(t *testing.T) {
	e := claudeUsageHTTPError(429, "3600", []byte(`{"error":{"type":"rate_limit_error","message":"Rate limited. Please try again later."}}`))
	if e.reason != claudeUsageRateLimited || e.wait != time.Hour || !strings.Contains(e.msg, "HTTP 429: Rate limited") {
		t.Errorf("429 = %+v", e)
	}
	if e := claudeUsageHTTPError(429, "", nil); e.wait != claudeUsageAuthBackoff {
		t.Errorf("429 without Retry-After waits %v", e.wait)
	}
	if e := claudeUsageHTTPError(429, "86400", nil); e.wait != claudeUsageMaxBackoff {
		t.Errorf("Retry-After is not capped: %v", e.wait)
	}
	if e := claudeUsageHTTPError(429, "1", nil); e.wait != claudeUsageTTL {
		t.Errorf("Retry-After below the TTL: %v", e.wait)
	}
	if e := claudeUsageHTTPError(403, "", nil); e.reason != claudeUsageForbidden {
		t.Errorf("403 = %+v", e)
	}
	if e := claudeUsageHTTPError(401, "", nil); e.reason != claudeUsageUnauthorized {
		t.Errorf("401 = %+v", e)
	}
	if e := claudeUsageHTTPError(500, "", []byte("<html>")); e.reason != claudeUsageUpstreamError || e.msg != "usage endpoint returned HTTP 500" {
		t.Errorf("500 = %+v", e)
	}
}

// The cache fetches once per TTL, keeps the last good windows (stale) when a
// fetch fails, and does not retry before the backoff ends.
func TestClaudeUsageCacheTTLAndBackoff(t *testing.T) {
	const secret = "sk-ant-oat01-NEVER-IN-RESPONSE"
	calls := 0
	var next error
	c := &claudeUsageCache{
		token: func(time.Time) (string, string, error) { return secret, agent.ClaudeCredentialEnv, nil },
		fetch: func(_ context.Context, token, _ string) (claudeUsageWindows, error) {
			calls++
			if token != secret {
				t.Errorf("fetch got another token")
			}
			if next != nil {
				return claudeUsageWindows{}, next
			}
			return parseClaudeUsage([]byte(claudeUsageSample))
		},
	}
	t0 := time.Date(2026, 12, 6, 18, 0, 0, 0, time.UTC)
	r := c.get(context.Background(), t0, nil)
	if r.Status != "ok" || r.Stale || r.Reason != "" || r.Source != "env" || !r.Windows.Fable.Available || calls != 1 {
		t.Fatalf("first get = %+v (calls %d)", r, calls)
	}
	c.get(context.Background(), t0.Add(30*time.Second), nil)
	if calls != 1 {
		t.Fatalf("refetched inside the TTL (calls %d)", calls)
	}

	next = claudeUsageHTTPError(http.StatusTooManyRequests, "3600", nil)
	r = c.get(context.Background(), t0.Add(claudeUsageTTL), nil)
	if calls != 2 || r.Status != "ok" || !r.Stale || r.Reason != claudeUsageRateLimited || *r.FetchedAt != "2026-12-06T18:00:00Z" {
		t.Fatalf("after 429 = %+v (calls %d)", r, calls)
	}
	if *r.NextRefreshAt != t0.Add(claudeUsageTTL+time.Hour).Format(time.RFC3339) {
		t.Errorf("next refresh %s ignores Retry-After", *r.NextRefreshAt)
	}
	c.get(context.Background(), t0.Add(30*time.Minute), nil)
	if calls != 2 {
		t.Fatalf("retried during the Retry-After backoff (calls %d)", calls)
	}

	next = nil
	r = c.get(context.Background(), t0.Add(2*time.Hour), nil)
	if calls != 3 || r.Stale || r.Reason != "" {
		t.Fatalf("after backoff = %+v (calls %d)", r, calls)
	}
	b, _ := json.Marshal(r)
	if strings.Contains(string(b), secret) {
		t.Fatal("response carries the token")
	}

	// A plain error (not a claudeUsageError) is a network failure with no data
	// on a fresh cache.
	c2 := &claudeUsageCache{
		token: c.token,
		fetch: func(context.Context, string, string) (claudeUsageWindows, error) {
			return claudeUsageWindows{}, errors.New("dial tcp: refused")
		},
	}
	r = c2.get(context.Background(), t0, nil)
	if r.Status != "unavailable" || r.Reason != claudeUsageNetworkError || r.Windows.FiveHour.Available {
		t.Errorf("network failure = %+v", r)
	}
}

func TestClaudeUsageWithoutCredentials(t *testing.T) {
	c := &claudeUsageCache{
		token: func(time.Time) (string, string, error) { return "", "", agent.ErrClaudeNoCredential },
		fetch: func(context.Context, string, string) (claudeUsageWindows, error) {
			t.Fatal("fetched without a credential")
			return claudeUsageWindows{}, nil
		},
	}
	if r := c.get(context.Background(), time.Now(), nil); r.Status != "unavailable" || r.Reason != claudeUsageNoCredentials {
		t.Errorf("no credential = %+v", r)
	}
	c.token = func(time.Time) (string, string, error) {
		return "", agent.ClaudeCredentialLogin, agent.ErrClaudeLoginExpired
	}
	if r := c.get(context.Background(), time.Now(), nil); r.Reason != claudeUsageLoginExpired || r.Source != "login" {
		t.Errorf("expired login = %+v", r)
	}
}

// fetchClaudeUsage sends the bearer token and the OAuth beta header, and turns
// a 429 into a rate_limited error that honours Retry-After.
func TestFetchClaudeUsageHTTP(t *testing.T) {
	status := http.StatusOK
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer tok" || r.Header.Get("anthropic-beta") != claudeUsageBeta {
			t.Errorf("headers = %v", r.Header)
		}
		if status == http.StatusTooManyRequests {
			w.Header().Set("Retry-After", "600")
			w.WriteHeader(status)
			_, _ = w.Write([]byte(`{"error":{"type":"rate_limit_error","message":"Rate limited. Please try again later."}}`))
			return
		}
		_, _ = w.Write([]byte(claudeUsageSample))
	}))
	defer srv.Close()
	prev := claudeUsageURL
	claudeUsageURL = srv.URL
	t.Cleanup(func() { claudeUsageURL = prev })

	w, err := fetchClaudeUsage(context.Background(), "tok", "")
	if err != nil || !w.FiveHour.Available || !w.Fable.Available {
		t.Fatalf("fetch = %+v, %v", w, err)
	}
	status = http.StatusTooManyRequests
	_, err = fetchClaudeUsage(context.Background(), "tok", "")
	var ue *claudeUsageError
	if !errors.As(err, &ue) || ue.reason != claudeUsageRateLimited || ue.wait != 10*time.Minute {
		t.Fatalf("429 = %v", err)
	}
	if strings.Contains(ue.msg, "tok") {
		t.Fatal("error carries the token")
	}
}
