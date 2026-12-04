import { handleChatPost } from "./_handlers.mjs";

/**
 * Payload normalizer for oversized chat requests.
 *
 * The web client posts the FULL conversation history of the active chat with
 * every request, plus its library and memory caches. When any of those grow
 * past the zod caps inside the bundled handler, BodySchema.parse throws and
 * users get a bare 400 "Invalid request" — after roughly twenty replies in
 * one chat (messages cap), and even in brand-new chats whenever a message
 * mentions files/library and the library cache alone exceeds its cap.
 *
 * This wrapper keeps every field inside the schema limits BEFORE the handler
 * parses the body, so long conversations and large libraries degrade
 * gracefully (the model layer already slices history to the last messages)
 * instead of hard-failing. It never inspects or logs message content — only
 * array lengths and field types.
 *
 * Limits here are intentionally at-or-below the schema caps in
 * src/routes/api/chat.ts so this stays valid even if the bundle is rebuilt
 * from older source.
 */
const MAX_SYSTEM_MESSAGES = 10;
const MAX_RECENT_MESSAGES = 60;
const MAX_LIBRARY_FILES = 60;
const MAX_CLIENT_MEMORIES = 50;

function normalizeChatPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;

  if (Array.isArray(body.messages) && body.messages.length > MAX_RECENT_MESSAGES) {
    const systems = [];
    const rest = [];
    for (const m of body.messages) {
      if (m && m.role === "system") {
        if (systems.length < MAX_SYSTEM_MESSAGES) systems.push(m);
      } else {
        rest.push(m);
      }
    }
    body.messages = [...systems, ...rest.slice(-MAX_RECENT_MESSAGES)];
  }

  if (Array.isArray(body.libraryFiles) && body.libraryFiles.length > MAX_LIBRARY_FILES) {
    body.libraryFiles = body.libraryFiles.slice(0, MAX_LIBRARY_FILES);
  }

  if (Array.isArray(body.clientMemories) && body.clientMemories.length > MAX_CLIENT_MEMORIES) {
    body.clientMemories = body.clientMemories.slice(0, MAX_CLIENT_MEMORIES);
  }

  // imageQuota fields must be finite numbers per the schema; a NaN snapshot
  // would serialize as null and reject the whole request.
  if (
    body.imageQuota &&
    (typeof body.imageQuota.used !== "number" ||
      typeof body.imageQuota.resetAt !== "number" ||
      !Number.isFinite(body.imageQuota.used) ||
      !Number.isFinite(body.imageQuota.resetAt))
  ) {
    delete body.imageQuota;
  }

  return body;
}

export async function POST(request) {
  // Clone BEFORE consuming the stream so a pristine body can still be
  // forwarded if JSON parsing or normalization fails.
  const pristine = request.clone();
  let normalizedRequest;
  try {
    const raw = await request.text();
    const body = normalizeChatPayload(JSON.parse(raw));
    normalizedRequest = new Request(request.url, {
      method: "POST",
      headers: request.headers,
      body: JSON.stringify(body),
    });
  } catch (normalizeErr) {
    // Body was not readable/JSON — let the handler produce its own 400.
    console.warn("Vercel /api/chat payload normalization skipped:", normalizeErr?.message);
    normalizedRequest = pristine;
  }
  try {
    return await handleChatPost(normalizedRequest);
  } catch (err) {
    console.error("Vercel /api/chat error:", err);
    return Response.json(
      { error: err?.message || "Internal server error" },
      { status: 500 },
    );
  }
}
