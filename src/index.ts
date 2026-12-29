MEGA CREATOR AI — WORKER REGISTRATION INTEGRATION

STATUS: PATCH GUIDE ONLY — NOT A DEPLOYABLE FULL WORKER FILE.

The supplied ZIP contains index.html only. It does not contain src/index.ts, and the exact current Worker source is required to integrate this safely. Do not replace your Worker with a guessed file.

Required server-side behavior:
1. Add POST /api/register (or /api/request-code) to the existing Worker router.
2. Accept email, password, displayName, and sessionToken. Validate all fields server-side.
3. Verify sessionToken with the SAME existing HMAC/session verification routine used by the current Worker. Reject missing, malformed, expired, or invalid tokens. Do not trust browser localStorage or a country value sent by the browser.
4. Only after valid session verification, call Supabase Auth signup using SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY on the server. Pass email, password, and user metadata display_name. Never expose service-role keys or other secrets.
5. Return a safe JSON response; do not return secrets or raw GPS coordinates. Rate-limit requests and return generic responses where appropriate.
6. Keep /api/verify and its Turnstile + GPS checks intact. Keep AI_GENERATION_ALLOWED = false.
7. Keep email OTP verification through Supabase verifyOtp({ email, token, type: "signup" }) after the code is sent.

FRONTEND EXPECTATION
The updated index.html still calls Supabase signUp directly after the security gate. This is a client-side gate only; a determined client can bypass it. To enforce the rule, the signup request MUST be moved behind the Worker endpoint described above. I have not pretended that this server-side enforcement is complete.

NEXT REQUIRED INPUT
Provide the exact current Cloudflare Worker src/index.ts (the full source, not logs or screenshots). Then the server route can be inserted against the real session-token format and existing router without breaking current endpoints.

DEPLOYMENT
Do not deploy either change yet. First integrate and test the Worker endpoint and frontend together. AI generation remains OFF.
