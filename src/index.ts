import {
  buildPrompt,
  buildConversationPrompt,
  buildCreationPrompt,
  CONTENT_PROMPTS
} from "./prompts";

interface Env {
  OPENAI_API_KEY: string;
  OPENAI_MODEL: string;
  ALLOWED_ORIGINS: string;
  TURNSTILE_SECRET_KEY: string;
  SESSION_SIGNING_SECRET: string;
  AI_GENERATION_ENABLED: string;

  SUPABASE_URL: string;
  SUPABASE_PUBLISHABLE_KEY: string;
}

type CloudflareRequest = Request & {
  cf?: {
    country?: string;
    region?: string;
    city?: string;
    colo?: string;
  };
};

type LocationCheck = {
  ok: boolean;
  countryCode?: string;
  countryName?: string;
  reason?: string;
};

type TurnstileCheck = {
  ok: boolean;
  reason?: string;
  errorCodes?: string[];
};

type RequestBody = {
  type?: unknown;
  topic?: unknown;
  message?: unknown;
  studio?: unknown;
  history?: unknown;
  turnstileToken?: unknown;
  sessionToken?: unknown;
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
const MAX_OUTPUT_TOKENS = 4000;

const SESSION_DURATION = 24 * 60 * 60;
const SESSION_AUDIENCE = "mega-creator-ai";

const ALLOWED_HOSTNAME =
  "michaellife456-maker.github.io";

const TURNSTILE_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";

const OPENAI_URL =
  "https://api.openai.com/v1/chat/completions";

const encoder = new TextEncoder();

/*
==================================================
AUTOMATIC COUNTRY DETECTION
==================================================

Country is detected using Cloudflare's server-side
request information.

The country is not supplied by the visitor.

This checks network country, not exact GPS location.
*/

function detectCountry(
  request: Request
): LocationCheck {

  const cfRequest = request as CloudflareRequest;

  const countryCode = (
    cfRequest.cf?.country || ""
  ).toUpperCase();

  if (
    !/^[A-Z]{2}$/.test(countryCode) ||
    countryCode === "XX"
  ) {

    return {
      ok: false,
      reason: "country-unavailable"
    };
  }

  try {

    const countryName =
      new Intl.DisplayNames(
        ["en"],
        {
          type: "region"
        }
      ).of(countryCode);

    return {
      ok: true,
      countryCode,
      countryName: countryName || countryCode
    };

  } catch {

    return {
      ok: true,
      countryCode,
      countryName: countryCode
    };
  }
}

/*
==================================================
JSON RESPONSE
==================================================
*/

function json(
  data: unknown,
  status = 200,
  origin = ""
): Response {

  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Vary": "Origin"
  };

  if (origin) {
    headers["Access-Control-Allow-Origin"] = origin;
  }

  headers["Access-Control-Allow-Methods"] =
    "GET, POST, OPTIONS";

  headers["Access-Control-Allow-Headers"] =
    "Content-Type, Authorization";

  return new Response(
    JSON.stringify(data),
    {
      status,
      headers
    }
  );
}

/*
==================================================
TEXT VALIDATION
==================================================
*/

function getText(value: unknown): string {

  if (typeof value !== "string") {
    return "";
  }

  return value.trim();
}

/*
==================================================
BASE64 URL ENCODING
==================================================
*/

function base64UrlEncode(
  bytes: Uint8Array
): string {

  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function base64UrlDecode(
  value: string
): Uint8Array {

  const base64 = value
    .replace(/-/g, "+")
    .replace(/_/g, "/");

  const padded =
    base64 +
    "=".repeat(
      (4 - base64.length % 4) % 4
    );

  const binary = atob(padded);

  const bytes = new Uint8Array(
    binary.length
  );

  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }

  return bytes;
}

/*
==================================================
SESSION SIGNING KEY
==================================================
*/

async function getSigningKey(
  secret: string
): Promise<CryptoKey> {

  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    {
      name: "HMAC",
      hash: "SHA-256"
    },
    false,
    ["sign", "verify"]
  );
}

/*
==================================================
CREATE COUNTRY-BOUND SECURITY SESSION
==================================================
*/

async function createSessionToken(
  secret: string,
  countryCode: string
): Promise<{
  token: string;
  expiresAt: number;
}> {

  const now = Math.floor(
    Date.now() / 1000
  );

  const expiresAt =
    now + SESSION_DURATION;

  const payload = {
    aud: SESSION_AUDIENCE,
    iat: now,
    exp: expiresAt,
    country: countryCode
  };

  const payloadPart =
    base64UrlEncode(
      encoder.encode(
        JSON.stringify(payload)
      )
    );

  const key =
    await getSigningKey(secret);

  const signature =
    await crypto.subtle.sign(
      "HMAC",
      key,
      encoder.encode(payloadPart)
    );

  const signaturePart =
    base64UrlEncode(
      new Uint8Array(signature)
    );

  return {
    token:
      `${payloadPart}.${signaturePart}`,
    expiresAt
  };
}

