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
 * - Cloudflare Turnstile verification
 * - One-time verification receipt, stored only as a SHA-256 hash
 * - Permanent human-verification record linked to a confirmed Supabase user
 * - Supabase authentication and email-confirmation checks
 * - Actual request-body size enforcement
 * - Cloudflare Worker rate limiting
 * - GPS/location helpers retained but unused by launch routes
 * - AI generation hard lock: MUST remain false
 */

interface RateLimitBinding {
  limit(options: { key: string; delta?: number }): Promise<{ success: boolean }>;
}

interface Env {
  OPENAI_API_KEY: string;
  OPENAI_MODEL: string;
  ALLOWED_ORIGINS: string;
  TURNSTILE_SECRET_KEY: string;
  SESSION_SIGNING_SECRET?: string; // Legacy only; not used for launch verification.
  AI_GENERATION_ENABLED: string;
  SUPABASE_URL: string;
  SUPABASE_PUBLISHABLE_KEY: string;
  SUPABASE_SECRET_KEY: string;
  BIGDATACLOUD_API_KEY?: string;
  API_RATE_LIMITER: RateLimitBinding;
}

type RequestBody = {
  type?: unknown;
  topic?: unknown;
  message?: unknown;
  studio?: unknown;
  history?: unknown;
  turnstileToken?: unknown;
  verificationReceipt?: unknown;
  sessionToken?: unknown; // Ignored legacy field; never accepted as proof of verification.
  latitude?: unknown;
  longitude?: unknown;
  email?: unknown;
  password?: unknown;
  displayName?: unknown;
};

type LocationData = {
  countryCode: string;
  countryName: string;
  state: string;
  stateCode: string;
  city: string;
  town: string;
  latitude: number;
  longitude: number;
  source: "device-gps";
};

type BdcResponse = {
  countryCode?: string;
  countryName?: string;
  principalSubdivision?: string;
  principalSubdivisionCode?: string;
  city?: string;
  locality?: string;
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
const MAX_TOKEN_LENGTH = 4096;
const MAX_REQUEST_LENGTH = 20000;
const MAX_OUTPUT_TOKENS = 4000;
const ALLOWED_HOSTNAME = "michaellife456-maker.github.io";
const TURNSTILE_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const BIGDATACLOUD_URL = "https://api-bdc.net/data/reverse-geocode";
const OPENAI_URL = "https://api.openai.com/v1/chat/completions";
const encoder = new TextEncoder();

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

/* -------------------------------------------------------------------------- */
/* Legacy GPS helpers retained for possible future restoration; not called.   */
/* -------------------------------------------------------------------------- */
function getCoordinate(value: unknown, minimum: number, maximum: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < minimum || value > maximum) return null;
  return value;
}

