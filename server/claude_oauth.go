package server

import (
	"context"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/Autumn-27/artex/agent"
	"github.com/Autumn-27/artex/db"
)

var (
	claudeModelList    = agent.ListClaudeModels
	claudeAPIModelList = agent.ListClaudeAPIModels
)

const claudeAPIModelsTimeout = 10 * time.Second

// claudeOAuthStoredToken returns a stored claude-oauth profile's token (or, for
// an endpoint profile such as Kimi Code, its API key) for a request on baseURL
// and proxy. withheld: the token exists but was saved for another endpoint or
// proxy.
func claudeOAuthStoredToken(stored *db.LLMProfile, baseURL, proxy string) (token string, withheld bool) {
	if stored == nil || stored.Format != string(agent.FormatClaudeOAuth) || strings.TrimSpace(stored.APIKey) == "" {
		return "", false
	}
	if !sameLLMRoute(stored.Format, baseURL, proxy, stored.Format, stored.BaseURL, stored.Proxy) {
		return "", true
	}
	return strings.TrimSpace(stored.APIKey), false
}

// listClaudeModels answers POST /api/llm/models for claude-oauth: the Models
// API list for the profile's token, else Claude Code's own list. No token, or
// a 401, is reported as agent.ClaudeTokenMessage. An endpoint profile (Kimi
// Code) gets the endpoint's fixed list instead: its key is never sent to the
// Anthropic Models API, and no request is made at all.
func (s *Server) listClaudeModels(w http.ResponseWriter, r *http.Request, formToken, baseURL, proxy string, stored *db.LLMProfile) {
	if base := agent.ConfigFrom(string(agent.FormatClaudeOAuth), "", baseURL, "", "").BaseURL; base != "" {
		models := agent.BridgeEndpointModels(base)
		if len(models) == 0 {
			writeJSON(w, 200, map[string]any{"ok": false, "error": "this endpoint has no known model list; enter a model ID by hand"})
			return
		}
		values := make([]string, 0, len(models))
		for _, m := range models {
			values = append(values, m.Value)
		}
		writeJSON(w, 200, map[string]any{"ok": true, "models": values, "model_info": models})
		return
	}
	token := formToken
	if token == "" {
		var withheld bool
		if token, withheld = claudeOAuthStoredToken(stored, "", proxy); withheld {
			writeJSON(w, 200, map[string]any{"ok": false, "error": claudeTokenWithheld})
			return
		}
	}
	if token == "" {
		writeJSON(w, 200, map[string]any{"ok": false, "error": agent.ClaudeTokenMessage})
		return
	}
	var proxyURL *url.URL
	if proxy != "" {
		var err error
		if proxyURL, err = newModelURLGuard(s).validateURL(r.Context(), proxy, "proxy"); err != nil {
			writeJSON(w, 200, map[string]any{"ok": false, "error": err.Error()})
			return
		}
	}
	models, err := s.claudeAPIModels(r.Context(), token, proxy, proxyURL)
	if agent.IsClaudeAuthError(err) {
		writeJSON(w, 200, map[string]any{"ok": false, "error": claudeModelsError(err)})
		return
	}
	if len(models) == 0 {
		if models, err = claudeModelList(r.Context(), token, proxy); err != nil {
			writeJSON(w, 200, map[string]any{"ok": false, "error": claudeModelsError(err)})
			return
		}
	}
	if len(models) == 0 {
		writeJSON(w, 200, map[string]any{"ok": false, "error": "Claude Code returned no models for this token; enter a model ID by hand"})
		return
	}
	values := make([]string, 0, len(models))
	for _, m := range models {
		values = append(values, m.Value)
	}
	writeJSON(w, 200, map[string]any{"ok": true, "models": values, "model_info": models})
}

// claudeAPIModels calls the Models API through the profile's proxy with the
// same guarded transport as the other model lists.
func (s *Server) claudeAPIModels(ctx context.Context, token, proxy string, proxyURL *url.URL) ([]agent.ClaudeModel, error) {
	ctx, cancel := context.WithTimeout(ctx, claudeAPIModelsTimeout)
	defer cancel()
	guard := newModelURLGuard(s)
	base := s.modelTransport(guard, proxyURL)
	defer base.CloseIdleConnections()
	client := &http.Client{
		Transport:     &guardedModelTransport{guard: guard, base: base, proxy: proxy, checkURL: true},
		CheckRedirect: sameOriginModelRedirects{guard: guard}.CheckRedirect,
		Timeout:       claudeAPIModelsTimeout,
	}
	models, err := claudeAPIModelList(ctx, client, token)
	if err != nil && !agent.IsClaudeAuthError(err) {
		slog.Warn("[llm] claude-oauth: Models API list unavailable, showing Claude Code's list instead", "err", err)
	}
	return models, err
}

const claudeTokenWithheld = "the saved token or API key is only sent over the endpoint and proxy it was saved for: enter it again to use a different endpoint or proxy"

func claudeModelsError(err error) string {
	if agent.IsClaudeAuthError(err) {
		return agent.ClaudeTokenMessage
	}
	return "could not load the model list from Claude Code: " + err.Error()
}
