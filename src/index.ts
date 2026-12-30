import {
  buildPrompt,
  buildConversationPrompt,
  buildCreationPrompt,
  CONTENT_PROMPTS
} from "./prompts";

/*
MEGA CREATOR AI — CLOUDFLARE WORKER

Security:
- Cloudflare Turnstile human verification
- Signed 24-hour human-verification sessions
- Original GPS/location implementation retained for future restoration
- Supabase registration and authenticated-user/email-confirmation checks
- Actual request-body size enforcement
- Cloudflare Worker rate limiting
- AI generation hard lock (must remain disabled)
*/

interface RateLimitBinding {
  limit(options: {
    key: string;
    delta?: number;
  }): Promise<{ success: boolean }>;
}

interface Env {
  OPENAI_API_KEY: string;
  OPENAI_MODEL: string;
  ALLOWED_ORIGINS: string;
  TURNSTILE_SECRET_KEY: string;
  SESSION_SIGNING_SECRET: string;
  AI_GENERATION_ENABLED: string;
  SUPABASE_URL: string;
  SUPABASE_PUBLISHABLE_KEY: string;
  BIGDATACLOUD_API_KEY: string;
  API_RATE_LIMITER: RateLimitBinding;
}

type RequestBody = {
  type?: unknown;
  topic?: unknown;
  message?: unknown;
  studio?: unknown;
  history?: unknown;
  turnstileToken?: unknown;
  sessionToken?: unknown;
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

type SafeLocationData = Omit<LocationData, "latitude" | "longitude">;

type BdcResponse = {
  countryCode?: string;
  countryName?: string;
  principalSubdivision?: string;
  principalSubdivisionCode?: string;
  city?: string;
  locality?: string;
};

type TurnstileCheck = {
  ok: boolean;
  reason?: string;
};

type SupabaseUser = {
  id: string;
  email?: string;
  email_confirmed_at?: string | null;
  confirmed_at?: string | null;
};

type SessionPayload = {
  aud: string;
  iat: number;
  exp: number;
  location: SafeLocationData;
};

type HumanSessionPayload = {
  aud: string;
  iat: number;
  exp: number;
  humanVerified: true;
  verification: "cloudflare-turnstile";
};

const DEFAULT_MODEL = "gpt-4o-mini";
const MAX_MESSAGE_LENGTH = 1000;
const MAX_HISTORY_LENGTH = 10000;
const MAX_TOKEN_LENGTH = 4096;
const MAX_REQUEST_LENGTH = 20000;
const MAX_OUTPUT_TOKENS = 4000;
const SESSION_DURATION = 24 * 60 * 60;
const SESSION_AUDIENCE = "mega-creator-ai";

const ALLOWED_HOSTNAME = "michaellife456-maker.github.io";
const TURNSTILE_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const BIGDATACLOUD_URL = "https://api-bdc.net/data/reverse-geocode";
const OPENAI_URL = "https://api.openai.com/v1/chat/completions";

const encoder = new TextEncoder();

/* DO NOT CHANGE: AI generation remains disabled. */
const AI_GENERATION_ALLOWED = false;

/* -------------------------------------------------------
   STANDARD JSON RESPONSE AND SECURITY HEADERS
------------------------------------------------------- */

function json(data: unknown, status = 200, origin = ""): Response {
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "geolocation=()",
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization"
  };

  if (origin) {
    headers["Access-Control-Allow-Origin"] = origin;
  }

  return new Response(JSON.stringify(data), {
    status,
    headers
  });
}

function getText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/* -------------------------------------------------------
   ORIGINAL GPS IMPLEMENTATION
   RETAINED BUT NOT USED BY CURRENT LAUNCH ROUTES
------------------------------------------------------- */

function getCoordinate(
  value: unknown,
  minimum: number,
  maximum: number
): number | null {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < minimum ||
    value > maximum
  ) {
    return null;
  }

  return value;
}

/* -------------------------------------------------------
   SIGNED SESSION HELPERS
------------------------------------------------------- */

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function base64UrlDecode(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error("Invalid encoded value.");
  }

  const base64 = value
    .replace(/-/g, "+")
    .replace(/_/g, "/");

  const padded =
    base64 + "=".repeat((4 - base64.length % 4) % 4);

  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);

  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }

  return bytes;
}

