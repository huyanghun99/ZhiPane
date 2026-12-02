-- Chat/completion and embedding may be served by different OpenAI-compatible
-- providers (different hosts AND different credentials). The user-level AI
-- override previously forced both to share base_url / encrypted_api_key.
ALTER TABLE ai_configs
  ADD COLUMN IF NOT EXISTS embedding_base_url TEXT,
  ADD COLUMN IF NOT EXISTS embedding_encrypted_api_key TEXT;
