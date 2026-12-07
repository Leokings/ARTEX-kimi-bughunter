package agent

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// The claude-oauth sidecar logs in the way the Claude CLI does: the
// CLAUDE_CODE_OAUTH_TOKEN captured at startup (`claude setup-token`, the Docker
// setup) wins, otherwise the CLI uses the machine login it stores in
// $CLAUDE_CONFIG_DIR/.credentials.json (default ~/.claude/.credentials.json).
// ClaudeSubscriptionToken resolves the same credential for server-side calls
// that need it outside the sidecar (the dashboard's usage panel). The token is
// returned to the caller only; nothing here logs it.

// Credential sources, in ClaudeSubscriptionToken's second result.
const (
	ClaudeCredentialEnv   = "env"   // CLAUDE_CODE_OAUTH_TOKEN
	ClaudeCredentialLogin = "login" // the CLI's machine login file
)

var (
	// ErrClaudeNoCredential: neither CLAUDE_CODE_OAUTH_TOKEN nor a machine login.
	ErrClaudeNoCredential = errors.New("no Claude subscription login: set CLAUDE_CODE_OAUTH_TOKEN or log in with the claude CLI on this host")
	// ErrClaudeLoginExpired: the machine login's access token has expired. The
	// CLI refreshes it on its next run; ARTEX does not refresh it itself.
	ErrClaudeLoginExpired = errors.New("the Claude CLI login's access token has expired; the claude CLI refreshes it the next time it runs")
)

// ClaudeSubscriptionToken returns the OAuth access token the claude-oauth
// sidecar would use, and where it came from.
func ClaudeSubscriptionToken(now time.Time) (token, source string, err error) {
	if tok := capturedClaudeToken.Load(); tok != nil {
		if v := strings.TrimSpace(*tok); v != "" {
			return v, ClaudeCredentialEnv, nil
		}
	} else if v := strings.TrimSpace(os.Getenv(claudeOAuthTokenEnv)); v != "" {
		// Not captured (the scrub is off): the variable is still in the environment.
		return v, ClaudeCredentialEnv, nil
	}
	return claudeMachineLoginToken(claudeCredentialsPath(), now)
}

// claudeLoginFileEnv names a Claude CLI credentials file (.credentials.json)
// to read usage with. A `claude setup-token` token is inference-only: the
// usage endpoint answers it 403 (it requires the user:profile scope), while an
// interactive `claude` login has that scope. Docker setups mount the host's
// login file read-only and point this variable at it.
const claudeLoginFileEnv = "ARTEX_CLAUDE_LOGIN_FILE"

// ClaudeUsageToken returns the token for the subscription's usage endpoint:
// the login in $ARTEX_CLAUDE_LOGIN_FILE when that file holds one (an expired
// one is reported, not skipped: the other token could not read usage either),
// otherwise the sidecar's credential (ClaudeSubscriptionToken).
func ClaudeUsageToken(now time.Time) (token, source string, err error) {
	if path := strings.TrimSpace(os.Getenv(claudeLoginFileEnv)); path != "" {
		tok, src, lerr := claudeMachineLoginToken(path, now)
		if lerr == nil || errors.Is(lerr, ErrClaudeLoginExpired) {
			return tok, src, lerr
		}
	}
	return ClaudeSubscriptionToken(now)
}

func claudeCredentialsPath() string {
	dir := strings.TrimSpace(os.Getenv("CLAUDE_CONFIG_DIR"))
	if dir == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return ""
		}
		dir = filepath.Join(home, ".claude")
	}
	return filepath.Join(dir, ".credentials.json")
}

// claudeMachineLoginToken reads the access token of the CLI's stored login.
func claudeMachineLoginToken(path string, now time.Time) (string, string, error) {
	if path == "" {
		return "", "", ErrClaudeNoCredential
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return "", "", ErrClaudeNoCredential
	}
	var f struct {
		ClaudeAiOauth *struct {
			AccessToken string `json:"accessToken"`
			ExpiresAt   int64  `json:"expiresAt"` // unix milliseconds
		} `json:"claudeAiOauth"`
	}
	if json.Unmarshal(raw, &f) != nil || f.ClaudeAiOauth == nil || strings.TrimSpace(f.ClaudeAiOauth.AccessToken) == "" {
		return "", "", ErrClaudeNoCredential
	}
	if exp := f.ClaudeAiOauth.ExpiresAt; exp > 0 && !now.Before(time.UnixMilli(exp)) {
		return "", ClaudeCredentialLogin, ErrClaudeLoginExpired
	}
	return strings.TrimSpace(f.ClaudeAiOauth.AccessToken), ClaudeCredentialLogin, nil
}
