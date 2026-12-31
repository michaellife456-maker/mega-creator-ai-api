import {
  buildPrompt,
  buildConversationPrompt,
  buildCreationPrompt,
  CONTENT_PROMPTS,
} from "./prompts";

/*
 * MEGA CREATOR AI — CLOUDFLARE WORKER
 *
 * Launch security:
 * - Supabase authentication and confirmed-email checks
 * - Request-body size enforcement
 * - Cloudflare Worker rate limiting
 * - Strict origin allow-list and security response headers
 * - AI generation hard lock: MUST remain false
 *
 * Human verification and its receipt/database workflow have been removed.
 */

interface RateLimitBinding {
  limit(options: { key: string; delta?: number }): Promise<{ success: boolean }>;
}

interface Env {
  OPENAI_API_KEY: string;
  OPENAI_MODEL: string;
  ALLOWED_ORIGINS: string;
  AI_GENERATION_ENABLED: string;
  SUPABASE_URL: string;
  SUPABASE_PUBLISHABLE_KEY: string;
  API_RATE_LIMITER: RateLimitBinding;
}

type RequestBody = {
  type?: unknown;
  topic?: unknown;
  message?: unknown;
  studio?: unknown;
  history?: unknown;
};

type SupabaseUser = {
  id: string;
  email?: string;
  email_confirmed_at?: string | null;
  confirmed_at?: string | null;
};

const DEFAULT_MODEL = "gpt-4o-mini";
const MAX_MESSAGE_LENGTH = 1000;
const MAX_HISTORY_LENGTH = 10000;
const MAX_REQUEST_LENGTH = 20000;
const MAX_OUTPUT_TOKENS = 4000;
const OPENAI_URL = "https://api.openai.com/v1/chat/completions";

/* DO NOT CHANGE: AI generation remains disabled. */
const AI_GENERATION_ALLOWED = false;

function json(data: unknown, status = 200, origin = ""): Response {
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "geolocation=()",
    Vary: "Origin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
  };
  if (origin) headers["Access-Control-Allow-Origin"] = origin;
  return new Response(JSON.stringify(data), { status, headers });
}

function getText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function getSupabaseBaseUrl(env: Env): string {
  return (env.SUPABASE_URL || "").replace(/\/+$/, "");
}

/* Supabase authentication and confirmed-email checks. */
async function verifySupabaseUser(
  request: Request,
  env: Env,
): Promise<{ ok: boolean; user?: SupabaseUser; reason?: string }> {
  const authorization = request.headers.get("Authorization") || "";
  if (!authorization.startsWith("Bearer ")) return { ok: false, reason: "missing-login" };
  const accessToken = authorization.slice(7).trim();
  if (!accessToken || accessToken.length > 8192) return { ok: false, reason: "invalid-login" };
  if (!env.SUPABASE_URL || !env.SUPABASE_PUBLISHABLE_KEY) {
    return { ok: false, reason: "authentication-not-configured" };
  }

  try {
    const response = await fetch(`${getSupabaseBaseUrl(env)}/auth/v1/user`, {
      method: "GET",
      headers: {
        apikey: env.SUPABASE_PUBLISHABLE_KEY,
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) return { ok: false, reason: "invalid-login" };
    const user = (await response.json()) as SupabaseUser;
    if (!user || typeof user.id !== "string" || !user.id) {
      return { ok: false, reason: "invalid-login" };
    }
    if (!user.email_confirmed_at && !user.confirmed_at) {
      return { ok: false, reason: "email-not-verified" };
    }
    return { ok: true, user };
  } catch {
    return { ok: false, reason: "authentication-service-error" };
  }
}

/* Rate limiting remains active and fails closed. */
async function checkRateLimit(env: Env, key: string): Promise<boolean> {
  try {
    if (!env.API_RATE_LIMITER) return false;
    const result = await env.API_RATE_LIMITER.limit({ key, delta: 1 });
    return result.success === true;
  } catch {
    return false;
  }
}

function getClientIp(request: Request): string {
  return request.headers.get("CF-Connecting-IP") || "unknown";
}

/* Request parsing with actual streamed body-size enforcement. */
async function readRequestBody(request: Request): Promise<RequestBody | null> {
  const lengthHeader = request.headers.get("Content-Length");
  if (lengthHeader !== null) {
    if (!/^\d+$/.test(lengthHeader.trim())) return null;
    const declaredLength = Number(lengthHeader);
    if (!Number.isSafeInteger(declaredLength) || declaredLength > MAX_REQUEST_LENGTH) return null;
  }
  if (!request.body) return null;

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalLength = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalLength += value.byteLength;
      if (totalLength > MAX_REQUEST_LENGTH) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    if (totalLength === 0) return null;
    const completeBody = new Uint8Array(totalLength);
    let offset = 0;
    for (const chunk of chunks) {
      completeBody.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const bodyText = new TextDecoder("utf-8", { fatal: true }).decode(completeBody);
    const parsed: unknown = JSON.parse(bodyText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as RequestBody;
  } catch {
    try { await reader.cancel(); } catch { /* Ignore cancellation errors. */ }
    return null;
  } finally {
    reader.releaseLock();
  }
}

function validateCreativeInput(message: string, history: string): string | null {
  if (!message) return "Enter your creative request.";
  if (message.length > MAX_MESSAGE_LENGTH) return "Your request must not exceed 1000 characters.";
  if (history.length > MAX_HISTORY_LENGTH) return "Conversation history is too long.";
  return null;
}

async function callAI(env: Env, prompt: string): Promise<string> {
  if (!env.OPENAI_API_KEY) throw new Error("AI service is not configured.");
  const response = await fetch(OPENAI_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.OPENAI_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: env.OPENAI_MODEL || DEFAULT_MODEL,
      messages: [{ role: "user", content: prompt }],
      max_tokens: MAX_OUTPUT_TOKENS,
      temperature: 0.8,
    }),
    signal: AbortSignal.timeout(120000),
  });
  const result = (await response.json()) as {
    choices?: Array<{ message?: { content?: string | null } }>;
    error?: { message?: string };
  };
  if (!response.ok) throw new Error("AI request failed.");
  const content = result.choices?.[0]?.message?.content || "";
  if (!content.trim()) throw new Error("The AI returned an empty response.");
  return content.trim();
}