async function getSigningKey(secret: string): Promise<CryptoKey> {
  if (!secret || secret.length < 32) {
    throw new Error("Invalid signing configuration.");
  }

  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

/* Original GPS session creator retained for future restoration. */
async function createSessionToken(
  secret: string,
  location: LocationData
): Promise<{ token: string; expiresAt: number }> {
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + SESSION_DURATION;

  const {
    latitude,
    longitude,
    ...safeLocation
  } = location;

  const payload: SessionPayload = {
    aud: SESSION_AUDIENCE,
    iat: now,
    exp: expiresAt,
    location: safeLocation
  };

  const payloadPart = base64UrlEncode(
    encoder.encode(JSON.stringify(payload))
  );

  const key = await getSigningKey(secret);

  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(payloadPart)
  );

  const signaturePart = base64UrlEncode(
    new Uint8Array(signature)
  );

  return {
    token: `${payloadPart}.${signaturePart}`,
    expiresAt
  };
}

/* Original GPS session validator retained for future restoration. */
async function validateSessionToken(
  token: string,
  secret: string
): Promise<SafeLocationData | null> {
  if (
    !token ||
    token.length > MAX_TOKEN_LENGTH ||
    !secret ||
    secret.length < 32
  ) {
    return null;
  }

  try {
    const parts = token.split(".");

    if (parts.length !== 2) return null;

    const [payloadPart, signaturePart] = parts;

    if (!payloadPart || !signaturePart) return null;

    const key = await getSigningKey(secret);

    const validSignature = await crypto.subtle.verify(
      "HMAC",
      key,
      base64UrlDecode(signaturePart),
      encoder.encode(payloadPart)
    );

    if (!validSignature) return null;

    const payload = JSON.parse(
      new TextDecoder().decode(base64UrlDecode(payloadPart))
    ) as SessionPayload;

    const now = Math.floor(Date.now() / 1000);

    if (
      payload.aud !== SESSION_AUDIENCE ||
      typeof payload.iat !== "number" ||
      typeof payload.exp !== "number" ||
      payload.exp <= now ||
      payload.iat > now + 60 ||
      payload.exp - payload.iat !== SESSION_DURATION ||
      !payload.location
    ) {
      return null;
    }

    const location = payload.location as SafeLocationData;

    if ("latitude" in location || "longitude" in location) {
      return null;
    }

    if (
      typeof location.countryCode !== "string" ||
      !/^[A-Z]{2}$/.test(location.countryCode) ||
      typeof location.countryName !== "string" ||
      !location.countryName ||
      typeof location.state !== "string" ||
      !location.state ||
      typeof location.stateCode !== "string" ||
      typeof location.city !== "string" ||
      !location.city ||
      typeof location.town !== "string" ||
      location.source !== "device-gps"
    ) {
      return null;
    }

    return location;
  } catch {
    return null;
  }
}

/* Current Turnstile-only session creator. */
async function createHumanSessionToken(
  secret: string
): Promise<{ token: string; expiresAt: number }> {
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + SESSION_DURATION;

  const payload: HumanSessionPayload = {
    aud: SESSION_AUDIENCE,
    iat: now,
    exp: expiresAt,
    humanVerified: true,
    verification: "cloudflare-turnstile"
  };

  const payloadPart = base64UrlEncode(
    encoder.encode(JSON.stringify(payload))
  );

  const key = await getSigningKey(secret);

  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(payloadPart)
  );

  const signaturePart = base64UrlEncode(
    new Uint8Array(signature)
  );

  return {
    token: `${payloadPart}.${signaturePart}`,
    expiresAt
  };
}

/* Current Turnstile-only session validator. */
async function validateHumanSessionToken(
  token: string,
  secret: string
): Promise<boolean> {
  if (
    !token ||
    token.length > MAX_TOKEN_LENGTH ||
    !secret ||
    secret.length < 32
  ) {
    return false;
  }

  try {
    const parts = token.split(".");

    if (parts.length !== 2) return false;

    const [payloadPart, signaturePart] = parts;

    if (!payloadPart || !signaturePart) return false;

    const key = await getSigningKey(secret);

    const validSignature = await crypto.subtle.verify(
      "HMAC",
      key,
      base64UrlDecode(signaturePart),
      encoder.encode(payloadPart)
    );

    if (!validSignature) return false;

    const payload = JSON.parse(
      new TextDecoder().decode(base64UrlDecode(payloadPart))
    ) as HumanSessionPayload;

    const now = Math.floor(Date.now() / 1000);

    return (
      payload.aud === SESSION_AUDIENCE &&
      payload.humanVerified === true &&
      payload.verification === "cloudflare-turnstile" &&
      typeof payload.iat === "number" &&
      typeof payload.exp === "number" &&
      payload.exp > now &&
      payload.iat <= now + 60 &&
      payload.exp - payload.iat === SESSION_DURATION
    );
  } catch {
    return false;
  }
}

