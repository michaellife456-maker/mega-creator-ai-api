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
  AI_GENERATION_ENABLED: string;
}

type TurnstileCheck = {
  ok: boolean;
  reason?: string;
  errorCodes?: string[];
};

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
        body: formData,
      }
    );

    const result = await response.json() as {
      success?: boolean;
      hostname?: string;
      "error-codes"?: string[];
    };

    if (!response.ok || result.success !== true) {
      return {
        ok: false,
        reason: "turnstile-rejected",
        errorCodes: result["error-codes"] || [],
      };
    }

    if (result.hostname !== "michaellife456-maker.github.io") {
      return {
        ok: false,
        reason: "hostname-mismatch",
      };
    }

    return { ok: true };

  } catch {
    return {
      ok: false,
      reason: "verification-network-error",
    };
  }
}

async function callAI(
  env: Env,
  prompt: string
): Promise<string> {

  const response = await fetch(
    "https://api.openai.com/v1/chat/completions",
    {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${env.OPENAI_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: env.OPENAI_MODEL || "gpt-4o-mini",
        messages: [
          {
            role: "user",
            content: prompt,
          },
        ],
      }),
    }
  );

  const result = await response.json() as {
    choices?: Array<{
      message?: {
        content?: string;
      };
    }>;
    error?: {
      message?: string;
    };
  };

  if (!response.ok) {
    throw new Error(
      result.error?.message || "AI request failed."
    );
  }

  const content =
    result.choices?.[0]?.message?.content || "";

  if (!content.trim()) {
    throw new Error("The AI returned an empty response.");
  }

  return content;
}

export default {
  async fetch(
    request: Request,
    env: Env
  ): Promise<Response> {

    const origin = request.headers.get("Origin") || "";

    const allowedOrigins = (env.ALLOWED_ORIGINS || "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);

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
          "Vary": "Origin",
        },
      });
    }

    if (!allowedOrigins.includes(origin)) {
      return json(
        { error: "Origin not allowed." },
        403,
        origin
      );
    }

    const url = new URL(request.url);

    if (
      url.pathname === "/health" &&
      request.method === "GET"
    ) {
      return json(
        { status: "ok" },
        200,
        origin
      );
    }

    if (
      url.pathname === "/api/types" &&
      request.method === "GET"
    ) {
      return json(
        {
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
        { error: "Route not found." },
        404,
        origin
      );
    }

    const validRoutes = [
      "/api/verify",
      "/api/conversation",
      "/api/create",
      "/api/generate"
    ];

    if (!validRoutes.includes(url.pathname)) {
      return json(
        { error: "Route not found." },
        404,
        origin
      );
    }

    try {

      const body = await request.json() as {
        type?: string;
        topic?: string;
        message?: string;
        studio?: string;
        history?: string;
        turnstileToken?: string;
      };

      // HUMAN VERIFICATION

      if (!env.TURNSTILE_SECRET_KEY) {
        return json(
          {
            error: "Security verification is not configured."
          },
          500,
          origin
        );
      }

      const verification = await verifyTurnstile(
        body.turnstileToken || "",
        env.TURNSTILE_SECRET_KEY,
        request.headers.get("CF-Connecting-IP") || ""
      );

      if (!verification.ok) {
        return json(
          {
            success: false,
            error: "Security verification failed. Please try again.",
            diagnostic: verification.reason,
            errorCodes: verification.errorCodes || []
          },
          403,
          origin
        );
      }

      // STANDALONE VERIFICATION

      if (url.pathname === "/api/verify") {
        return json(
          {
            success: true,
            message: "Human verification successful."
          },
          200,
          origin
        );
      }

      // KEEP PAID AI GENERATION DISABLED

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
            error: "AI service is not configured."
          },
          500,
          origin
        );
      }

      // CENTRAL CONVERSATION INTELLIGENCE

      if (url.pathname === "/api/conversation") {

        const message = body.message?.trim() || "";
        const studio = body.studio?.trim() || "All-in-One";
        const history = body.history?.trim() || "";

        if (!message || message.length > 1000) {
          return json(
            {
              error: "Enter a message of up to 1000 characters."
            },
            400,
            origin
          );
        }

        if (history.length > 10000) {
          return json(
            {
              error: "Conversation history is too long."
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

      // CREATIVE PRODUCTION INTELLIGENCE

      if (url.pathname === "/api/create") {

        const message = body.message?.trim() || "";
        const studio = body.studio?.trim() || "All-in-One";
        const history = body.history?.trim() || "";

        if (!message || message.length > 1000) {
          return json(
            {
              error: "Enter a request of up to 1000 characters."
            },
            400,
            origin
          );
        }

        if (history.length > 10000) {
          return json(
            {
              error: "Conversation history is too long."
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

      // BACKWARD COMPATIBILITY WITH EXISTING GENERATION

      if (url.pathname === "/api/generate") {

        const type = body.type || "";

        if (!CONTENT_PROMPTS[type]) {
          return json(
            {
              error: "Unsupported content type."
            },
            400,
            origin
          );
        }

        const topic = body.topic?.trim() || "";

        if (!topic || topic.length > 1000) {
          return json(
            {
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
        { error: "Route not found." },
        404,
        origin
      );

    } catch (error) {

      console.error("Worker error:", error);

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
