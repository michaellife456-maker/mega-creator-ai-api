
import { buildPrompt, CONTENT_PROMPTS } from "./prompts";

interface Env {
  OPENAI_API_KEY: string;
  APP_API_TOKEN: string;
  OPENAI_MODEL: string;
  ALLOWED_ORIGINS: string;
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
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Vary": "Origin",
    },
  });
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
          "Access-Control-Allow-Headers": "Content-Type, Authorization",
          "Access-Control-Max-Age": "86400",
        },
      });
    }

    if (!allowedOrigins.includes(origin)) {
      return json({ error: "Origin not allowed" }, 403);
    }

    const url = new URL(request.url);

    if (url.pathname === "/health" && request.method === "GET") {
      return json({ status: "ok" }, 200, origin);
    }

    if (url.pathname === "/api/types" && request.method === "GET") {
      return json({ types: Object.keys(CONTENT_PROMPTS) }, 200, origin);
    }

    if (url.pathname !== "/api/generate" || request.method !== "POST") {
      return json({ error: "Route not found" }, 404, origin);
    }

    const authorization = request.headers.get("Authorization");

    if (!env.APP_API_TOKEN ||
        authorization !== `Bearer ${env.APP_API_TOKEN}`) {
      return json({ error: "Unauthorized" }, 401, origin);
    }

    if (!env.OPENAI_API_KEY) {
      return json({ error: "AI service is not configured" }, 500, origin);
    }

    try {
      const body = await request.json() as {
        type?: string;
        topic?: string;
      };

      const type = body.type || "";
      const topic = body.topic?.trim() || "";

      if (!CONTENT_PROMPTS[type]) {
        return json({ error: "Unsupported content type" }, 400, origin);
      }

      if (!topic || topic.length > 1000) {
        return json({ error: "Enter a topic of up to 1000 characters" }, 400, origin);
      }

      const prompt = buildPrompt(type, topic);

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
                role: "system",
                content: "You are a helpful, safe and creative content assistant. For children's content, use age-appropriate language and themes.",
              },
              {
                role: "user",
                content: prompt,
              },
            ],
          }),
        }
      );

      const result = await response.json() as {
        choices?: { message?: { content?: string } }[];
        error?: { message?: string };
      };

      if (!response.ok) {
        return json({
          error: result.error?.message || "AI generation failed",
        }, 502, origin);
      }

      return json({
        success: true,
        content: result.choices?.[0]?.message?.content || "",
      }, 200, origin);

    } catch {
      return json({ error: "Something went wrong. Please try again." }, 500, origin);
    }
  },
};