/* Original BigDataCloud GPS lookup retained, unused by launch routes. */
async function verifyDeviceLocation(
  latitude: number,
  longitude: number,
  env: Env
): Promise<LocationData | null> {
  if (!env.BIGDATACLOUD_API_KEY) {
    throw new Error("BigDataCloud location service is not configured.");
  }

  const url = new URL(BIGDATACLOUD_URL);

  url.searchParams.set("latitude", String(latitude));
  url.searchParams.set("longitude", String(longitude));
  url.searchParams.set("localityLanguage", "en");

  const response = await fetch(url.toString(), {
    method: "GET",
    headers: {
      "x-bdc-key": env.BIGDATACLOUD_API_KEY,
      "Accept": "application/json"
    },
    signal: AbortSignal.timeout(15000)
  });

  if (!response.ok) {
    throw new Error("Location lookup service is unavailable.");
  }

  const result = await response.json() as BdcResponse;

  const countryCode = getText(result.countryCode).toUpperCase();
  const countryName = getText(result.countryName);
  const state = getText(result.principalSubdivision);
  const stateCode = getText(result.principalSubdivisionCode);
  const city = getText(result.city);
  const town = getText(result.locality);

  if (
    !/^[A-Z]{2}$/.test(countryCode) ||
    !countryName ||
    !state ||
    (!city && !town)
  ) {
    return null;
  }

  return {
    countryCode,
    countryName,
    state,
    stateCode,
    city: city || town,
    town,
    latitude,
    longitude,
    source: "device-gps"
  };
}

/* -------------------------------------------------------
   CLOUDFLARE TURNSTILE
------------------------------------------------------- */

async function verifyTurnstile(
  token: string,
  secret: string,
  remoteIp: string
): Promise<TurnstileCheck> {
  if (!token || token.length > MAX_TOKEN_LENGTH) {
    return { ok: false, reason: "invalid-token" };
  }

  if (!secret) {
    return { ok: false, reason: "missing-secret" };
  }

  try {
    const formData = new FormData();

    formData.append("secret", secret);
    formData.append("response", token);

    if (remoteIp) {
      formData.append("remoteip", remoteIp);
    }

    const response = await fetch(TURNSTILE_URL, {
      method: "POST",
      body: formData,
      signal: AbortSignal.timeout(10000)
    });

    if (!response.ok) {
      return {
        ok: false,
        reason: "verification-service-error"
      };
    }

    const result = await response.json() as {
      success?: boolean;
      hostname?: string;
    };

    if (
      result.success !== true ||
      result.hostname !== ALLOWED_HOSTNAME
    ) {
      return {
        ok: false,
        reason: "turnstile-rejected"
      };
    }

    return { ok: true };
  } catch {
    return {
      ok: false,
      reason: "verification-network-error"
    };
  }
}

/* -------------------------------------------------------
   SUPABASE AUTHENTICATION
------------------------------------------------------- */

function getSupabaseBaseUrl(env: Env): string {
  return (env.SUPABASE_URL || "").replace(/\/+$/, "");
}

async function verifySupabaseUser(
  request: Request,
  env: Env
): Promise<{
  ok: boolean;
  user?: SupabaseUser;
  reason?: string;
}> {
  const authorization =
    request.headers.get("Authorization") || "";

  if (!authorization.startsWith("Bearer ")) {
    return { ok: false, reason: "missing-login" };
  }

  const accessToken = authorization.slice(7).trim();

  if (!accessToken || accessToken.length > 8192) {
    return { ok: false, reason: "invalid-login" };
  }

  if (
    !env.SUPABASE_URL ||
    !env.SUPABASE_PUBLISHABLE_KEY
  ) {
    return {
      ok: false,
      reason: "authentication-not-configured"
    };
  }

  try {
    const response = await fetch(
      `${getSupabaseBaseUrl(env)}/auth/v1/user`,
      {
        method: "GET",
        headers: {
          "apikey": env.SUPABASE_PUBLISHABLE_KEY,
          "Authorization": `Bearer ${accessToken}`,
          "Accept": "application/json"
        },
        signal: AbortSignal.timeout(10000)
      }
    );

    if (!response.ok) {
      return { ok: false, reason: "invalid-login" };
    }

    const user = await response.json() as SupabaseUser;

    if (!user || typeof user.id !== "string" || !user.id) {
      return { ok: false, reason: "invalid-login" };
    }

    if (!user.email_confirmed_at && !user.confirmed_at) {
      return { ok: false, reason: "email-not-verified" };
    }

    return { ok: true, user };
  } catch {
    return {
      ok: false,
      reason: "authentication-service-error"
    };
  }
}

