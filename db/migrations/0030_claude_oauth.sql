ALTER TABLE llm_profiles DROP CONSTRAINT IF EXISTS llm_profiles_format_check;
ALTER TABLE llm_profiles ADD CONSTRAINT llm_profiles_format_check
    CHECK (format IN ('openai','anthropic','openai-responses','ollama','bedrock-gateway','claude-oauth'));

-- credential: 'token:' plus a SHA-256 prefix of the profile's token; never the token.
CREATE TABLE IF NOT EXISTS task_llm_waits (
    task_id     BIGINT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    wait_until  TIMESTAMPTZ NOT NULL,
    reason      TEXT NOT NULL DEFAULT '',
    credential  TEXT NOT NULL DEFAULT '',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
DROP TRIGGER IF EXISTS trg_task_llm_waits_upd ON task_llm_waits;
CREATE TRIGGER trg_task_llm_waits_upd BEFORE UPDATE ON task_llm_waits
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();