/*
==================================================
VALIDATE COUNTRY-BOUND SECURITY SESSION
==================================================
*/

async function validateSessionToken(
  token: string,
  secret: string,
  currentCountryCode: string
): Promise<boolean> {

  if (
    !token ||
    token.length > MAX_TOKEN_LENGTH ||
    !secret ||
    secret.length < 32 ||
    !currentCountryCode
  ) {
    return false;
  }

  try {

    const parts = token.split(".");

    if (parts.length !== 2) {
      return false;
    }

    const [
      payloadPart,
      signaturePart
    ] = parts;

    if (
      !payloadPart ||
      !signaturePart
    ) {
      return false;
    }

    const key =
      await getSigningKey(secret);

    const validSignature =
      await crypto.subtle.verify(
        "HMAC",
        key,
        base64UrlDecode(signaturePart),
        encoder.encode(payloadPart)
      );

    if (!validSignature) {
      return false;
    }

    const payloadText =
      new TextDecoder().decode(
        base64UrlDecode(payloadPart)
      );

    const payload =
      JSON.parse(payloadText) as {
        aud?: string;
        iat?: number;
        exp?: number;
        country?: string;
      };

    const now =
      Math.floor(Date.now() / 1000);

    if (
      payload.aud !== SESSION_AUDIENCE ||
      typeof payload.iat !== "number" ||
      typeof payload.exp !== "number" ||
      typeof payload.country !== "string"
    ) {
      return false;
    }

    if (
      payload.country !== currentCountryCode ||
      payload.iat > now + 60 ||
      payload.exp <= now ||
      payload.exp - payload.iat !== SESSION_DURATION
    ) {
      return false;
    }

    return true;

  } catch {

    return false;
  }
}

/*
==================================================
CLOUDFLARE TURNSTILE VERIFICATION
==================================================
*/

async function verifyTurnstile(
  token: string,
  secret: string,
  remoteIp: string
): Promise<TurnstileCheck> {

  if (!token) {
    return {
      ok: false,
      reason: "missing-token"
    };
  }

  if (token.length > MAX_TOKEN_LENGTH) {
    return {
      ok: false,
      reason: "invalid-token"
    };
  }

  if (!secret) {
    return {
      ok: false,
      reason: "missing-secret"
    };
  }

  try {

    const formData = new FormData();

    formData.append("secret", secret);
    formData.append("response", token);

    if (remoteIp) {
      formData.append("remoteip", remoteIp);
    }

    const response = await fetch(
      TURNSTILE_URL,
      {
        method: "POST",
        body: formData,
        signal: AbortSignal.timeout(10000)
      }
    );

    if (!response.ok) {
      return {
        ok: false,
        reason: "verification-service-error"
      };
    }

    const result =
      await response.json() as {
        success?: boolean;
        hostname?: string;
        "error-codes"?: string[];
      };

    if (result.success !== true) {
      return {
        ok: false,
        reason: "turnstile-rejected",
        errorCodes:
          result["error-codes"] || []
      };
    }

    if (
      result.hostname !== ALLOWED_HOSTNAME
    ) {
      return {
        ok: false,
        reason: "hostname-mismatch"
      };
    }

    return {
      ok: true
    };

  } catch (error) {

    console.error(
      "Turnstile error:",
      error
    );

    return {
      ok: false,
      reason: "verification-network-error"
    };
  }
}

/*
==================================================
SUPABASE ACCOUNT AUTHENTICATION
==================================================

The access token is checked directly with Supabase.

The user's ID is obtained from Supabase,
never from a user-supplied request field.
*/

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

  if (
    !authorization.startsWith("Bearer ")
  ) {

    return {
      ok: false,
      reason: "missing-login"
    };
  }

  const accessToken =
    authorization.slice(7).trim();

  if (
    !accessToken ||
    accessToken.length > 8192
  ) {

    return {
      ok: false,
      reason: "invalid-login"
    };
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

    const baseUrl =
      env.SUPABASE_URL.replace(/\/+$/, "");

    const response = await fetch(
      `${baseUrl}/auth/v1/user`,
      {
        method: "GET",

        headers: {
          "apikey":
            env.SUPABASE_PUBLISHABLE_KEY,

          "Authorization":
            `Bearer ${accessToken}`,

          "Accept": "application/json"
        },

        signal: AbortSignal.timeout(10000)
      }
    );

    if (!response.ok) {
      return {
        ok: false,
        reason: "invalid-login"
      };
    }

    const user =
      await response.json() as SupabaseUser;

    if (
      !user ||
      typeof user.id !== "string" ||
      !user.id
    ) {

      return {
        ok: false,
        reason: "invalid-login"
      };
    }

    if (
      !user.email_confirmed_at &&
      !user.confirmed_at
    ) {

      return {
        ok: false,
        reason: "email-not-verified"
      };
    }

    return {
      ok: true,
      user
    };

  } catch (error) {

    console.error(
      "Supabase authentication error:",
      error
    );

    return {
      ok: false,
      reason: "authentication-service-error"
    };
  }
}