async function registerSupabaseUser(
  email: string,
  password: string,
  displayName: string,
  env: Env
): Promise<{
  ok: boolean;
  status: number;
  user?: { id: string; email?: string };
}> {
  if (
    !env.SUPABASE_URL ||
    !env.SUPABASE_PUBLISHABLE_KEY
  ) {
    return { ok: false, status: 500 };
  }

  try {
    const response = await fetch(
      `${getSupabaseBaseUrl(env)}/auth/v1/signup`,
      {
        method: "POST",
        headers: {
          "apikey": env.SUPABASE_PUBLISHABLE_KEY,
          "Content-Type": "application/json",
          "Accept": "application/json"
        },
        body: JSON.stringify({
          email,
          password,
          data: {
            display_name: displayName
          }
        }),
        signal: AbortSignal.timeout(15000)
      }
    );

    const result = await response.json() as {
      user?: { id?: string; email?: string };
      id?: string;
    };

    if (!response.ok) {
      return {
        ok: false,
        status: response.status
      };
    }

    const userId = result.user?.id || result.id;

    if (!userId) {
      return { ok: false, status: 502 };
    }

    return {
      ok: true,
      status: 200,
      user: {
        id: userId,
        email: result.user?.email || email
      }
    };
  } catch {
    return { ok: false, status: 503 };
  }
}

/* -------------------------------------------------------
   RATE LIMITING
------------------------------------------------------- */

async function checkRateLimit(
  env: Env,
  key: string
): Promise<boolean> {
  try {
    if (!env.API_RATE_LIMITER) {
      return false;
    }

    const result = await env.API_RATE_LIMITER.limit({
      key,
      delta: 1
    });

    return result.success === true;
  } catch {
    /* Fail closed if the rate limiter cannot be checked. */
    return false;
  }
}

function getClientIp(request: Request): string {
  return request.headers.get("CF-Connecting-IP") || "unknown";
}

/* -------------------------------------------------------
   OPENAI FUNCTION
   CANNOT BE REACHED WHILE THE HARD LOCK IS FALSE
------------------------------------------------------- */

async function callAI(
  env: Env,
  prompt: string
): Promise<string> {
  if (!env.OPENAI_API_KEY) {
    throw new Error("AI service is not configured.");
  }

  const response = await fetch(OPENAI_URL, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${env.OPENAI_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: env.OPENAI_MODEL || DEFAULT_MODEL,
      messages: [
        {
          role: "user",
          content: prompt
        }
      ],
      max_tokens: MAX_OUTPUT_TOKENS,
      temperature: 0.8
    }),
    signal: AbortSignal.timeout(120000)
  });

  const result = await response.json() as {
    choices?: Array<{
      message?: {
        content?: string | null;
      };
    }>;
    error?: {
      message?: string;
    };
  };

  if (!response.ok) {
    throw new Error("AI request failed.");
  }

  const content =
    result.choices?.[0]?.message?.content || "";

  if (!content.trim()) {
    throw new Error("The AI returned an empty response.");
  }

  return content.trim();
}

/* -------------------------------------------------------
   CREATIVE INPUT VALIDATION
------------------------------------------------------- */

function validateCreativeInput(
  message: string,
  history: string
): string | null {
  if (!message) {
    return "Enter your creative request.";
  }

  if (message.length > MAX_MESSAGE_LENGTH) {
    return "Your request must not exceed 1000 characters.";
  }

  if (history.length > MAX_HISTORY_LENGTH) {
    return "Conversation history is too long.";
  }

  return null;
}

