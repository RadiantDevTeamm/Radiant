# Radiant

Radiant is evolving toward a unified LLM router.

## Router backend (development scaffold)

The first backend slice lives in `supabase/functions/radiant-router`. It provides authenticated actions for:
- `keys.put` — encrypt and store one provider API key per provider and user.
- `keys.list` — return configured provider names and update times (never key material).
- `keys.delete` — remove a saved provider key.
- `chat.completions` — proxy a streaming chat request to a supported provider and normalize text deltas to OpenAI-style SSE.

Supported providers: OpenAI, Anthropic, Google Gemini, Groq, Perplexity, Kimi/Moonshot, DeepSeek, Mistral, and OpenRouter.

### Required Supabase setup

1. Apply `supabase/migrations/202612110001_radiant_provider_keys.sql`.
2. Deploy the Edge Function:
   `supabase functions deploy radiant-router`
3. Configure function secrets:
   - `SUPABASE_URL`
   - `SUPABASE_ANON_KEY`
   - `SUPABASE_SERVICE_ROLE_KEY`
   - `RADIANT_KEY_ENCRYPTION_SECRET` — base64 encoding of a cryptographically random 32-byte value.
   - `RADIANT_ALLOWED_ORIGINS` — comma-separated exact frontend origins (for example `https://your-domain.example`). If unset, browser origins are not allowed; do not use `*` in production.
4. Keep JWT verification enabled. The function also validates the user's access token with Supabase Auth.

Generate an encryption secret locally with:
```sh
openssl rand -base64 32
```

Never commit real API keys, the service-role key, or the encryption secret to Git. Back up the encryption secret securely: if it is lost, previously stored provider keys cannot be decrypted.

### Important rollout note

The existing browser app is not switched to this endpoint yet. Its current provider calls and legacy `user_settings.api_keys` sync remain active until the frontend migration is implemented and tested. Do not remove the legacy key data until users have migrated their credentials successfully.

This scaffold is a development starting point, not a deployed production service. Add provider integration tests, rate limits/quotas, request timeouts, usage metering, and production-origin restrictions before public launch.
