import { buildPrompt, CONTENT_PROMPTS } from "./prompts";

interface Env {
  OPENAI_API_KEY: string;
  OPENAI_MODEL: string;
  ALLOWED_ORIGINS: string;
  TURNSTILE_SECRET_KEY: string;
  AI_GENERATION_ENABLED: string;
}

const corsHeaders = {
  "Content-Type": "application/json",
};

function json(data: unknown, status = 200, origin = "") {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Vary": "Origin",
    },
  });
}

async function verifyTurnstile(
  token: string,
  secret: string,
  remoteIp: string
): Promise<boolean> {
  if (!token || !secret) return false;

  const formData = new FormData();
  formData.append("secret", secret);
  formData.append("response", token);

  if (remoteIp) {
    formData.append("remoteip", remoteIp);
  }

  const response = await fetch(
    "https://challenges.cloudflare.com/turnstile/v0/siteverify",
    {
      method: "POST",
      body: formData,
    }
  );

  if (!response.ok) return false;

  const result = await response.json() as {
    success?: boolean;
    hostname?: string;
  };

  return (
    result.success === true &&
    result.hostname === "michaellife456-maker.github.io"
  );
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = request.headers.get("Origin") || "";

    const allowedOrigins = (env.ALLOWED_ORIGINS || "")
      .split(",")
      .map((item) => item.trim());

    if (request.method === "OPTIONS") {
      if (!allowedOrigins.includes(origin)) {
        return new Response(null, { status: 403 });
      }

      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": origin,
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
          "Access-Control-Max-Age": "86400",
        },
      });
    }

    if (!allowedOrigins.includes(origin)) {
      return json({ error: "Origin not allowed" }, 403, origin);
    }

    const url = new URL(request.url);

    if (url.pathname === "/health" && request.method === "GET") {
      return json({ status: "ok" }, 200, origin);
    }

    if (url.pathname === "/api/types" && request.method === "GET") {
      return json({
        types: Object.keys(CONTENT_PROMPTS),
      }, 200, origin);
    }

    if (url.pathname !== "/api/generate" || request.method !== "POST") {
      return json({ error: "Route not found" }, 404, origin);
    }

    if (!env.TURNSTILE_SECRET_KEY) {
      return json({
        error: "Security verification is not configured",
      }, 500, origin);
    }

    try {
      const body = await request.json() as {
        type?: string;
        topic?: string;
        turnstileToken?: string;
      };

      const verified = await verifyTurnstile(
        body.turnstileToken || "",
        env.TURNSTILE_SECRET_KEY,
        request.headers.get("CF-Connecting-IP") || ""
      );

      if (!verified) {
        return json({
          error: "Security verification failed. Please try again.",
        }, 403, origin);
      }

      // AI generation is deliberately disabled.
      // No OpenAI request is made while this switch is false.
      if (env.AI_GENERATION_ENABLED !== "true") {
        return json({
          success: false,
          disabled: true,
          message: "AI generation is currently switched off.",
        }, 503, origin);
      }

      if (!env.OPENAI_API_KEY) {
        return json({
          error: "AI service is not configured",
        }, 500, origin);
      }

      const type = body.type || "";
      const topic = body.topic?.trim() || "";

      if (!CONTENT_PROMPTS[type]) {
        return json({
          error: "Unsupported content type",
        }, 400, origin);
      }

      if (!topic || topic.length > 1000) {
        return json({
          error: "Enter a topic of up to 1000 characters",
        }, 400, origin);
      }

      const prompt = buildPrompt(type, topic);

      const response = await fetch(
        "https://api.openai.com/v1/chat/completions",
        {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${env.OPENAI_API_KEY}`,
type TurnstileCheck = {
  ok: boolean;
  reason?: string;
  errorCodes?: string[];
  hostname?: string;
};

async function verifyTurnstile(
  token: string,
  secret: string,
  remoteIp: string
): Promise<TurnstileCheck> {
  if (!token) {
    return { ok: false, reason: "missing-token" };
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

    const response = await fetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      {
        method: "POST",
        body: formData
      }
    );

    const result = await response.json() as {
      success?: boolean;
      hostname?: string;
      "error-codes"?: string[];
    };

    if (!response.ok) {
      return { ok: false, reason: "siteverify-http-error" };
    }

    if (result.success !== true) {
      return {
        ok: false,
        reason: "turnstile-rejected",
        errorCodes: result["error-codes"] || []
      };
    }

    if (result.hostname !== "michaellife456-maker.github.io") {
      return {
        ok: false,
        reason: "hostname-mismatch",
        hostname: result.hostname
      };
    }

    return { ok: true, hostname: result.hostname };

  } catch {
    return { ok: false, reason: "siteverify-network-error" };
  }
}
