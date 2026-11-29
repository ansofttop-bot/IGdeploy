import { isSafePublicHttpUrl } from "./deepseek-models";
import { getOpenRouterApiKey, getOpenRouterBaseUrl } from "./openrouter-deepseek";
import { sanitizeErrorForUser } from "./error-sanitizer";

export interface OpenRouterImageResult {
  dataUrl: string;
  mimeType: string;
  modelUsed: string;
  tier: "free" | "pro";
}

/**
 * Tiered ApiMira image generation & reference-editing models (verified live via https://apimira.com/models):
 *
 * - Free Plan (cheapest image models on ApiMira via /v1/images/generations):
 *     1. google/gemini-3.1-flash-image-preview (1.06 ₽ / frame — cheapest on ApiMira!)
 *     2. tongyi-mai/z-image-base               (1.42 ₽ / frame)
 *     3. openai/gpt-image-2                    (1.42 ₽ / frame)
 *
 * - Pro Plan (economical, smarter image models with native multi-image reference & editing support via /v1/images/edits & /v1/images/generations):
 *     1. openai/gpt-image-2                    (1.42 ₽ / frame, capabilities: ["image_edit"], 1-4 reference images)
 *     2. openai/gpt-image-2.5-sunburst         (3.20 ₽ / frame, capabilities: ["image_edit"], 1-4 reference images)
 *     3. x-ai/grok-imagine-image               (4.89 ₽ / frame, capabilities: ["image_edit"])
 *     4. bfl/flux-kontext-pro                  (6.23 ₽ / frame, capabilities: ["image_edit"])
 */
export const OPENROUTER_FREE_IMAGE_MODELS = [
  "google/gemini-3.1-flash-image-preview",
  "tongyi-mai/z-image-base",
  "openai/gpt-image-2",
] as const;

export const OPENROUTER_PRO_IMAGE_MODELS = [
  "openai/gpt-image-2",
  "openai/gpt-image-2.5-sunburst",
  "google/gemini-3.1-flash-image-preview",
] as const;

export const OPENROUTER_PRO_REFERENCE_IMAGE_MODELS = [
  "openai/gpt-image-2",
  "openai/gpt-image-2.5-sunburst",
  "x-ai/grok-imagine-image",
  "bfl/flux-kontext-pro",
] as const;

const MAX_EDIT_FILES = 4;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

function normalizePrompt(prompt: string): string {
  return String(prompt || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 4000);
}

function detectImageFormat(buffer: Buffer): { mimeType: string; ext: string } | null {
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return { mimeType: "image/png", ext: "png" };
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mimeType: "image/jpeg", ext: "jpg" };
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { mimeType: "image/webp", ext: "webp" };
  }
  return null;
}

function decodeDataUrlImage(input: { dataUrl: string; mimeType?: string }): {
  buffer: Buffer;
  mimeType: string;
  ext: string;
} | null {
  const match = input.dataUrl.match(/^data:([^;]+);base64,(.+)$/s);
  if (!match) return null;

  const buffer = Buffer.from(match[2].replace(/\s+/g, ""), "base64");
  if (buffer.length === 0 || buffer.length > MAX_IMAGE_BYTES) return null;

  const detected = detectImageFormat(buffer);
  if (!detected) return null;

  return {
    buffer,
    mimeType: detected.mimeType,
    ext: detected.ext,
  };
}

type MultipartFilePart = {
  fieldName: string;
  fileName: string;
  mimeType: string;
  buffer: Buffer;
};

function buildMultipartPayload(
  fields: Array<[string, string]>,
  files: MultipartFilePart[],
): { body: Buffer; contentType: string } {
  const boundary = `----ApimiraForm${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
  const chunks: Buffer[] = [];

  for (const [name, value] of fields) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
        "utf8",
      ),
    );
  }

  for (const file of files) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${file.fieldName}"; filename="${file.fileName}"\r\nContent-Type: ${file.mimeType}\r\n\r\n`,
        "utf8",
      ),
    );
    chunks.push(file.buffer);
    chunks.push(Buffer.from("\r\n", "utf8"));
  }

  chunks.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));

  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

async function extractDataUrlFromApimiraImageResponse(
  res: Response,
  signal?: AbortSignal,
): Promise<{ dataUrl: string; mimeType: string }> {
  const json = (await res.json()) as {
    data?: Array<{ b64_json?: string; url?: string }>;
  };
  const first = json?.data?.[0];
  if (first?.b64_json) {
    const cleanB64 = first.b64_json.replace(/\s+/g, "");
    const bytes = Buffer.from(cleanB64, "base64");
    const detected = detectImageFormat(bytes);
    const mimeType = detected?.mimeType || "image/png";
    return { dataUrl: `data:${mimeType};base64,${cleanB64}`, mimeType };
  }
  if (first?.url && isSafePublicHttpUrl(first.url)) {
    const imgRes = await fetch(first.url, { signal: signal ?? AbortSignal.timeout(45_000) });
    if (imgRes.ok) {
      const bytes = Buffer.from(await imgRes.arrayBuffer());
      const detected = detectImageFormat(bytes);
      const mimeType = detected?.mimeType || "image/png";
      return {
        dataUrl: `data:${mimeType};base64,${bytes.toString("base64")}`,
        mimeType,
      };
    }
  }
  throw new Error("IGseek image generator did not return image bytes");
}

