package agent

import (
	"strings"
	"testing"

	"github.com/Autumn-27/norma/llm"
)

const fakeKimiKey = "sk-kimi-TESTONLYTESTONLYTESTONLY"

func TestNormalizeBridgeBaseURL(t *testing.T) {
	for in, want := range map[string]string{
		"":                              "",
		"  ":                            "",
		"https://api.kimi.ai/coding/":   "https://api.kimi.ai/coding",
		" https://api.kimi.com/coding ": "https://api.kimi.com/coding",
		"https://api.kimi.ai/coding/v1": "https://api.kimi.ai/coding",
		"https://api.kimi.ai/coding/v1/messages/": "https://api.kimi.ai/coding",
	} {
		if got := normalizeBridgeBaseURL(in); got != want {
			t.Errorf("normalizeBridgeBaseURL(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestValidateBridgeBaseURL(t *testing.T) {
	for _, ok := range []string{"", KimiCodeBaseURL, KimiCodeBaseURLCN, "https://gateway.example/anthropic"} {
		if err := validateBridgeBaseURL(ok); err != nil {
			t.Errorf("validateBridgeBaseURL(%q) = %v, want nil", ok, err)
		}
	}
	for _, bad := range []string{"http://api.kimi.ai/coding", "https://u:p@api.kimi.ai/coding", "https://api.kimi.ai/coding?a=1", "https://api.kimi.ai/coding#x", "api.kimi.ai/coding", "https://"} {
		if err := validateBridgeBaseURL(bad); err == nil {
			t.Errorf("validateBridgeBaseURL(%q) = nil, want an error", bad)
		}
	}
}

func TestConfigFromKeepsBridgeEndpoint(t *testing.T) {
	c := ConfigFrom("claude-oauth", "", " https://api.kimi.ai/coding/ ", fakeKimiKey, "")
	if c.Format != FormatClaudeOAuth || c.BaseURL != KimiCodeBaseURL || c.Model != defaultKimiCodeModel {
		t.Fatalf("ConfigFrom kimi = format %q base %q model %q", c.Format, c.BaseURL, c.Model)
	}
	sub := ConfigFrom("claude-oauth", "", "", fakeProfileToken, "")
	if sub.BaseURL != "" || sub.Model != defaultClaudeOAuthModel {
		t.Fatalf("ConfigFrom subscription = base %q model %q", sub.BaseURL, sub.Model)
	}
	if other := ConfigFrom("claude-oauth", "", "https://gateway.example/anthropic", "k", ""); other.Model != "" {
		t.Fatalf("an unknown endpoint got default model %q, want none", other.Model)
	}
}

func TestBridgeEndpointProviderOptions(t *testing.T) {
	p, err := newClaudeBridgeProvider(ConfigFrom("claude-oauth", "", KimiCodeBaseURLCN+"/", fakeKimiKey, ""), nil)
	if err != nil {
		t.Fatal(err)
	}
	req := llm.CompletionRequest{System: []string{"S"}, Thinking: "disabled"}
	o := p.sessionOptions(req, fakeKimiKey)
	if o.BaseURL != KimiCodeBaseURLCN || o.OAuthToken != fakeKimiKey || o.Model != "k3.1-pro" {
		t.Fatalf("options = base %q token set %v model %q", o.BaseURL, o.OAuthToken != "", o.Model)
	}
	if o.Thinking != nil {
		t.Fatalf("an endpoint session got thinking %+v; K3.1 Pro rejects an explicit disable", o.Thinking)
	}
	if body := bridgeCaptureBody(bridgeOpenCmd{Type: "open", Options: o}); strings.Contains(body, fakeKimiKey) {
		t.Fatalf("capture body carries the Kimi key: %s", body)
	}
	sub, err := newClaudeBridgeProvider(ConfigFrom("claude-oauth", "", "", fakeProfileToken, ""), nil)
	if err != nil {
		t.Fatal(err)
	}
	if so := sub.sessionOptions(req, fakeProfileToken); so.Thinking == nil || so.Thinking.Type != "disabled" || so.BaseURL != "" {
		t.Fatalf("subscription options = %+v", so)
	}
	if bridgeOptionsDigest(o, "c") == bridgeOptionsDigest(func() bridgeSessionOptions { x := o; x.BaseURL = KimiCodeBaseURL; return x }(), "c") {
		t.Fatal("the options digest ignores the base URL")
	}
}

func TestBridgeEndpointRejectsBadBaseURL(t *testing.T) {
	if _, err := newClaudeBridgeProvider(Config{Format: FormatClaudeOAuth, BaseURL: "http://api.kimi.ai/coding", APIKey: fakeKimiKey}, nil); err == nil {
		t.Fatal("an http base URL was accepted")
	}
}

func TestBridgeEndpointHasNoRefusalFallback(t *testing.T) {
	p, err := newClaudeBridgeProvider(ConfigFrom("claude-oauth", "k3", KimiCodeBaseURL, fakeKimiKey, ""), nil)
	if err != nil {
		t.Fatal(err)
	}
	re := &bridgeRefusalError{message: "refused"}
	if to, _ := p.onRefusal("key", "k3", re, true); to != "" {
		t.Fatalf("an endpoint profile moved to %q after a refusal", to)
	}
	if p.callModel("key", "") != "k3" {
		t.Fatal("the refused key was demoted")
	}
}

func TestBridgeEndpointModels(t *testing.T) {
	if got := BridgeEndpointModels(KimiCodeBaseURL); len(got) == 0 || got[0].Value != defaultKimiCodeModel {
		t.Fatalf("Kimi model list = %+v", got)
	}
	if got := BridgeEndpointModels(KimiCodeBaseURLCN + "/v1"); len(got) != len(KimiCodeModels) {
		t.Fatalf("Kimi CN model list = %+v", got)
	}
	if got := BridgeEndpointModels("https://gateway.example/anthropic"); got != nil {
		t.Fatalf("unknown endpoint list = %+v", got)
	}
	if !IsKimiCodeBaseURL("https://API.KIMI.AI/coding") || IsKimiCodeBaseURL("https://api.kimi.ai.evil.example/coding") {
		t.Fatal("IsKimiCodeBaseURL host match is wrong")
	}
}

func TestScrubBridgeTextKimiKey(t *testing.T) {
	if s := scrubBridgeText("401 invalid key " + fakeKimiKey); strings.Contains(s, fakeKimiKey) {
		t.Fatalf("scrubBridgeText kept the key: %s", s)
	}
}
