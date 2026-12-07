package agent

import (
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

func TestClaudeMachineLoginToken(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, ".credentials.json")
	now := time.Date(2026, 12, 6, 18, 0, 0, 0, time.UTC)

	if _, _, err := claudeMachineLoginToken(path, now); !errors.Is(err, ErrClaudeNoCredential) {
		t.Errorf("missing file: %v", err)
	}
	write := func(s string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(s), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write(`{"claudeAiOauth":{"accessToken":"tok-1","expiresAt":` + strconv.FormatInt(now.Add(time.Hour).UnixMilli(), 10) + `}}`)
	if tok, src, err := claudeMachineLoginToken(path, now); err != nil || tok != "tok-1" || src != ClaudeCredentialLogin {
		t.Errorf("valid login = %q %q %v", tok, src, err)
	}
	write(`{"claudeAiOauth":{"accessToken":"tok-1","expiresAt":` + strconv.FormatInt(now.Add(-time.Minute).UnixMilli(), 10) + `}}`)
	if _, src, err := claudeMachineLoginToken(path, now); !errors.Is(err, ErrClaudeLoginExpired) || src != ClaudeCredentialLogin {
		t.Errorf("expired login = %q %v", src, err)
	}
	write(`{"mcpOAuth":{}}`)
	if _, _, err := claudeMachineLoginToken(path, now); !errors.Is(err, ErrClaudeNoCredential) {
		t.Errorf("no claudeAiOauth: %v", err)
	}
}

// CLAUDE_CODE_OAUTH_TOKEN wins over the machine login, as in the CLI; an
// empty captured value falls back to the machine login.
func TestClaudeSubscriptionTokenPrecedence(t *testing.T) {
	prev := capturedClaudeToken.Load()
	t.Cleanup(func() { capturedClaudeToken.Store(prev) })
	dir := t.TempDir()
	t.Setenv("CLAUDE_CONFIG_DIR", dir)
	now := time.Now()
	if err := os.WriteFile(filepath.Join(dir, ".credentials.json"), []byte(`{"claudeAiOauth":{"accessToken":"machine","expiresAt":`+strconv.FormatInt(now.Add(time.Hour).UnixMilli(), 10)+`}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	env := "from-env"
	capturedClaudeToken.Store(&env)
	if tok, src, err := ClaudeSubscriptionToken(now); err != nil || tok != "from-env" || src != ClaudeCredentialEnv {
		t.Errorf("captured token = %q %q %v", tok, src, err)
	}
	empty := ""
	capturedClaudeToken.Store(&empty)
	if tok, src, err := ClaudeSubscriptionToken(now); err != nil || tok != "machine" || src != ClaudeCredentialLogin {
		t.Errorf("empty capture = %q %q %v", tok, src, err)
	}
	capturedClaudeToken.Store(nil)
	t.Setenv(claudeOAuthTokenEnv, "live-env")
	if tok, src, err := ClaudeSubscriptionToken(now); err != nil || tok != "live-env" || src != ClaudeCredentialEnv {
		t.Errorf("uncaptured env = %q %q %v", tok, src, err)
	}
}

// The usage panel prefers the login file named by ARTEX_CLAUDE_LOGIN_FILE (a
// setup-token cannot read usage); an expired one is reported, and a file
// without a login (the compose default mounts /dev/null) falls back.
func TestClaudeUsageTokenPrefersLoginFile(t *testing.T) {
	prev := capturedClaudeToken.Load()
	t.Cleanup(func() { capturedClaudeToken.Store(prev) })
	env := "from-env"
	capturedClaudeToken.Store(&env)
	t.Setenv("CLAUDE_CONFIG_DIR", t.TempDir())
	now := time.Now()
	path := filepath.Join(t.TempDir(), "login.json")
	t.Setenv(claudeLoginFileEnv, path)
	write := func(s string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(s), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	if tok, src, err := ClaudeUsageToken(now); err != nil || tok != "from-env" || src != ClaudeCredentialEnv {
		t.Errorf("missing login file = %q %q %v", tok, src, err)
	}
	write("")
	if tok, src, err := ClaudeUsageToken(now); err != nil || tok != "from-env" || src != ClaudeCredentialEnv {
		t.Errorf("empty login file = %q %q %v", tok, src, err)
	}
	write(`{"claudeAiOauth":{"accessToken":"full-scope","expiresAt":` + strconv.FormatInt(now.Add(time.Hour).UnixMilli(), 10) + `}}`)
	if tok, src, err := ClaudeUsageToken(now); err != nil || tok != "full-scope" || src != ClaudeCredentialLogin {
		t.Errorf("login file = %q %q %v", tok, src, err)
	}
	write(`{"claudeAiOauth":{"accessToken":"full-scope","expiresAt":` + strconv.FormatInt(now.Add(-time.Minute).UnixMilli(), 10) + `}}`)
	if _, src, err := ClaudeUsageToken(now); !errors.Is(err, ErrClaudeLoginExpired) || src != ClaudeCredentialLogin {
		t.Errorf("expired login file = %q %v", src, err)
	}
}