async function verifyDeviceLocation(latitude: number, longitude: number, env: Env): Promise<LocationData | null> {
  if (!env.BIGDATACLOUD_API_KEY) throw new Error("Location service is not configured.");
  const url = new URL(BIGDATACLOUD_URL);
  url.searchParams.set("latitude", String(latitude));
  url.searchParams.set("longitude", String(longitude));
  url.searchParams.set("localityLanguage", "en");
  const response = await fetch(url.toString(), {
    method: "GET",
    headers: { "x-bdc-key": env.BIGDATACLOUD_API_KEY, Accept: "application/json" },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error("Location lookup unavailable.");
  const result = (await response.json()) as BdcResponse;
  const countryCode = getText(result.countryCode).toUpperCase();
  const countryName = getText(result.countryName);
  const state = getText(result.principalSubdivision);
  const stateCode = getText(result.principalSubdivisionCode);
  const city = getText(result.city);
  const town = getText(result.locality);
  if (!/^[A-Z]{2}$/.test(countryCode) || !countryName || !state || (!city && !town)) return null;
  return { countryCode, countryName, state, stateCode, city: city || town, town, latitude, longitude, source: "device-gps" };
}

/* -------------------------------------------------------------------------- */
/* Turnstile verification                                                     */
/* -------------------------------------------------------------------------- */
async function verifyTurnstile(token: string, secret: string, remoteIp: string): Promise<{ ok: boolean }> {
  if (!token || token.length > MAX_TOKEN_LENGTH || !secret) return { ok: false };
  try {
    const formData = new FormData();
    formData.append("secret", secret);
    formData.append("response", token);
    if (remoteIp && remoteIp !== "unknown") formData.append("remoteip", remoteIp);
    const response = await fetch(TURNSTILE_URL, {
      method: "POST",
      body: formData,
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) return { ok: false };
    const result = (await response.json()) as { success?: boolean; hostname?: string };
    return { ok: result.success === true && result.hostname === ALLOWED_HOSTNAME };
  } catch {
    return { ok: false };
  }
}

/* -------------------------------------------------------------------------- */
/* Supabase authentication and server-only administrative access             */
/* -------------------------------------------------------------------------- */
async function verifySupabaseUser(request: Request, env: Env): Promise<{ ok: boolean; user?: SupabaseUser; reason?: string }> {
  const authorization = request.headers.get("Authorization") || "";
  if (!authorization.startsWith("Bearer ")) return { ok: false, reason: "missing-login" };
  const accessToken = authorization.slice(7).trim();
  if (!accessToken || accessToken.length > 8192) return { ok: false, reason: "invalid-login" };
  if (!env.SUPABASE_URL || !env.SUPABASE_PUBLISHABLE_KEY) return { ok: false, reason: "authentication-not-configured" };
  try {
    const response = await fetch(`${getSupabaseBaseUrl(env)}/auth/v1/user`, {
      method: "GET",
      headers: { apikey: env.SUPABASE_PUBLISHABLE_KEY, Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) return { ok: false, reason: "invalid-login" };
    const user = (await response.json()) as SupabaseUser;
    if (!user || typeof user.id !== "string" || !user.id) return { ok: false, reason: "invalid-login" };
    if (!user.email_confirmed_at && !user.confirmed_at) return { ok: false, reason: "email-not-verified" };
    return { ok: true, user };
  } catch {
    return { ok: false, reason: "authentication-service-error" };
  }
}

function getAdminHeaders(env: Env): Record<string, string> {
  if (!env.SUPABASE_SECRET_KEY) throw new Error("Supabase server configuration is incomplete.");
  return {
    apikey: env.SUPABASE_SECRET_KEY,
    Authorization: `Bearer ${env.SUPABASE_SECRET_KEY}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function randomReceipt(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function createVerificationReceipt(env: Env): Promise<string> {
  const receipt = randomReceipt();
  const tokenHash = await sha256Hex(receipt);
  const response = await fetch(`${getSupabaseBaseUrl(env)}/rest/v1/human_verification_claims`, {
    method: "POST",
    headers: { ...getAdminHeaders(env), Prefer: "return=minimal" },
    body: JSON.stringify({ token_hash: tokenHash }),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error("Could not create verification receipt.");
  return receipt;
}

async function isPermanentlyVerified(userId: string, env: Env): Promise<boolean> {
  const url = new URL(`${getSupabaseBaseUrl(env)}/rest/v1/human_verifications`);
  url.searchParams.set("select", "user_id");
  url.searchParams.set("user_id", `eq.${userId}`);
  url.searchParams.set("limit", "1");
  const response = await fetch(url.toString(), {
    method: "GET",
    headers: getAdminHeaders(env),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error("Could not check verification status.");
  const rows = (await response.json()) as Array<{ user_id: string }>;
  return Array.isArray(rows) && rows.some((row) => row.user_id === userId);
}

async function claimPermanentVerification(receipt: string, userId: string, env: Env): Promise<boolean> {
  if (!receipt || receipt.length > 256) return false;
  const tokenHash = await sha256Hex(receipt);
  const response = await fetch(`${getSupabaseBaseUrl(env)}/rest/v1/rpc/claim_human_verification`, {
    method: "POST",
    headers: getAdminHeaders(env),
    body: JSON.stringify({ p_token_hash: tokenHash, p_user_id: userId }),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error("Could not claim verification receipt.");
  const result: unknown = await response.json();
  return result === true;
}

/* -------------------------------------------------------------------------- */
/* Rate limiting                                                              */
/* -------------------------------------------------------------------------- */
async function checkRateLimit(env: Env, key: string): Promise<boolean> {
  try {
    if (!env.API_RATE_LIMITER) return false;
    const result = await env.API_RATE_LIMITER.limit({ key, delta: 1 });
    return result.success === true;
  } catch {
    return false; // Fail closed.
  }
}

function getClientIp(request: Request): string {
  return request.headers.get("CF-Connecting-IP") || "unknown";
}

/* -------------------------------------------------------------------------- */
/* Request parsing and creative helpers                                       */
/* -------------------------------------------------------------------------- */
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
    headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: env.OPENAI_MODEL || DEFAULT_MODEL,
      messages: [{ role: "user", content: prompt }],
      max_tokens: MAX_OUTPUT_TOKENS,
      temperature: 0.8,
    }),
    signal: AbortSignal.timeout(120000),
  });
  const result = (await response.json()) as { choices?: Array<{ message?: { content?: string | null } }>; error?: { message?: string } };
  if (!response.ok) throw new Error("AI request failed.");
  const content = result.choices?.[0]?.message?.content || "";
  if (!content.trim()) throw new Error("The AI returned an empty response.");
  return content.trim();
}

/* -------------------------------------------------------------------------- */
/* Main Worker                                                                */
/* -------------------------------------------------------------------------- */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = request.headers.get("Origin") || "";
    const allowedOrigins = (env.ALLOWED_ORIGINS || "").split(",").map((item) => item.trim()).filter(Boolean);

    if (origin && !allowedOrigins.includes(origin)) {
      return json({ success: false, error: "Origin not allowed." }, 403);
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
      return json({ success: true, status: "ok", service: "MEGA CREATOR AI", message: "Worker is running." }, 200, origin);
    }

    if (pathname === "/api/types" && request.method === "GET") {
      return json({
        success: true,
        types: Object.keys(CONTENT_PROMPTS),
        studios: ["All-in-One", "Movies & Films", "Stories", "Drama", "Children", "Nursery Rhymes", "Social Media", "Image Prompts", "Video Prompts", "Voice Studio"],
      }, 200, origin);
    }

    /* Returning users check this route with their current Supabase access token. */
    if (pathname === "/api/verification-status" && request.method === "GET") {
      try {
        const account = await verifySupabaseUser(request, env);
        if (!account.ok) return authError(account.reason, origin);
        if (!(await checkRateLimit(env, `status:${account.user!.id}`))) {
          return json({ success: false, error: "Too many requests. Please wait and try again." }, 429, origin);
        }
        const verified = await isPermanentlyVerified(account.user!.id, env);
        return json({ success: true, verified }, 200, origin);
      } catch {
        return json({ success: false, error: "We could not check your verification status. Please try again." }, 503, origin);
      }
    }

    if (request.method !== "POST") return json({ success: false, error: "Route not found." }, 404, origin);

    const validRoutes = ["/api/verify", "/api/claim-verification", "/api/conversation", "/api/create", "/api/generate"];
    if (!validRoutes.includes(pathname)) {
      if (pathname === "/api/register") {
        return json({ success: false, error: "Use the website's Supabase email sign-up flow." }, 410, origin);
      }
      return json({ success: false, error: "Route not found." }, 404, origin);
    }

    try {
      if (pathname === "/api/verify") {
        if (!(await checkRateLimit(env, `public:verify:${getClientIp(request)}`))) {
          return json({ success: false, error: "Too many requests. Please wait and try again." }, 429, origin);
        }
        const body = await readRequestBody(request);
        if (!body) return json({ success: false, error: "Invalid or oversized request body." }, 400, origin);
        if (!env.TURNSTILE_SECRET_KEY || !env.SUPABASE_SECRET_KEY || !env.SUPABASE_URL) {
          return json({ success: false, error: "Security verification is not configured." }, 500, origin);
        }
        const turnstile = await verifyTurnstile(getText(body.turnstileToken), env.TURNSTILE_SECRET_KEY, getClientIp(request));
        if (!turnstile.ok) return json({ success: false, error: "Security verification failed. Please try again." }, 403, origin);
        const verificationReceipt = await createVerificationReceipt(env);
        return json({ success: true, message: "Human verification successful.", humanVerified: true, verificationReceipt }, 200, origin);
      }

      /* Claim the one-time receipt after Supabase confirms the user's email. */
      if (pathname === "/api/claim-verification") {
        const body = await readRequestBody(request);
        if (!body) return json({ success: false, error: "Invalid or oversized request body." }, 400, origin);
        const account = await verifySupabaseUser(request, env);
        if (!account.ok) return authError(account.reason, origin);
        if (!(await checkRateLimit(env, `claim:${account.user!.id}`))) {
          return json({ success: false, error: "Too many requests. Please wait and try again." }, 429, origin);
        }
        if (await isPermanentlyVerified(account.user!.id, env)) {
          return json({ success: true, verified: true, alreadyVerified: true }, 200, origin);
        }
        const claimed = await claimPermanentVerification(getText(body.verificationReceipt), account.user!.id, env);
        if (!claimed) return json({ success: false, verificationRequired: true, error: "Please complete human verification again." }, 403, origin);
        return json({ success: true, verified: true }, 200, origin);
      }

      /* Creative routes: confirmed account + permanent verification are required. */
      const body = await readRequestBody(request);
      if (!body) return json({ success: false, error: "Invalid or oversized request body." }, 400, origin);
      const account = await verifySupabaseUser(request, env);
      if (!account.ok) return authError(account.reason, origin);
      if (!(await checkRateLimit(env, `user:${account.user!.id}`))) {
        return json({ success: false, error: "You are making requests too quickly. Please wait and try again." }, 429, origin);
      }
      if (!env.SUPABASE_SECRET_KEY) return json({ success: false, error: "Verification service is not configured." }, 500, origin);
      if (!(await isPermanentlyVerified(account.user!.id, env))) {
        return json({ success: false, verificationRequired: true, error: "Please complete human verification before using the creative studios." }, 403, origin);
      }

      /* HARD SAFETY LOCK — keep this before every possible OpenAI call. */
      if (!AI_GENERATION_ALLOWED || env.AI_GENERATION_ENABLED !== "true") {
        return json({ success: false, disabled: true, message: "AI generation is currently switched off." }, 503, origin);
      }
      if (!env.OPENAI_API_KEY) return json({ success: false, error: "AI service is not configured." }, 500, origin);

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
        return json({ success: true, mode: pathname === "/api/conversation" ? "conversation" : "creation", content }, 200, origin);
      }

      if (pathname === "/api/generate") {
        const type = getText(body.type);
        const topic = getText(body.topic);
        if (!type || !CONTENT_PROMPTS[type]) return json({ success: false, error: "Unsupported content type." }, 400, origin);
        if (!topic || topic.length > MAX_MESSAGE_LENGTH) return json({ success: false, error: "Enter a topic of up to 1000 characters." }, 400, origin);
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

function authError(reason: string | undefined, origin: string): Response {
  if (reason === "email-not-verified") {
    return json({ success: false, emailVerificationRequired: true, error: "Please verify your email address before continuing." }, 403, origin);
  }
  if (reason === "authentication-service-error") {
    return json({ success: false, error: "We could not verify your account. Please try again." }, 503, origin);
  }
  if (reason === "authentication-not-configured") {
    return json({ success: false, error: "Account authentication is not configured." }, 500, origin);
  }
  return json({ success: false, loginRequired: true, error: "Please sign in with your verified account." }, 401, origin);
}
