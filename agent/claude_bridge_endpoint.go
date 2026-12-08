package agent

import (
	"errors"
	"net/url"
	"strings"
)

// Endpoint mode of the claude-oauth format. A claude-oauth profile with a base
// URL runs the same Claude Code CLI, sessions, tools and gates, but the CLI
// sends its requests to that Anthropic-compatible endpoint (ANTHROPIC_BASE_URL)
// with the profile's key as ANTHROPIC_API_KEY, and never uses a Claude login.
// The endpoint this mode is built for is Kimi Code, Moonshot AI's coding plan,
// whose docs configure Claude Code exactly this way.
//
// What differs from the Claude subscription:
//
//   - The model list is the endpoint's own (KimiCodeModels for Kimi), never the
//     Anthropic Models API: the key must not be sent to Anthropic.
//   - No refusal fallback: claude-opus-5 is not served by the endpoint.
//   - Thinking is never switched off explicitly (K3.1 Pro rejects that).
//   - The endpoint sends no Claude rate-limit reports, so no subscription hold
//     or usage panel; a 429 from the endpoint is an ordinary rate-limit error.

// Kimi Code endpoints (Anthropic-compatible protocol). The international
// domain is the one Kimi's Claude Code guide uses; mainland China accounts use
// the kimi.com domain. A key works only on the domain of its account.
const (
	KimiCodeBaseURL   = "https://api.kimi.ai/coding"
	KimiCodeBaseURLCN = "https://api.kimi.com/coding"
)

// defaultKimiCodeModel is the model a Kimi Code profile runs when it names
// none: Kimi's current flagship, the one its Claude Code guide sets.
const defaultKimiCodeModel = "k3.1-pro"

// KimiCodeModels is the Kimi Code model list (Kimi's models page). Kimi has no
// model-list call for coding-plan keys, and a mistyped ID silently runs on its
// fallback model, so the picker offers exactly these.
var KimiCodeModels = []ClaudeModel{
	{Value: "k3.1-pro", DisplayName: "Kimi K3.1 Pro", Description: "Flagship, thinking always on; 1M context (256K on Plus/Moderato plans)"},
	{Value: "k3.1-pro-highspeed", DisplayName: "Kimi K3.1 Pro Highspeed", Description: "K3.1 Pro, faster output; thinking always on"},
	{Value: "k3", DisplayName: "Kimi K3", Description: "1M context; reasoning effort low/high/max"},
	{Value: "k3-256k", DisplayName: "Kimi K3 256K", Description: "256K context; reasoning effort low/high/max"},
	{Value: "kimi-for-coding", DisplayName: "Kimi for Coding (K2.8 Preview)", Description: "Legacy coding model"},
	{Value: "kimi-for-coding-highspeed", DisplayName: "Kimi for Coding Highspeed (K2.7)", Description: "Legacy coding model, faster output"},
}

// normalizeBridgeBaseURL trims space, a pasted /v1/messages suffix and
// trailing slashes, so one endpoint has one spelling ("" stays "").
func normalizeBridgeBaseURL(raw string) string {
	b := strings.TrimRight(strings.TrimSpace(raw), "/")
	b = strings.TrimSuffix(b, "/v1/messages")
	b = strings.TrimSuffix(b, "/v1")
	return strings.TrimRight(b, "/")
}

// validateBridgeBaseURL accepts "" (the Claude subscription) or an absolute
// https URL without credentials, query or fragment: the endpoint receives the
// profile's API key, and the sidecar refuses anything else too.
func validateBridgeBaseURL(base string) error {
	if base == "" {
		return nil
	}
	u, err := url.Parse(base)
	if err != nil || u.Host == "" {
		return errors.New("claude-oauth: base URL is not a valid URL")
	}
	if u.Scheme != "https" {
		return errors.New("claude-oauth: base URL must be https")
	}
	if u.User != nil {
		return errors.New("claude-oauth: base URL must not carry credentials")
	}
	if u.RawQuery != "" || u.Fragment != "" {
		return errors.New("claude-oauth: base URL must not carry a query or fragment")
	}
	return nil
}

// IsKimiCodeBaseURL reports whether base is one of Kimi Code's endpoints.
func IsKimiCodeBaseURL(base string) bool {
	u, err := url.Parse(normalizeBridgeBaseURL(base))
	if err != nil {
		return false
	}
	h := strings.ToLower(u.Hostname())
	return h == "api.kimi.ai" || h == "api.kimi.com"
}

// BridgeEndpointModels is the model list of an endpoint-mode profile: Kimi
// Code's for its endpoints, none for another endpoint (enter the ID by hand).
func BridgeEndpointModels(base string) []ClaudeModel {
	if IsKimiCodeBaseURL(base) {
		return append([]ClaudeModel(nil), KimiCodeModels...)
	}
	return nil
}

// defaultBridgeModel is the model of a claude-oauth profile that names none.
func defaultBridgeModel(base string) string {
	if base == "" {
		return defaultClaudeOAuthModel
	}
	if IsKimiCodeBaseURL(base) {
		return defaultKimiCodeModel
	}
	return "" // another endpoint: its default model, as the CLI reports it
}
