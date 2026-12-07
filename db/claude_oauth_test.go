package db

import (
	"fmt"
	"testing"
	"time"
)

// A claude-oauth profile runs on the subscription login: it stores no key or
// base URL (also not one left from its previous format) and still joins the
// failover pool, like keyless Ollama.
func TestClaudeOAuthProfileIsKeylessAndPooled(t *testing.T) {
	d, err := Open(testDSN(t))
	if err != nil {
		SkipPGUnavailable(t, err)
	}
	defer d.Close()
	name := fmt.Sprintf("t-claude-oauth-%d", time.Now().UnixNano())
	id, err := d.SaveProfile(&LLMProfile{Name: name, Format: "anthropic", Model: "claude-test", APIKey: "synthetic-anthropic-key", Streaming: true})
	if err != nil {
		t.Fatal(err)
	}
	defer deleteTestProfile(t, d, id)
	// Switch the profile to claude-oauth with a blank key field (the UI hides it).
	if _, err := d.SaveProfile(&LLMProfile{ID: id, Name: name, Format: "claude-oauth", BaseURL: "https://typed.example", Model: "sonnet", Streaming: true}); err != nil {
		t.Fatal(err)
	}
	p, err := d.ProfileByID(id)
	if err != nil || p == nil {
		t.Fatalf("load: %v", err)
	}
	if p.Format != "claude-oauth" || p.APIKey != "" || p.APIKeyHint != "" || p.BaseURL != "" {
		t.Fatalf("stored %q key=%v hint=%q base=%q", p.Format, p.APIKey != "", p.APIKeyHint, p.BaseURL)
	}
	pool, err := d.PoolProfiles()
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range pool {
		if m.ID == id {
			return
		}
	}
	t.Fatal("a keyless claude-oauth profile must be a failover candidate")
}
