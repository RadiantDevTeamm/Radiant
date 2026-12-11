import { createClient } from "npm:@supabase/supabase-js@2.49.1";

const PROVIDERS = {
  openai: { kind: "openai", url: "https://api.openai.com/v1/chat/completions" },
  groq: { kind: "openai", url: "https://api.groq.com/openai/v1/chat/completions" },
  perplexity: { kind: "openai", url: "https://api.perplexity.ai/chat/completions" },
  kimi: { kind: "openai", url: "https://api.moonshot.cn/v1/chat/completions" },
  deepseek: { kind: "openai", url: "https://api.deepseek.com/chat/completions" },
  mistral: { kind: "openai", url: "https://api.mistral.ai/v1/chat/completions" },
  openrouter: { kind: "openai", url: "https://openrouter.ai/api/v1/chat/completions" },
  anthropic: { kind: "anthropic", url: "https://api.anthropic.com/v1/messages" },
  gemini: { kind: "gemini", url: "https://generativelanguage.googleapis.com" },
} as const;

type Provider = keyof typeof PROVIDERS;
type ChatMessage = { role: string; content: string | Array<Record<string, unknown>> };

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const json = (body: unknown, status = 200, headers: HeadersInit = {}, origin?: string) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(origin), ...headers },
  });

function allowedOrigins(): string[] {
  return (Deno.env.get("RADIANT_ALLOWED_ORIGINS") ?? "")
    .split(",").map((s) => s.trim()).filter(Boolean);
}
function corsHeaders(origin?: string): Record<string, string> {
  const allowed = allowedOrigins();
  const selected = origin && (allowed.includes("*") || allowed.includes(origin))
    ? (allowed.includes("*") ? "*" : origin)
    : (allowed.includes("*") ? "*" : allowed[0] ?? "null");
  return {
    "Access-Control-Allow-Origin": selected,
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}
function isProvider(value: unknown): value is Provider {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(PROVIDERS, value);
}
function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
function unbase64(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
}
async function encryptionKey(): Promise<CryptoKey> {
  const raw = Deno.env.get("RADIANT_KEY_ENCRYPTION_SECRET");
  if (!raw) throw new Error("Server encryption is not configured");
  const bytes = unbase64(raw);
  if (bytes.length !== 32) throw new Error("Encryption secret must decode to 32 bytes");
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}
async function encryptSecret(secret: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv }, await encryptionKey(), encoder.encode(secret),
  );
  return { key_ciphertext: base64(new Uint8Array(encrypted)), key_iv: base64(iv) };
}
async function decryptSecret(ciphertext: string, iv: string): Promise<string> {
  const clear = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: unbase64(iv) }, await encryptionKey(), unbase64(ciphertext),
  );
  return decoder.decode(clear);
}
async function readRequestBodyLimited(req: Request, maxBytes: number): Promise<string> {
  const declaredLength = Number(req.headers.get("Content-Length") ?? 0);
  if (declaredLength > maxBytes) throw new Error("Request body too large");
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error("Request body too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return decoder.decode(bytes);
}
function safeMessages(value: unknown): ChatMessage[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 100) {
    throw new Error("messages must contain between 1 and 100 items");
  }
  for (const item of value) {
    if (!item || typeof item !== "object" || !["system", "user", "assistant"].includes((item as ChatMessage).role)) {
      throw new Error("Invalid message role");
    }
    const content = (item as ChatMessage).content;
    if (typeof content === "string") {
      if (content.length > 200_000) throw new Error("Message content is too large");
    } else if (Array.isArray(content)) {
      if (content.length > 100) throw new Error("Too many content parts");
      for (const part of content) {
        if (!part || typeof part !== "object" || typeof part.type !== "string") {
          throw new Error("Invalid message content part");
        }
        if (part.type === "text" && typeof part.text !== "string") {
          throw new Error("Invalid text content part");
        }
        if (part.type === "image_url") {
          const imageUrl = (part.image_url as { url?: unknown } | undefined)?.url;
          if (typeof imageUrl !== "string" || imageUrl.length > 15_000_000 ||
              !(imageUrl.startsWith("data:image/") || /^https:\/\//i.test(imageUrl))) {
            throw new Error("Invalid image URL content part");
          }
        }
      }
    } else throw new Error("Invalid message content");
  }
  return value as ChatMessage[];
}
function toAnthropicMessages(messages: ChatMessage[]) {
  const system = messages.find((m) => m.role === "system");
  const converted = messages.filter((m) => m.role !== "system").map((m) => ({
    role: m.role === "assistant" ? "assistant" : "user",
    content: typeof m.content === "string" ? m.content : m.content.map((part) => {
      if (part.type === "text") return { type: "text", text: String(part.text ?? "") };
      if (part.type === "image_url") {
        const url = (part.image_url as { url?: string } | undefined)?.url ?? "";
        const match = url.match(/^data:(image\/[\w+.-]+);base64,([\s\S]+)$/);
        if (match) return { type: "image", source: { type: "base64", media_type: match[1], data: match[2] } };
      }
      return { type: "text", text: "[unsupported content]" };
    }),
  }));
  return { system: typeof system?.content === "string" ? system.content : undefined, messages: converted };
}
function toGeminiContents(messages: ChatMessage[]) {
  const system = messages.find((m) => m.role === "system");
  const contents = messages.filter((m) => m.role !== "system").map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: typeof m.content === "string" ? [{ text: m.content }] : m.content.map((part) => {
      if (part.type === "text") return { text: String(part.text ?? "") };
      if (part.type === "image_url") {
        const url = (part.image_url as { url?: string } | undefined)?.url ?? "";
        const match = url.match(/^data:(image\/[\w+.-]+);base64,([\s\S]+)$/);
        if (match) return { inline_data: { mime_type: match[1], data: match[2] } };
      }
      return { text: "[unsupported content]" };
    }),
  }));
  return {
    contents,
    systemInstruction: typeof system?.content === "string" ? { parts: [{ text: system.content }] } : undefined,
    generationConfig: { maxOutputTokens: 4096 },
  };
}
function extractText(provider: Provider, payload: Record<string, unknown>): string {
  if (provider === "anthropic") {
    const delta = payload.delta as Record<string, unknown> | undefined;
    return payload.type === "content_block_delta" && delta?.type === "text_delta" ? String(delta.text ?? "") : "";
  }
  if (provider === "gemini") {
    const candidates = payload.candidates as Array<Record<string, unknown>> | undefined;
    const content = candidates?.[0]?.content as Record<string, unknown> | undefined;
    const parts = content?.parts as Array<Record<string, unknown>> | undefined;
    return String(parts?.map((p) => p.text ?? "").join("") ?? "");
  }
  const choices = payload.choices as Array<Record<string, unknown>> | undefined;
  const delta = choices?.[0]?.delta as Record<string, unknown> | undefined;
  return String(delta?.content ?? "");
}
function sse(text: string): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
}
async function handleChat(userId: string, body: Record<string, unknown>, admin: ReturnType<typeof createClient>, origin?: string) {
  const provider = body.provider;
  const keyId = typeof body.keyId === "string" ? body.keyId.trim() : "";
  if (!isProvider(provider)) return json({ error: "Unsupported provider" }, 400, {}, origin);
  if (!keyId || keyId.length > 128) return json({ error: "A valid keyId is required" }, 400, {}, origin);
  const model = typeof body.model === "string" ? body.model.trim() : "";
  if (!model || model.length > 200) return json({ error: "A valid model is required" }, 400, {}, origin);
  let messages: ChatMessage[];
  try { messages = safeMessages(body.messages); } catch (e) {
    return json({ error: e instanceof Error ? e.message : "Invalid messages" }, 400, {}, origin);
  }
  const { data: saved, error: keyError } = await admin.from("radiant_provider_keys")
    .select("key_ciphertext,key_iv").eq("user_id", userId).eq("key_id", keyId).eq("provider", provider).maybeSingle();
  if (keyError) return json({ error: "Could not load provider credentials" }, 500, {}, origin);
  if (!saved) return json({ error: "No API key saved for this provider" }, 404, {}, origin);
  let apiKey: string;
  try { apiKey = await decryptSecret(saved.key_ciphertext, saved.key_iv); } catch {
    return json({ error: "Could not decrypt provider credentials" }, 500, {}, origin);
  }

  const cfg = PROVIDERS[provider];
  let url = cfg.url;
  let headers: Record<string, string> = { "Content-Type": "application/json" };
  let requestBody: Record<string, unknown>;

  if (cfg.kind === "openai") {
    headers.Authorization = `Bearer ${apiKey}`;
    requestBody = { model, messages, stream: true };
  } else if (cfg.kind === "anthropic") {
    const converted = toAnthropicMessages(messages);
    headers["x-api-key"] = apiKey;
    headers["anthropic-version"] = "2023-06-01";
    requestBody = { model, max_tokens: 4096, stream: true, ...converted };
  } else {
    url = `${cfg.url}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
    headers["x-goog-api-key"] = apiKey;
    requestBody = toGeminiContents(messages);
  }

  let upstream: Response;
  try {
    upstream = await fetch(url, { method: "POST", headers, body: JSON.stringify(requestBody), signal: AbortSignal.timeout(90_000) });
  } catch {
    return json({ error: "Provider connection failed" }, 502, {}, origin);
  }
  if (!upstream.ok) {
    const detail = (await upstream.text().catch(() => "")).slice(0, 500);
    return json({ error: `Provider returned HTTP ${upstream.status}`, detail }, 502, {}, origin);
  }
  if (!upstream.body) return json({ error: "Provider returned an empty stream" }, 502, {}, origin);

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const reader = upstream.body!.getReader();
      let buffer = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith("data:")) continue;
            const data = trimmed.slice(5).trim();
            if (!data || data === "[DONE]") continue;
            try {
              const payload = JSON.parse(data) as Record<string, unknown>;
              const delta = extractText(provider, payload);
              if (delta) controller.enqueue(sse(delta));
            } catch { /* Ignore non-JSON SSE frames. */ }
          }
        }
        if (buffer.trim().startsWith("data:")) {
          const data = buffer.trim().slice(5).trim();
          if (data && data !== "[DONE]") {
            try {
              const delta = extractText(provider, JSON.parse(data));
              if (delta) controller.enqueue(sse(delta));
            } catch { /* Ignore incomplete trailing frame. */ }
          }
        }
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      } catch {
        controller.enqueue(encoder.encode(`event: error\ndata: ${JSON.stringify({ error: "Provider stream interrupted" })}\n\n`));
        controller.close();
      } finally {
        reader.releaseLock();
      }
    },
    cancel() { upstream.body?.cancel(); },
  });
  return new Response(stream, {
    headers: {
      ...corsHeaders(origin),
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

Deno.serve(async (req) => {
  const origin = req.headers.get("Origin") ?? undefined;
  const cors = corsHeaders(origin);
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405, cors);

  const allowed = allowedOrigins();
  if (origin && !allowed.includes("*") && !allowed.includes(origin)) {
    return json({ error: "Origin not allowed" }, 403, cors);
  }
  const authorization = req.headers.get("Authorization") ?? "";
  const token = authorization.replace(/^Bearer\s+/i, "");
  if (!token || token === authorization) return json({ error: "Authentication required" }, 401, cors);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !anonKey || !serviceRoleKey) {
    return json({ error: "Router server is not configured" }, 500, cors);
  }

  const authClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: authData, error: authError } = await authClient.auth.getUser(token);
  if (authError || !authData.user) return json({ error: "Invalid session" }, 401, cors);
  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  let raw: string;
  try {
    raw = await readRequestBodyLimited(req, 20_000_000);
  } catch (error) {
    if (error instanceof Error && error.message === "Request body too large") {
      return json({ error: "Request too large" }, 413, cors);
    }
    return json({ error: "Could not read request body" }, 400, cors);
  }

  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid JSON object");
  } catch {
    return json({ error: "Invalid request body" }, 400, cors);
  }

  const action = body.action;
  if (action === "keys.put") {
    const provider = body.provider;
    const keyId = typeof body.keyId === "string" ? body.keyId.trim() : "";
    const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
    if (!isProvider(provider)) return json({ error: "Unsupported provider" }, 400, cors);
    if (!keyId || keyId.length > 128) return json({ error: "Invalid keyId" }, 400, cors);
    if (!apiKey || apiKey.length > 4096) return json({ error: "Invalid API key" }, 400, cors);
    try {
      const encrypted = await encryptSecret(apiKey);
      const { error } = await admin.from("radiant_provider_keys").upsert({
        user_id: authData.user.id, key_id: keyId, provider, ...encrypted, updated_at: new Date().toISOString(),
      }, { onConflict: "user_id,key_id" });
      if (error) return json({ error: "Could not save provider credentials" }, 500, cors);
      return json({ ok: true, provider, keyId }, 200, cors);
    } catch {
      return json({ error: "Credential encryption is not configured" }, 500, cors);
    }
  }
  if (action === "keys.delete") {
    const keyId = typeof body.keyId === "string" ? body.keyId.trim() : "";
    if (!keyId || keyId.length > 128) return json({ error: "Invalid keyId" }, 400, cors);
    const { error } = await admin.from("radiant_provider_keys").delete()
      .eq("user_id", authData.user.id).eq("key_id", keyId);
    if (error) return json({ error: "Could not delete provider credentials" }, 500, cors);
    return json({ ok: true, keyId }, 200, cors);
  }
  if (action === "keys.list") {
    const { data, error } = await admin.from("radiant_provider_keys").select("key_id,provider,updated_at")
      .eq("user_id", authData.user.id);
    if (error) return json({ error: "Could not list provider credentials" }, 500, cors);
    return json({ keys: data ?? [] }, 200, cors);
  }
  if (action === "models.list") {
    const provider = body.provider;
    const keyId = typeof body.keyId === "string" ? body.keyId.trim() : "";
    if (provider !== "gemini") return json({ error: "Model discovery currently supports Gemini only" }, 400, cors);
    if (!keyId || keyId.length > 128) return json({ error: "A valid keyId is required" }, 400, cors);
    const { data: saved, error: keyError } = await admin.from("radiant_provider_keys")
      .select("key_ciphertext,key_iv").eq("user_id", authData.user.id).eq("key_id", keyId).eq("provider", "gemini").maybeSingle();
    if (keyError) return json({ error: "Could not load provider credentials" }, 500, cors);
    if (!saved) return json({ error: "No Gemini API key saved for this model" }, 404, cors);
    let apiKey: string;
    try { apiKey = await decryptSecret(saved.key_ciphertext, saved.key_iv); } catch {
      return json({ error: "Could not decrypt provider credentials" }, 500, cors);
    }
    try {
      const response = await fetch("https://generativelanguage.googleapis.com/v1beta/models?key=" + encodeURIComponent(apiKey), {
        method: "GET",
        signal: AbortSignal.timeout(20_000),
      });
      const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
      if (!response.ok) {
        return json({
          error: "Gemini model discovery failed",
          providerStatus: response.status,
          detail: typeof payload.error === "object" && payload.error !== null
            ? String((payload.error as Record<string, unknown>).message ?? "Gemini API request failed").slice(0, 500)
            : "Gemini API request failed",
        }, 502, cors);
      }
      const models = Array.isArray(payload.models) ? payload.models as Array<Record<string, unknown>> : [];
      const available = models
        .filter((model) => Array.isArray(model.supportedGenerationMethods) &&
          (model.supportedGenerationMethods as unknown[]).includes("generateContent"))
        .map((model) => ({
          id: String(model.name ?? "").replace(/^models\//, ""),
          displayName: String(model.displayName ?? model.name ?? ""),
          description: String(model.description ?? "").slice(0, 300),
          inputTokenLimit: typeof model.inputTokenLimit === "number" ? model.inputTokenLimit : null,
          outputTokenLimit: typeof model.outputTokenLimit === "number" ? model.outputTokenLimit : null,
        }))
        .filter((model) => model.id.length > 0);
      return json({ provider: "gemini", models: available }, 200, cors);
    } catch {
      return json({ error: "Could not connect to Gemini model discovery endpoint" }, 502, cors);
    }
  }
  if (action === "chat.completions") {
    return await handleChat(authData.user.id, body, admin, origin);
  }
  return json({ error: "Unknown action" }, 400, cors);
});