async function generateImageWithPollinationsBackup(
  prompt: string,
  tier: "free" | "pro",
  signal?: AbortSignal,
): Promise<OpenRouterImageResult> {
  const seed = Math.floor(Math.random() * 1_000_000);
  const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=1024&height=1024&nologo=true&seed=${seed}`;
  const res = await fetch(url, { signal: signal ?? AbortSignal.timeout(40_000) });
  if (!res.ok) {
    throw new Error(`Image backup HTTP ${res.status}`);
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  const detected = detectImageFormat(bytes);
  const mimeType = detected?.mimeType || "image/jpeg";
  return {
    dataUrl: `data:${mimeType};base64,${bytes.toString("base64")}`,
    mimeType,
    modelUsed: "igseek-flux",
    tier,
  };
}

export async function generateImageWithOpenRouter(params: {
  prompt: string;
  tier: "free" | "pro";
  referenceImages?: Array<{ dataUrl: string; mimeType?: string }>;
  mode?: "generate" | "edit";
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<OpenRouterImageResult> {
  const cleanPrompt = normalizePrompt(params.prompt);
  if (!cleanPrompt) {
    throw new Error("Empty image generation prompt.");
  }

  const apiKey = getOpenRouterApiKey();
  const baseUrl = getOpenRouterBaseUrl();
  const isPro = params.tier === "pro";

  const decodedRefs = isPro
    ? (params.referenceImages || [])
        .map((img) => decodeDataUrlImage(img))
        .filter((item): item is NonNullable<typeof item> => item !== null)
        .slice(0, MAX_EDIT_FILES)
    : [];

  // Reference image conditioning (/v1/images/edits) is unlocked on Pro tier when reference images are attached
  const useReferences = isPro && decodedRefs.length > 0;
  const freeOverride = (process.env.APIMIRA_FREE_IMAGE_MODEL || process.env.OPENROUTER_FREE_IMAGE_MODEL || "").trim();
  const proOverride = (process.env.APIMIRA_PRO_IMAGE_MODEL || process.env.OPENROUTER_PRO_IMAGE_MODEL || "").trim();

  const models: string[] = useReferences
    ? Array.from(new Set([proOverride, ...OPENROUTER_PRO_REFERENCE_IMAGE_MODELS].filter(Boolean)))
    : isPro
      ? Array.from(new Set([proOverride, ...OPENROUTER_PRO_IMAGE_MODELS].filter(Boolean)))
      : Array.from(new Set([freeOverride, ...OPENROUTER_FREE_IMAGE_MODELS].filter(Boolean)));

  const timeoutMs = params.timeoutMs ?? 75_000;
  let lastError: Error | null = null;

  if (apiKey) {
    for (const modelId of models) {
      if (params.signal?.aborted) {
        const abortErr = new Error("Aborted");
        abortErr.name = "AbortError";
        throw abortErr;
      }

      const controller = new AbortController();
      const onExternalAbort = () => controller.abort(params.signal?.reason);
      if (params.signal) {
        params.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
      const timer = setTimeout(() => controller.abort(new Error("image_timeout")), timeoutMs);

      try {
        let res: Response;
        if (useReferences) {
          const fieldName = decodedRefs.length === 1 ? "image" : "image[]";
          const files: MultipartFilePart[] = decodedRefs.map((item, idx) => ({
            fieldName,
            fileName: `reference_${idx + 1}.${item.ext}`,
            mimeType: item.mimeType,
            buffer: item.buffer,
          }));
          const { body, contentType } = buildMultipartPayload(
            [
              ["model", modelId],
              ["prompt", cleanPrompt],
              ["n", "1"],
            ],
            files,
          );
          res = await fetch(`${baseUrl}/images/edits`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${apiKey}`,
              "Content-Type": contentType,
              "Content-Length": String(body.length),
            },
            body: new Uint8Array(body),
            signal: controller.signal,
          });
        } else {
          res = await fetch(`${baseUrl}/images/generations`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${apiKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              model: modelId,
              prompt: cleanPrompt,
              n: 1,
            }),
            signal: controller.signal,
          });
        }

        if (!res.ok) {
          const errBody = await res.text().catch(() => "");
          let errMsg = `IGseek image generation failed (HTTP ${res.status})`;
          try {
            const parsed = JSON.parse(errBody);
            if (typeof parsed?.error?.message === "string") {
              errMsg = sanitizeErrorForUser(parsed.error.message, errMsg);
            }
          } catch {
            // keep default
          }
          lastError = new Error(errMsg);
          console.warn(`[apimira-image] ${modelId} failed:`, errMsg);
          if (res.status === 401 || res.status === 403) {
            break;
          }
          continue;
        }

        const extracted = await extractDataUrlFromApimiraImageResponse(res, controller.signal);
        return {
          dataUrl: extracted.dataUrl,
          mimeType: extracted.mimeType,
          modelUsed: modelId,
          tier: params.tier,
        };
      } catch (err) {
        if (params.signal?.aborted || (err as Error)?.name === "AbortError") {
          throw err;
        }
        lastError = err instanceof Error ? err : new Error(String(err));
        console.warn(`[apimira-image] ${modelId} exception:`, lastError.message);
      } finally {
        clearTimeout(timer);
        if (params.signal) {
          params.signal.removeEventListener("abort", onExternalAbort);
        }
      }
    }
  }

  // Fallback to Pollinations text-to-image if ApiMira fails or is temporarily unavailable
  try {
    return await generateImageWithPollinationsBackup(cleanPrompt, params.tier, params.signal);
  } catch {
    throw new Error(
      sanitizeErrorForUser(lastError?.message, "Failed to generate image via IGseek."),
    );
  }
}