/* -------------------------------------------------------
   ACTUAL REQUEST-BODY SIZE ENFORCEMENT

   Does not trust Content-Length alone.
   Reads no more than MAX_REQUEST_LENGTH bytes.
------------------------------------------------------- */

async function readRequestBody(
  request: Request
): Promise<RequestBody | null> {
  const contentLengthHeader =
    request.headers.get("Content-Length");

  if (contentLengthHeader !== null) {
    if (!/^\d+$/.test(contentLengthHeader.trim())) {
      return null;
    }

    const declaredLength = Number(contentLengthHeader);

    if (
      !Number.isSafeInteger(declaredLength) ||
      declaredLength > MAX_REQUEST_LENGTH
    ) {
      return null;
    }
  }

  if (!request.body) {
    return null;
  }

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

    if (totalLength === 0) {
      return null;
    }

    const completeBody = new Uint8Array(totalLength);
    let offset = 0;

    for (const chunk of chunks) {
      completeBody.set(chunk, offset);
      offset += chunk.byteLength;
    }

    const bodyText = new TextDecoder(
      "utf-8",
      { fatal: true }
    ).decode(completeBody);

    const parsed: unknown = JSON.parse(bodyText);

    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed)
    ) {
      return null;
    }

    return parsed as RequestBody;
  } catch {
    try {
      await reader.cancel();
    } catch {
      /* Ignore cancellation errors. */
    }

    return null;
  } finally {
    reader.releaseLock();
  }
}

/* -------------------------------------------------------
   MAIN CLOUDFLARE WORKER
------------------------------------------------------- */