/*
==================================================
OPENAI REQUEST
==================================================
*/

async function callAI(
  env: Env,
  prompt: string
): Promise<string> {

  if (!env.OPENAI_API_KEY) {
    throw new Error(
      "AI service is not configured."
    );
  }

  const response = await fetch(
    OPENAI_URL,
    {
      method: "POST",

      headers: {
        "Authorization":
          `Bearer ${env.OPENAI_API_KEY}`,

        "Content-Type":
          "application/json"
      },

      body: JSON.stringify({
        model:
          env.OPENAI_MODEL || DEFAULT_MODEL,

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
    }
  );

  const result =
    await response.json() as {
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

    console.error(
      "OpenAI API error:",
      result.error?.message ||
      response.status
    );

    throw new Error(
      "AI request failed."
    );
  }

  const content =
    result.choices?.[0]?.message?.content || "";

  if (
    typeof content !== "string" ||
    !content.trim()
  ) {

    throw new Error(
      "The AI returned an empty response."
    );
  }

  return content.trim();
}

/*
==================================================
CREATIVE INPUT VALIDATION
==================================================
*/

function validateCreativeInput(
  message: string,
  history: string
): string | null {

  if (!message) {
    return "Enter your creative request.";
  }

  if (
    message.length > MAX_MESSAGE_LENGTH
  ) {

    return "Your request must not exceed 1000 characters.";
  }

  if (
    history.length > MAX_HISTORY_LENGTH
  ) {

    return "Conversation history is too long.";
  }

  return null;
}

/*
==================================================
MAIN CLOUDFLARE WORKER
==================================================
*/

export default {

  async fetch(
    request: Request,
    env: Env
  ): Promise<Response> {

    const origin =
      request.headers.get("Origin") || "";

    const allowedOrigins =
      (env.ALLOWED_ORIGINS || "")
        .split(",")
        .map(item => item.trim())
        .filter(Boolean);

    /*
    CORS SECURITY
    */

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

    /*
    PREFLIGHT REQUEST
    */

    if (request.method === "OPTIONS") {

      if (!origin) {
        return new Response(null, {
          status: 403
        });
      }

      return new Response(
        null,
        {
          status: 204,

          headers: {
            "Access-Control-Allow-Origin": origin,

            "Access-Control-Allow-Methods":
              "GET, POST, OPTIONS",

            "Access-Control-Allow-Headers":
              "Content-Type, Authorization",

            "Access-Control-Max-Age": "86400",

            "Vary": "Origin"
          }
        }
      );
    }

    const url = new URL(request.url);
    const pathname = url.pathname;

    /*
    HEALTH CHECK
    */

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

    /*
    AVAILABLE CONTENT TYPES
    */

    if (
      pathname === "/api/types" &&
      request.method === "GET"
    ) {

      return json(
        {
          success: true,

          types:
            Object.keys(CONTENT_PROMPTS),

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

    /*
    POST REQUEST REQUIREMENT
    */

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

    /*
    VALID ROUTES
    */

    const validRoutes = [
      "/api/verify",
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
      READ REQUEST BODY
      */

      let body: RequestBody;

      try {

        const parsed = await request.json();

        if (
          !parsed ||
          typeof parsed !== "object" ||
          Array.isArray(parsed)
        ) {

          return json(
            {
              success: false,
              error: "Invalid request body."
            },
            400,
            origin
          );
        }

        body = parsed as RequestBody;

      } catch {

        return json(
          {
            success: false,
            error: "Invalid JSON request."
          },
          400,
          origin
        );
      }

      /*
      FIRST-TIME HUMAN AND COUNTRY VERIFICATION
      */

      if (pathname === "/api/verify") {

        if (
          !env.TURNSTILE_SECRET_KEY ||
          !env.SESSION_SIGNING_SECRET ||
          env.SESSION_SIGNING_SECRET.length < 32
        ) {

          return json(
            {
              success: false,
              error:
                "Security verification is not configured."
            },
            500,
            origin
          );
        }

        /*
        VERIFY COUNTRY FIRST
        */

        const location =
          detectCountry(request);

        if (!location.ok) {

          return json(
            {
              success: false,

              locationVerificationRequired: true,

              error:
                "We could not detect your country. Please check your internet connection and try again."
            },
            403,
            origin
          );
        }

        /*
        VERIFY HUMAN
        */

        const verification =
          await verifyTurnstile(
            getText(body.turnstileToken),
            env.TURNSTILE_SECRET_KEY,
            request.headers.get(
              "CF-Connecting-IP"
            ) || ""
          );

        if (!verification.ok) {

          return json(
            {
              success: false,
              error:
                "Security verification failed. Please try again."
            },
            403,
            origin
          );
        }

        /*
        CREATE COUNTRY-BOUND SESSION
        */

        const session =
          await createSessionToken(
            env.SESSION_SIGNING_SECRET,
            location.countryCode!
          );

        return json(
          {
            success: true,

            message:
              "Human and country verification successful.",

            sessionToken:
              session.token,

            expiresAt:
              session.expiresAt,

            countryCode:
              location.countryCode,

            countryName:
              location.countryName,

            locationSource:
              "network"
          },
          200,
          origin
        );
      }

      /*
      REQUIRE A VERIFIED SUPABASE ACCOUNT

      Every creative route checks the real
      Supabase account before proceeding.
      */

      const account =
        await verifySupabaseUser(
          request,
          env
        );

      if (!account.ok) {

        if (
          account.reason === "email-not-verified"
        ) {

          return json(
            {
              success: false,

              emailVerificationRequired: true,

              error:
                "Please verify your email address before using the creative studios."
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

              error:
                "We could not verify your account. Please try again."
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

              error:
                "Account authentication is not configured."
            },
            500,
            origin
          );
        }

        return json(
          {
            success: false,

            loginRequired: true,

            error:
              "Please sign in with your verified account."
          },
          401,
          origin
        );
      }

      /*
      SECURITY SESSION CONFIGURATION
      */

      if (
        !env.SESSION_SIGNING_SECRET ||
        env.SESSION_SIGNING_SECRET.length < 32
      ) {

        return json(
          {
            success: false,

            error:
              "Security session is not configured."
          },
          500,
          origin
        );
      }

      /*
      VERIFY CURRENT COUNTRY
      */

      const currentLocation =
        detectCountry(request);

      if (!currentLocation.ok) {

        return json(
          {
            success: false,

            locationVerificationRequired: true,

            error:
              "Your country could not be verified. Please try again."
          },
          403,
          origin
        );
      }

      /*
      VALIDATE COUNTRY-BOUND SESSION
      */

      const sessionValid =
        await validateSessionToken(
          getText(body.sessionToken),
          env.SESSION_SIGNING_SECRET,
          currentLocation.countryCode!
        );

      if (!sessionValid) {

        return json(
          {
            success: false,

            sessionExpired: true,

            locationVerificationRequired: true,

            error:
              "Your security session is invalid, expired or associated with a different network country. Please verify again."
          },
          403,
          origin
        );
      }

      /*
      AI GENERATION CONTROL

      KEEP AI SWITCHED OFF UNTIL
      EXPLICITLY APPROVED.
      */

      if (
        env.AI_GENERATION_ENABLED !== "true"
      ) {

        return json(
          {
            success: false,

            disabled: true,

            message:
              "AI generation is currently switched off."
          },
          503,
          origin
        );
      }

      /*
      OPENAI CONFIGURATION
      */

      if (!env.OPENAI_API_KEY) {

        return json(
          {
            success: false,

            error:
              "AI service is not configured."
          },
          500,
          origin
        );
      }

      /*
      CENTRAL CONVERSATION INTELLIGENCE
      */

      if (
        pathname === "/api/conversation"
      ) {

        const message =
          getText(body.message);

        const studio =
          getText(body.studio) ||
          "All-in-One";

        const history =
          getText(body.history);

        const validationError =
          validateCreativeInput(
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

        const prompt =
          buildConversationPrompt(
            message,
            studio,
            history
          );

        const content =
          await callAI(
            env,
            prompt
          );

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

      /*
      CREATIVE PRODUCTION INTELLIGENCE
      */

      if (pathname === "/api/create") {

        const message =
          getText(body.message);

        const studio =
          getText(body.studio) ||
          "All-in-One";

        const history =
          getText(body.history);

        const validationError =
          validateCreativeInput(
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

        const prompt =
          buildCreationPrompt(
            message,
            studio,
            history
          );

        const content =
          await callAI(
            env,
            prompt
          );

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

      /*
      BACKWARD-COMPATIBLE GENERATION
      */

      if (pathname === "/api/generate") {

        const type =
          getText(body.type);

        const topic =
          getText(body.topic);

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

              error:
                "Enter a topic of up to 1000 characters."
            },
            400,
            origin
          );
        }

        const prompt =
          buildPrompt(
            type,
            topic
          );

        const content =
          await callAI(
            env,
            prompt
          );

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

    } catch (error) {

      console.error(
        "MEGA CREATOR AI Worker error:",
        error
      );

      return json(
        {
          success: false,

          error:
            "Something went wrong. Please try again."
        },
        500,
        origin
      );
    }
  }
};
