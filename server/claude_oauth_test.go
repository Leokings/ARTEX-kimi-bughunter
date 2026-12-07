package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/Autumn-27/artex/db"
)

// A profile switched to claude-oauth needs no key (the saved one is dropped, not
// demanded again), is resolvable for tasks, and gets a model list without a
// key. Nothing here starts the sidecar: building the provider is lazy.
func TestClaudeOAuthProfileSaveAndResolution(t *testing.T) {
	skipWithoutDSN(t)
	m, err := NewManager(t.TempDir(), "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { m.Close() })
	if m.pg == nil {
		db.SkipNoPG(t)
	}
	s := New(t.Context(), m, t.TempDir(), t.TempDir(), t.TempDir())
	id, err := m.pg.SaveProfile(&db.LLMProfile{Name: "t-claude-oauth-server", Format: "anthropic", Model: "claude-test", APIKey: "synthetic-anthropic-key", Streaming: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = m.pg.Exec(`DELETE FROM llm_profiles WHERE id=$1`, id) })

	save := func(fields map[string]any) *httptest.ResponseRecorder {
		body, _ := json.Marshal(fields)
		rec := httptest.NewRecorder()
		s.pgSaveProfile(rec, httptest.NewRequest(http.MethodPost, "/api/llm/profiles", bytes.NewReader(body)))
		return rec
	}
	if rec := save(map[string]any{"id": id, "name": "t-claude-oauth-server", "format": "claude-oauth", "model": "sonnet", "proxy": "socks5://127.0.0.1:1080"}); rec.Code != http.StatusBadRequest {
		t.Fatalf("a socks5 proxy is not usable by the Claude CLI: HTTP %d %s", rec.Code, rec.Body.String())
	}
	if rec := save(map[string]any{"id": id, "name": "t-claude-oauth-server", "format": "claude-oauth", "model": "sonnet", "base_url": "https://typed.example", "api_key": ""}); rec.Code != http.StatusOK {
		t.Fatalf("switching to claude-oauth without a key: HTTP %d %s", rec.Code, rec.Body.String())
	}
	p, err := m.pg.ProfileByID(id)
	if err != nil || p.Format != "claude-oauth" || p.APIKey != "" || p.BaseURL != "" {
		t.Fatalf("stored profile kept a key or endpoint: %v", err)
	}
	if r := s.resolutionFromProfile(p, "task_chain"); !r.Available {
		t.Fatalf("claude-oauth profile unavailable: %s", r.Reason)
	}

	body, _ := json.Marshal(map[string]any{"provider": "claude-oauth"})
	rec := httptest.NewRecorder()
	s.pgListModels(rec, httptest.NewRequest(http.MethodPost, "/api/llm/models", bytes.NewReader(body)))
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"ok":true`) || !strings.Contains(rec.Body.String(), `"sonnet"`) {
		t.Fatalf("model list: HTTP %d %s", rec.Code, rec.Body.String())
	}
}
