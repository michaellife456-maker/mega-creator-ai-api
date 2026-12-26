
/*
=========================================================
MEGA CREATOR AI
CLOUDFLARE WORKER BACKEND
=========================================================
*/

import {
  buildPrompt,
  buildConversationPrompt,
  buildCreationPrompt,
  CONTENT_PROMPTS
} from "./prompts";


/*
=========================================================
ENVIRONMENT CONFIGURATION
=========================================================
*/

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

type RequestBody = {
  type?: unknown;
  topic?: unknown;
  message?: unknown;
  studio?: unknown;
  history?: unknown;
  turnstileToken?: unknown;
};


/*
=========================================================
CONFIGURATION
=========================================================
*/

const DEFAULT_MODEL = "gpt-4o-mini";

const MAX_MESSAGE_LENGTH = 1000;
const MAX_HISTORY_LENGTH = 10000;
const MAX_TOKEN_LENGTH = 4096;
const MAX_OUTPUT_TOKENS = 4000;

const ALLOWED_HOSTNAME =
  "michaellife456-maker.github.io";

const TURNSTILE_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";

const OPENAI_URL =
  "https://api.openai.com/v1/chat/completions";


/*
=========================================================
JSON RESPONSE HANDLER
=========================================================
*/

function json(
  data: unknown,
  status = 200,
  origin = ""
): Response {

  return new Response(
    JSON.stringify(data),
    {
      status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Vary": "Origin"
      }
    }
  );
}


/*
=========================================================
TEXT VALIDATION
=========================================================
*/

function getText(value: unknown): string {

  if (typeof value !== "string") {
    return "";
  }

  return value.trim();
}


/*
=========================================================
TURNSTILE HUMAN VERIFICATION
=========================================================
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

    const result = await response.json() as {
      success?: boolean;
      hostname?: string;
      "error-codes"?: string[];
    };

    if (result.success !== true) {
      return {
        ok: false,
        reason: "turnstile-rejected",
        errorCodes: result["error-codes"] || []
      };
    }

    if (result.hostname !== ALLOWED_HOSTNAME) {
      return {
        ok: false,
        reason: "hostname-mismatch"
      };
    }

    return {
      ok: true
    };

  } catch (error) {

    console.error("Turnstile verification error:", error);

    return {
      ok: false,
      reason: "verification-network-error"
    };
  }
}


/*
=========================================================
OPENAI CONNECTION
=========================================================
*/

async function callAI(
  env: Env,
  prompt: string
): Promise<string> {

  if (!env.OPENAI_API_KEY) {
    throw new Error("AI service is not configured.");
  }

  const response = await fetch(
    OPENAI_URL,
    {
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
    }
  );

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

    console.error(
      "OpenAI API error:",
      result.error?.message || response.status
    );

    throw new Error("AI request failed.");
  }

  const content =
    result.choices?.[0]?.message?.content || "";

  if (
    typeof content !== "string" ||
    !content.trim()
  ) {
    throw new Error("The AI returned an empty response.");
  }

  return content.trim();
}


/*
=========================================================
COMMON INPUT VALIDATION
=========================================================
*/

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


/*
=========================================================
MAIN CLOUDFLARE WORKER
=========================================================
*/

