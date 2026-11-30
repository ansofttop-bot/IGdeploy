import { handleChatPost } from "./_handlers.mjs";

// Browser partner apps (e.g. NOIR // RP) call /api/chat cross-origin, so the endpoint
// has to answer CORS preflight and expose CORS headers on the (streaming) response.
const STATIC_ALLOWED_ORIGINS = [
  "https://565m94p7yy-crypto.github.io",
  "https://ansofttop-bot.github.io",
  "https://web.telegram.org",
];

const ALLOWED_ORIGIN_PATTERNS = [
  /^https:\/\/[a-z0-9-]+\.github\.io$/i,
  /^https:\/\/[a-z0-9-]+\.pages\.dev$/i,
  /^https:\/\/[a-z0-9.-]+\.workers\.dev$/i,
  /^https:\/\/[a-z0-9-]+\.netlify\.app$/i,
  /^https:\/\/[a-z0-9-]+\.vercel\.app$/i,
  /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i,
];

function allowedOrigin(origin) {
  if (!origin) return "";
  // Pages opened from a local file send "Origin: null".
  if (origin === "null") return "null";
  const extra = String(process.env.PARTNER_ALLOWED_ORIGINS || "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
  if (extra.includes("*")) return origin;
  if (STATIC_ALLOWED_ORIGINS.includes(origin) || extra.includes(origin)) return origin;
  if (ALLOWED_ORIGIN_PATTERNS.some((re) => re.test(origin))) return origin;
  return "";
}

function corsHeaders(request) {
  const origin = allowedOrigin(request.headers.get("origin") || "");
  if (!origin) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers":
      "Content-Type, Authorization, Accept, Cache-Control, X-Idempotency-Key, X-IGseek-Sub-Proof, X-IGseek-Client",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function withCors(request, response) {
  const extra = corsHeaders(request);
  if (!Object.keys(extra).length) return response;
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(extra)) headers.set(k, v);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export async function OPTIONS(request) {
  return new Response(null, { status: 204, headers: corsHeaders(request) });
}

export async function POST(request) {
  try {
    return withCors(request, await handleChatPost(request));
  } catch (err) {
    console.error("Vercel /api/chat error:", err);
    return withCors(
      request,
      Response.json({ error: err?.message || "Internal server error" }, { status: 500 }),
    );
  }
}