export default {
  async fetch(
    request: Request,
    env: Env
  ): Promise<Response> {
    const origin = request.headers.get("Origin") || "";

    const allowedOrigins = (env.ALLOWED_ORIGINS || "")
      .split(",")
      .map(item => item.trim())
      .filter(Boolean);

    /* CORS origin allow-list. */
    if (
      origin &&
      !allowedOrigins.includes(origin)
    ) {
      return json(
        {
          success: false,
          error: "Origin not allowed."
        },
        403
      );
    }

    /* CORS preflight. */
    if (request.method === "OPTIONS") {
      if (
        !origin ||
        !allowedOrigins.includes(origin)
      ) {
        return new Response(null, {
          status: 403
        });
      }

      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": origin,
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization",
          "Access-Control-Max-Age": "86400",
          "Vary": "Origin"
        }
      });
    }

    const url = new URL(request.url);
    const pathname = url.pathname;

    /* Health check. */
    if (
      pathname === "/health" &&
      request.method === "GET"
    ) {
      return json(
        {
          success: true,
          status: "ok",
          service: "MEGA CREATOR AI",
          message: "Worker is running."
        },
        200,
        origin
      );
    }

    /* Available creative types and studios. */
    if (
      pathname === "/api/types" &&
      request.method === "GET"
    ) {
      return json(
        {
          success: true,
          types: Object.keys(CONTENT_PROMPTS),
          studios: [
            "All-in-One",
            "Movies & Films",
            "Stories",
            "Drama",
            "Children",
            "Nursery Rhymes",
            "Social Media",
            "Image Prompts",
            "Video Prompts",
            "Voice Studio"
          ]
        },
        200,
        origin
      );
    }

    if (request.method !== "POST") {
      return json(
        {
          success: false,
          error: "Route not found."
        },
        404,
        origin
      );
    }

    const validRoutes = [
      "/api/verify",
      "/api/register",
      "/api/conversation",
      "/api/create",
      "/api/generate"
    ];

    if (!validRoutes.includes(pathname)) {
      return json(
        {
          success: false,
          error: "Route not found."
        },
        404,
        origin
      );
    }

    try {
      /*
       * Unauthenticated endpoints:
       * rate-limit by client IP before reading the body.
       */
      if (
        pathname === "/api/verify" ||
        pathname === "/api/register"
      ) {
        const ip = getClientIp(request);

        const allowed = await checkRateLimit(
          env,
          `public:${pathname}:${ip}`
        );

        if (!allowed) {
          return json(
            {
              success: false,
              error: "Too many requests. Please wait and try again."
            },
            429,
            origin
          );
        }
      }

      /* Read and enforce the actual request-body limit. */
      const body = await readRequestBody(request);

      if (!body) {
        return json(
          {
            success: false,
            error: "Invalid or oversized request body."
          },
          400,
          origin
        );
      }

      /* -------------------------------------------------
         TURNSTILE HUMAN VERIFICATION
         GPS IS NOT REQUIRED FOR CURRENT LAUNCH.
      ------------------------------------------------- */

      if (pathname === "/api/verify") {
        if (
          !env.TURNSTILE_SECRET_KEY ||
          !env.SESSION_SIGNING_SECRET ||
          env.SESSION_SIGNING_SECRET.length < 32
        ) {
          return json(
            {
              success: false,
              error: "Security verification is not configured."
            },
            500,
            origin
          );
        }

        const turnstile = await verifyTurnstile(
          getText(body.turnstileToken),
          env.TURNSTILE_SECRET_KEY,
          getClientIp(request)
        );

        if (!turnstile.ok) {
          return json(
            {
              success: false,
              error: "Security verification failed. Please try again."
            },
            403,
            origin
          );
        }

        const session = await createHumanSessionToken(
          env.SESSION_SIGNING_SECRET
        );

        return json(
          {
            success: true,
            message: "Cloudflare human verification successful.",
            humanVerified: true,
            sessionToken: session.token,
            expiresAt: session.expiresAt
          },
          200,
          origin
        );
      }

      /* -------------------------------------------------
         SUPABASE REGISTRATION
      ------------------------------------------------- */

      if (pathname === "/api/register") {
        if (
          !env.SESSION_SIGNING_SECRET ||
          env.SESSION_SIGNING_SECRET.length < 32
        ) {
          return json(
            {
              success: false,
              error: "Security session is not configured."
            },
            500,
            origin
          );
        }

        const email = getText(body.email).toLowerCase();

        const password =
          typeof body.password === "string"
            ? body.password
            : "";

        const displayName = getText(body.displayName);

        if (
          !email ||
          email.length > 254 ||
          !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
        ) {
          return json(
            {
              success: false,
              error: "Enter a valid email address."
            },
            400,
            origin
          );
        }

        if (
          password.length < 8 ||
          password.length > 128
        ) {
          return json(
            {
              success: false,
              error: "Your password must contain between 8 and 128 characters."
            },
            400,
            origin
          );
        }

        if (
          !displayName ||
          displayName.length > 80
        ) {
          return json(
            {
              success: false,
              error: "Enter a display name of up to 80 characters."
            },
            400,
            origin
          );
        }

        const verifiedSecuritySession =
          await validateHumanSessionToken(
            getText(body.sessionToken),
            env.SESSION_SIGNING_SECRET
          );

        if (!verifiedSecuritySession) {
          return json(
            {
              success: false,
              error: "Please complete Cloudflare human verification before creating an account."
            },
            403,
            origin
          );
        }

        const registration = await registerSupabaseUser(
          email,
          password,
          displayName,
          env
        );

        if (!registration.ok) {
          if (registration.status === 429) {
            return json(
              {
                success: false,
                error: "Too many registration attempts. Please wait and try again."
              },
              429,
              origin
            );
          }

          if (registration.status >= 500) {
            return json(
              {
                success: false,
                error: "Account registration is temporarily unavailable. Please try again."
              },
              503,
              origin
            );
          }

          return json(
            {
              success: false,
              error: "We could not create this account. Check your details or try another email address."
            },
            400,
            origin
          );
        }

        return json(
          {
            success: true,
            message: "Your account has been created. Check your email for the verification code.",
            emailConfirmationRequired: true,
            user: {
              id: registration.user?.id,
              email: registration.user?.email
            }
          },
          200,
          origin
        );
      }

      /* -------------------------------------------------
         CONFIRMED SUPABASE ACCOUNT REQUIRED
         FOR ALL CREATIVE ENDPOINTS
      ------------------------------------------------- */

      const account = await verifySupabaseUser(
        request,
        env
      );

      if (!account.ok) {
        if (account.reason === "email-not-verified") {
          return json(
            {
              success: false,
              emailVerificationRequired: true,
              error: "Please verify your email address before using the creative studios."
            },
            403,
            origin
          );
        }

        if (
          account.reason === "authentication-service-error"
        ) {
          return json(
            {
              success: false,
              error: "We could not verify your account. Please try again."
            },
            503,
            origin
          );
        }

        if (
          account.reason === "authentication-not-configured"
        ) {
          return json(
            {
              success: false,
              error: "Account authentication is not configured."
            },
            500,
            origin
          );
        }

        return json(
          {
            success: false,
            loginRequired: true,
            error: "Please sign in with your verified account."
          },
          401,
          origin
        );
      }

      /*
       * Authenticated creative requests are rate-limited
       * by the verified Supabase user ID.
       */
      const creativeRateAllowed = await checkRateLimit(
        env,
        `user:${account.user!.id}`
      );

      if (!creativeRateAllowed) {
        return json(
          {
            success: false,
            error: "You are making requests too quickly. Please wait and try again."
          },
          429,
          origin
        );
      }

      if (
        !env.SESSION_SIGNING_SECRET ||
        env.SESSION_SIGNING_SECRET.length < 32
      ) {
        return json(
          {
            success: false,
            error: "Security session is not configured."
          },
          500,
          origin
        );
      }

      /* Human verification required; GPS is not required. */
      const verifiedSecuritySession =
        await validateHumanSessionToken(
          getText(body.sessionToken),
          env.SESSION_SIGNING_SECRET
        );

      if (!verifiedSecuritySession) {
        return json(
          {
            success: false,
            error: "Your human verification session is invalid or expired. Please complete Cloudflare verification again."
          },
          403,
          origin
        );
      }

      /*
       * HARD SAFETY LOCK.
       * This must remain before every possible OpenAI call.
       */
      if (!AI_GENERATION_ALLOWED) {
        return json(
          {
            success: false,
            disabled: true,
            message: "AI generation is currently switched off."
          },
          503,
          origin
        );
      }

      /* Environment-variable safety lock. */
      if (env.AI_GENERATION_ENABLED !== "true") {
        return json(
          {
            success: false,
            disabled: true,
            message: "AI generation is currently switched off."
          },
          503,
          origin
        );
      }

      if (!env.OPENAI_API_KEY) {
        return json(
          {
            success: false,
            error: "AI service is not configured."
          },
          500,
          origin
        );
      }

      /* -------------------------------------------------
         CONVERSATION STUDIO
      ------------------------------------------------- */

      if (pathname === "/api/conversation") {
        const message = getText(body.message);
        const studio =
          getText(body.studio) || "All-in-One";
        const history = getText(body.history);

        const validationError = validateCreativeInput(
          message,
          history
        );

        if (validationError) {
          return json(
            {
              success: false,
              error: validationError
            },
            400,
            origin
          );
        }

        const prompt = buildConversationPrompt(
          message,
          studio,
          history
        );

        const content = await callAI(env, prompt);

        return json(
          {
            success: true,
            mode: "conversation",
            content
          },
          200,
          origin
        );
      }

      /* -------------------------------------------------
         CREATION STUDIO
      ------------------------------------------------- */

      if (pathname === "/api/create") {
        const message = getText(body.message);
        const studio =
          getText(body.studio) || "All-in-One";
        const history = getText(body.history);

        const validationError = validateCreativeInput(
          message,
          history
        );

        if (validationError) {
          return json(
            {
              success: false,
              error: validationError
            },
            400,
            origin
          );
        }

        const prompt = buildCreationPrompt(
          message,
          studio,
          history
        );

        const content = await callAI(env, prompt);

        return json(
          {
            success: true,
            mode: "creation",
            content
          },
          200,
          origin
        );
      }

      /* -------------------------------------------------
         GENERATION STUDIO
      ------------------------------------------------- */

      if (pathname === "/api/generate") {
        const type = getText(body.type);
        const topic = getText(body.topic);

        if (
          !type ||
          !CONTENT_PROMPTS[type]
        ) {
          return json(
            {
              success: false,
              error: "Unsupported content type."
            },
            400,
            origin
          );
        }

        if (
          !topic ||
          topic.length > MAX_MESSAGE_LENGTH
        ) {
          return json(
            {
              success: false,
              error: "Enter a topic of up to 1000 characters."
            },
            400,
            origin
          );
        }

        const prompt = buildPrompt(type, topic);
        const content = await callAI(env, prompt);

        return json(
          {
            success: true,
            mode: "generation",
            content
          },
          200,
          origin
        );
      }

      return json(
        {
          success: false,
          error: "Route not found."
        },
        404,
        origin
      );
    } catch {
      /*
       * Do not log request bodies, credentials, tokens,
       * GPS coordinates, or upstream error objects.
       */
      return json(
        {
          success: false,
          error: "Something went wrong. Please try again."
        },
        500,
        origin
      );
    }
  }
};