export default {

  async fetch(
    request: Request,
    env: Env
  ): Promise<Response> {

    const origin =
      request.headers.get("Origin") || "";

    /*
    ================================================
    CORS CONFIGURATION
    ================================================
    */

    const allowedOrigins =
      (env.ALLOWED_ORIGINS || "")
        .split(",")
        .map(item => item.trim())
        .filter(Boolean);

    if (!allowedOrigins.includes(origin)) {

      return json(
        {
          success: false,
          error: "Origin not allowed."
        },
        403,
        origin
      );
    }


    /*
    ================================================
    PREFLIGHT REQUEST
    ================================================
    */

    if (request.method === "OPTIONS") {

      return new Response(
        null,
        {
          status: 204,

          headers: {
            "Access-Control-Allow-Origin": origin,
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type",
            "Access-Control-Max-Age": "86400",
            "Vary": "Origin"
          }
        }
      );
    }


    /*
    ================================================
    URL CONFIGURATION
    ================================================
    */

    const url = new URL(request.url);

    const pathname = url.pathname;


    /*
    ================================================
    HEALTH CHECK
    ================================================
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
    ================================================
    AVAILABLE CONTENT TYPES AND STUDIOS
    ================================================
    */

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


    /*
    ================================================
    POST REQUEST REQUIREMENT
    ================================================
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
    ================================================
    VALID API ROUTES
    ================================================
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


    /*
    ================================================
    REQUEST PROCESSING
    ================================================
    */

    try {

      /*
      --------------------------------------------
      READ REQUEST BODY
      --------------------------------------------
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
      --------------------------------------------
      HUMAN VERIFICATION CONFIGURATION
      --------------------------------------------
      */

      if (!env.TURNSTILE_SECRET_KEY) {

        return json(
          {
            success: false,
            error: "Security verification is not configured."
          },
          500,
          origin
        );
      }


      /*
      --------------------------------------------
      VERIFY HUMAN USER
      --------------------------------------------
      */

      const verification = await verifyTurnstile(

        getText(body.turnstileToken),

        env.TURNSTILE_SECRET_KEY,

        request.headers.get("CF-Connecting-IP") || ""

      );


      if (!verification.ok) {

        return json(
          {
            success: false,

            error:
              "Security verification failed. Please try again.",

            diagnostic: verification.reason,

            errorCodes: verification.errorCodes || []
          },
          403,
          origin
        );
      }


      /*
      ================================================
      STANDALONE VERIFICATION ROUTE
      ================================================
      */

      if (pathname === "/api/verify") {

        return json(
          {
            success: true,
            message: "Human verification successful."
          },
          200,
          origin
        );
      }


      /*
      ================================================
      PAID AI GENERATION CONTROL
      ================================================
      */

      /*
      AI generation remains disabled unless
      AI_GENERATION_ENABLED is explicitly set to "true".

      This protection applies to every AI route.

      Human verification can still work while AI
      generation is disabled.
      */

      if (env.AI_GENERATION_ENABLED !== "true") {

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
      ================================================
      OPENAI CONFIGURATION CHECK
      ================================================
      */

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


      /*
      ================================================
      CENTRAL CONVERSATION INTELLIGENCE
      ================================================
      */

      if (pathname === "/api/conversation") {

        const message =
          getText(body.message);

        const studio =
          getText(body.studio) || "All-in-One";

        const history =
          getText(body.history);


        const validationError =
          validateCreativeInput(message, history);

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
          await callAI(env, prompt);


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
      ================================================
      CREATIVE PRODUCTION INTELLIGENCE
      ================================================
      */

      if (pathname === "/api/create") {

        const message =
          getText(body.message);

        const studio =
          getText(body.studio) || "All-in-One";

        const history =
          getText(body.history);


        const validationError =
          validateCreativeInput(message, history);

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
          await callAI(env, prompt);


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
      ================================================
      BACKWARD COMPATIBLE GENERATION
      ================================================
      */

      if (pathname === "/api/generate") {

        const type =
          getText(body.type);

        const topic =
          getText(body.topic);


        if (!type || !CONTENT_PROMPTS[type]) {

          return json(
            {
              success: false,
              error: "Unsupported content type."
            },
            400,
            origin
          );
        }


        if (!topic || topic.length > MAX_MESSAGE_LENGTH) {

          return json(
            {
              success: false,
              error: "Enter a topic of up to 1000 characters."
            },
            400,
            origin
          );
        }


        const prompt =
          buildPrompt(type, topic);


        const content =
          await callAI(env, prompt);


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


      /*
      ================================================
      UNKNOWN ROUTE
      ================================================
      */

      return json(
        {
          success: false,
          error: "Route not found."
        },
        404,
        origin
      );

    } catch (error) {

      /*
      ================================================
      SAFE ERROR HANDLING
      ================================================
      */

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