function authError(reason: string | undefined, origin: string): Response {
  if (reason === "email-not-verified") {
    return json({
      success: false,
      emailVerificationRequired: true,
      error: "Please verify your email address before continuing.",
    }, 403, origin);
  }
  if (reason === "authentication-service-error") {
    return json({
      success: false,
      error: "We could not verify your account. Please try again.",
    }, 503, origin);
  }
  if (reason === "authentication-not-configured") {
    return json({
      success: false,
      error: "Account authentication is not configured.",
    }, 500, origin);
  }
  return json({
    success: false,
    loginRequired: true,
    error: "Please sign in with your verified account.",
  }, 401, origin);
}

/* Main Worker. */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = request.headers.get("Origin") || "";
    const allowedOrigins = (env.ALLOWED_ORIGINS || "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);

    if (origin && !allowedOrigins.includes(origin)) {
      return json({ success: false, error: "Origin not allowed." }, 403, origin);
    }

    if (request.method === "OPTIONS") {
      if (!origin || !allowedOrigins.includes(origin)) return new Response(null, { status: 403 });
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": origin,
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization",
          "Access-Control-Max-Age": "86400",
          Vary: "Origin",
        },
      });
    }

    const url = new URL(request.url);
    const pathname = url.pathname;

    if (pathname === "/health" && request.method === "GET") {
      return json({
        success: true,
        status: "ok",
        service: "MEGA CREATOR AI",
        message: "Worker is running.",
      }, 200, origin);
    }

    if (pathname === "/api/types" && request.method === "GET") {
      return json({
        success: true,
        types: Object.keys(CONTENT_PROMPTS),
        studios: [
          "All-in-One", "Movies & Films", "Stories", "Drama", "Children",
          "Nursery Rhymes", "Social Media", "Image Prompts", "Video Prompts", "Voice Studio",
        ],
      }, 200, origin);
    }

    if (request.method !== "POST") {
      return json({ success: false, error: "Route not found." }, 404, origin);
    }

    const validRoutes = ["/api/conversation", "/api/create", "/api/generate"];
    if (!validRoutes.includes(pathname)) {
      if (pathname === "/api/register") {
        return json({
          success: false,
          error: "Use the website's Supabase email sign-up flow.",
        }, 410, origin);
      }
      return json({ success: false, error: "Route not found." }, 404, origin);
    }

    try {
      const body = await readRequestBody(request);
      if (!body) {
        return json({ success: false, error: "Invalid or oversized request body." }, 400, origin);
      }

      const account = await verifySupabaseUser(request, env);
      if (!account.ok) return authError(account.reason, origin);

      if (!(await checkRateLimit(env, `user:${account.user!.id}`))) {
        return json({
          success: false,
          error: "You are making requests too quickly. Please wait and try again.",
        }, 429, origin);
      }

      /* HARD SAFETY LOCK — keep this before every possible OpenAI call. */
      if (!AI_GENERATION_ALLOWED || env.AI_GENERATION_ENABLED !== "true") {
        return json({
          success: false,
          disabled: true,
          message: "AI generation is currently switched off.",
        }, 503, origin);
      }
      if (!env.OPENAI_API_KEY) {
        return json({ success: false, error: "AI service is not configured." }, 500, origin);
      }

      if (pathname === "/api/conversation" || pathname === "/api/create") {
        const message = getText(body.message);
        const studio = getText(body.studio) || "All-in-One";
        const history = getText(body.history);
        const validationError = validateCreativeInput(message, history);
        if (validationError) return json({ success: false, error: validationError }, 400, origin);
        const prompt = pathname === "/api/conversation"
          ? buildConversationPrompt(message, studio, history)
          : buildCreationPrompt(message, studio, history);
        const content = await callAI(env, prompt);
        return json({
          success: true,
          mode: pathname === "/api/conversation" ? "conversation" : "creation",
          content,
        }, 200, origin);
      }

      if (pathname === "/api/generate") {
        const type = getText(body.type);
        const topic = getText(body.topic);
        if (!type || !CONTENT_PROMPTS[type]) {
          return json({ success: false, error: "Unsupported content type." }, 400, origin);
        }
        if (!topic || topic.length > MAX_MESSAGE_LENGTH) {
          return json({ success: false, error: "Enter a topic of up to 1000 characters." }, 400, origin);
        }
        const content = await callAI(env, buildPrompt(type, topic));
        return json({ success: true, mode: "generation", content }, 200, origin);
      }

      return json({ success: false, error: "Route not found." }, 404, origin);
    } catch {
      /* Never log request bodies, credentials, tokens, GPS coordinates, or upstream errors. */
      return json({ success: false, error: "Something went wrong. Please try again." }, 500, origin);
    }
  },
};
