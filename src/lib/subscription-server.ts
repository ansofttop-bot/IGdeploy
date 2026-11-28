import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import firebaseConfig from "../../firebase-applet-config.json";
import { getWritableDataDir } from "./server-data-dir";
import type { AuthedUser } from "./memory-server";
import {
  hashLicenseKey,
  isKnownLicenseKeyHash,
  isValidLicenseKeyFormat,
  normalizeLicenseKey,
} from "./license-keys";

export const PRO_DURATION_DAYS = 30;
export const PRO_DURATION_MS = PRO_DURATION_DAYS * 24 * 60 * 60 * 1000;

const REDEEMED_KEYS_FILE = path.join(getWritableDataDir(), "redeemed-license-keys.json");

const PROJECT_ID = (
  process.env.FIREBASE_PROJECT_ID ||
  process.env.VITE_FIREBASE_PROJECT_ID ||
  (firebaseConfig as any).projectId ||
  ""
).trim();
const DATABASE_ID =
  (
    process.env.FIREBASE_DATABASE_ID ||
    process.env.VITE_FIREBASE_DATABASE_ID ||
    (firebaseConfig as any).firestoreDatabaseId ||
    "(default)"
  ).trim() || "(default)";
const FIRESTORE_REST_BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/${encodeURIComponent(DATABASE_ID)}/documents`;

export interface SubscriptionState {
  plan: "free" | "pro";
  isPro: boolean;
  status: "active" | "expired" | "free";
  startedAt: string | null;
  expiresAt: string | null;
  daysLeft: number;
  lastKeyId: string | null;
  durationDays: number;
  proof?: string;
}

interface SignedProofPayload {
  uid: string;
  plan: "pro";
  txnId: string;
  startedAt: number;
  expiresAt: number;
}

interface LocalRedeemedRecord {
  redeemedBy: string;
  redeemedAt: string;
  durationDays: number;
}

export class LicenseKeyError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "LicenseKeyError";
    this.status = status;
  }
}

// Primary deterministic secret independent of mutable LLM keys so rotating OPENROUTER_API_KEY
// never invalidates active customer proofs; legacy OPENROUTER-salted secret stays accepted on verify.
const STABLE_FALLBACK_SECRET = crypto
  .createHash("sha256")
  .update(
    [
      "igseek-pro-hmac-v3",
      PROJECT_ID,
      DATABASE_ID,
      (firebaseConfig as any).appId || "",
    ].join("|"),
    "utf8",
  )
  .digest("hex");

const LEGACY_FALLBACK_SECRET = crypto
  .createHash("sha256")
  .update(
    [
      "igseek-pro-hmac-v2",
      PROJECT_ID,
      DATABASE_ID,
      (firebaseConfig as any).appId || "",
      (process.env.OPENROUTER_API_KEY || "").slice(0, 16),
    ].join("|"),
    "utf8",
  )
  .digest("hex");

const TIER_CACHE = new Map<
  string,
  { isPro: boolean; expiresAtMs: number; startedAtMs?: number; txnId?: string; proof?: string; checkedAt: number }
>();
const TIER_CACHE_TTL_MS = 45_000;

// In-memory lock set + failed-attempt sliding window limiter (10 failures / 15 min)
const IN_MEMORY_REDEEMED = new Set<string>();
const IN_FLIGHT_KEYS = new Set<string>();
const FAILED_ATTEMPTS = new Map<string, number[]>();
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const RATE_LIMIT_MAX_FAILURES = 10;

function getSigningSecret(): string {
  const explicit = (process.env.SUBSCRIPTION_SIGNING_SECRET || "").trim();
  if (explicit) return explicit;
  return STABLE_FALLBACK_SECRET;
}

function getVerificationSecrets(): string[] {
  const secrets = new Set<string>();
  const explicit = (process.env.SUBSCRIPTION_SIGNING_SECRET || "").trim();
  if (explicit) secrets.add(explicit);
  secrets.add(STABLE_FALLBACK_SECRET);
  secrets.add(LEGACY_FALLBACK_SECRET);
  return Array.from(secrets);
}

export function signSubscriptionProof(payload: SignedProofPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf-8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", getSigningSecret())
    .update(encoded)
    .digest("base64url");
  return `${encoded}.${sig}`;
}

export function verifySubscriptionProof(
  token: string | null | undefined,
  expectedUid: string,
): SignedProofPayload | null {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  if (!encoded || !sig) return null;

  const sigBuf = Buffer.from(sig);
  let signatureMatched = false;
  for (const secret of getVerificationSecrets()) {
    const expectedSig = crypto
      .createHmac("sha256", secret)
      .update(encoded)
      .digest("base64url");
    const expectedBuf = Buffer.from(expectedSig);
    if (sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      signatureMatched = true;
      break;
    }
  }
  if (!signatureMatched) return null;

  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf-8")) as SignedProofPayload;
    if (
      !parsed ||
      parsed.plan !== "pro" ||
      parsed.uid !== expectedUid ||
      typeof parsed.expiresAt !== "number" ||
      typeof parsed.startedAt !== "number" ||
      !parsed.txnId
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

// ---------- Sliding-window brute-force protection ----------
function checkRateLimit(actorKey: string, now = Date.now()): void {
  const existing = FAILED_ATTEMPTS.get(actorKey) || [];
  const recent = existing.filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);
  if (recent.length >= RATE_LIMIT_MAX_FAILURES) {
    FAILED_ATTEMPTS.set(actorKey, recent);
    throw new LicenseKeyError(
      "Слишком много неудачных попыток ввода ключа. Повторите через 15 минут.",
      429,
    );
  }
  if (recent.length !== existing.length) {
    FAILED_ATTEMPTS.set(actorKey, recent);
  }
}

function recordFailedAttempt(actorKey: string, now = Date.now()): void {
  const existing = FAILED_ATTEMPTS.get(actorKey) || [];
  const recent = existing.filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);
  recent.push(now);
  FAILED_ATTEMPTS.set(actorKey, recent);
}

// ---------- Local single-use key persistence (fast cache + test/local store) ----------
function readLocalRedeemedStore(): Record<string, LocalRedeemedRecord> {
  try {
    if (!fs.existsSync(REDEEMED_KEYS_FILE)) return {};
    const parsed = JSON.parse(fs.readFileSync(REDEEMED_KEYS_FILE, "utf-8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeLocalRedeemedStore(store: Record<string, LocalRedeemedRecord>): void {
  try {
    const dir = path.dirname(REDEEMED_KEYS_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(REDEEMED_KEYS_FILE, JSON.stringify(store, null, 2), "utf-8");
  } catch {
    // Non-fatal on read-only serverless FS; Firestore redeemed_keys remains authoritative.
  }
}

function isRedeemedLocally(keyHash: string): boolean {
  if (IN_MEMORY_REDEEMED.has(keyHash)) return true;
  const store = readLocalRedeemedStore();
  if (store[keyHash]) {
    IN_MEMORY_REDEEMED.add(keyHash);
    return true;
  }
  return false;
}

function markRedeemedLocally(keyHash: string, uid: string, redeemedAt: string): void {
  IN_MEMORY_REDEEMED.add(keyHash);
  const store = readLocalRedeemedStore();
  store[keyHash] = {
    redeemedBy: uid,
    redeemedAt,
    durationDays: PRO_DURATION_DAYS,
  };
  writeLocalRedeemedStore(store);
}

export function resetLocalLicenseKeyTestState(keyHash?: string): void {
  if (keyHash) {
    IN_MEMORY_REDEEMED.delete(keyHash);
    IN_FLIGHT_KEYS.delete(keyHash);
    const store = readLocalRedeemedStore();
    if (store[keyHash]) {
      delete store[keyHash];
      writeLocalRedeemedStore(store);
    }
  } else {
    IN_MEMORY_REDEEMED.clear();
    IN_FLIGHT_KEYS.clear();
    FAILED_ATTEMPTS.clear();
  }
}

// ---------- Firestore REST helpers (authenticated as the user via Firebase ID Token) ----------
function decodeFirestoreField(field: any): any {
  if (!field || typeof field !== "object") return undefined;
  if ("stringValue" in field) return field.stringValue;
  if ("booleanValue" in field) return field.booleanValue;
  if ("integerValue" in field) return Number(field.integerValue);
  if ("doubleValue" in field) return Number(field.doubleValue);
  if ("timestampValue" in field) return field.timestampValue;
  if ("nullValue" in field) return null;
  return undefined;
}

function encodeFirestoreField(val: unknown): Record<string, any> {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === "string") return { stringValue: val };
  if (typeof val === "boolean") return { booleanValue: val };
  if (typeof val === "number") {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  return { stringValue: String(val) };
}

function isTransientHttpStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

async function fetchWithRetry(
  url: string,
  init: RequestInit,
  attempts = 3,
): Promise<Response> {
  let lastError: unknown = null;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, init);
      if (!isTransientHttpStatus(res.status) || i === attempts - 1) {
        return res;
      }
    } catch (err) {
      lastError = err;
      if (i === attempts - 1) throw err;
    }
    const backoffMs = 180 * Math.pow(2, i) + Math.floor(Math.random() * 90);
    await new Promise((r) => setTimeout(r, backoffMs));
  }
  throw lastError instanceof Error ? lastError : new Error("Firestore request failed");
}

type FirestoreProfileResult =
  | { status: "ok"; fields: Record<string, any> }
  | { status: "not_found" }
  | { status: "transient_error"; httpStatus?: number };

async function fetchUserProfileDocWithStatus(authed: AuthedUser): Promise<FirestoreProfileResult> {
  if (!authed.isJwt || !PROJECT_ID) return { status: "not_found" };
  try {
    const res = await fetchWithRetry(
      `${FIRESTORE_REST_BASE}/profiles/${encodeURIComponent(authed.id)}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${authed.token}`,
        },
      },
      2,
    );
    if (res.status === 404) return { status: "not_found" };
    if (!res.ok) {
      return { status: "transient_error", httpStatus: res.status };
    }
    const doc = (await res.json()) as { fields?: Record<string, any> };
    if (!doc.fields) return { status: "not_found" };
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(doc.fields)) {
      out[k] = decodeFirestoreField(v);
    }
    return { status: "ok", fields: out };
  } catch {
    return { status: "transient_error" };
  }
}

async function patchUserProfileFields(
  authed: AuthedUser,
  fields: Record<string, unknown>,
): Promise<boolean> {
  if (!authed.isJwt || !PROJECT_ID) return false;
  try {
    const keys = Object.keys(fields);
    if (!keys.length) return true;
    const params = keys.map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join("&");
    const encodedFields: Record<string, any> = {};
    for (const [k, v] of Object.entries(fields)) {
      encodedFields[k] = encodeFirestoreField(v);
    }
    const res = await fetchWithRetry(
      `${FIRESTORE_REST_BASE}/profiles/${encodeURIComponent(authed.id)}?${params}`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authed.token}`,
        },
        body: JSON.stringify({ fields: encodedFields }),
      },
      3,
    );
    return res.ok;
  } catch {
    return false;
  }
}

async function fetchRedeemedKeyRecord(
  authed: AuthedUser,
  keyHash: string,
): Promise<LocalRedeemedRecord | null> {
  if (!authed.isJwt || !PROJECT_ID) return null;
  try {
    const res = await fetchWithRetry(
      `${FIRESTORE_REST_BASE}/redeemed_keys/${encodeURIComponent(keyHash)}`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${authed.token}` },
      },
      2,
    );
    if (!res.ok) return null;
    const doc = (await res.json()) as { fields?: Record<string, any> };
    if (!doc.fields) return null;
    const redeemedBy = String(decodeFirestoreField(doc.fields.redeemedBy) || "");
    const redeemedAt = String(decodeFirestoreField(doc.fields.redeemedAt) || "");
    const durationDays = Number(decodeFirestoreField(doc.fields.durationDays) || PRO_DURATION_DAYS);
    if (!redeemedBy) return null;
    return { redeemedBy, redeemedAt, durationDays };
  } catch {
    return null;
  }
}

/**
 * Atomically claims a license key in Firestore via create-only POST
 * (`/redeemed_keys?documentId={keyHash}`).
 * Returns `{ alreadyOwnedBySelf, redeemedAt }` if the exact same user had already claimed this key
 * (allowing automatic recovery if their profile update previously failed under 429).
 */
async function claimKeyAtomicallyInFirestore(
  authed: AuthedUser,
  keyHash: string,
  redeemedAt: string,
): Promise<{ alreadyOwnedBySelf: boolean; originalRedeemedAt?: string }> {
  if (!authed.isJwt || !PROJECT_ID) return { alreadyOwnedBySelf: false };

  let res: Response;
  try {
    res = await fetchWithRetry(
      `${FIRESTORE_REST_BASE}/redeemed_keys?documentId=${encodeURIComponent(keyHash)}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authed.token}`,
        },
        body: JSON.stringify({
          fields: {
            redeemedBy: encodeFirestoreField(authed.id),
            redeemedAt: encodeFirestoreField(redeemedAt),
            durationDays: encodeFirestoreField(PRO_DURATION_DAYS),
          },
        }),
      },
      3,
    );
  } catch {
    throw new LicenseKeyError(
      "Сервис облачной базы временно недоступен. Попробуйте через минуту — ключ не сгорел.",
      503,
    );
  }

  if (res.ok) return { alreadyOwnedBySelf: false };

  if (res.status === 409 || res.status === 403) {
    const existing = await fetchRedeemedKeyRecord(authed, keyHash);
    if (existing) {
      if (existing.redeemedBy === authed.id) {
        return {
          alreadyOwnedBySelf: true,
          originalRedeemedAt: existing.redeemedAt || redeemedAt,
        };
      }
      markRedeemedLocally(keyHash, existing.redeemedBy, existing.redeemedAt || redeemedAt);
      throw new LicenseKeyError("Этот ключ уже был использован другим аккаунтом.", 409);
    }
    if (res.status === 409) {
      markRedeemedLocally(keyHash, "already_used", redeemedAt);
      throw new LicenseKeyError("Этот ключ уже был использован.", 409);
    }
    throw new LicenseKeyError(
      "Не удалось подтвердить ключ в облачной базе. Обновите сессию и попробуйте снова.",
      503,
    );
  }

  if (res.status === 429) {
    throw new LicenseKeyError(
      "Облачная база перегружена запросами (429). Подождите 1 минуту и попробуйте снова — ваш ключ не сгорел.",
      503,
    );
  }

  throw new LicenseKeyError(
    `Сервис активации временно недоступен (${res.status}). Попробуйте чуть позже — ключ не сгорел.`,
    503,
  );
}

function buildSubscriptionState(params: {
  isPro: boolean;
  startedAt: string | null;
  expiresAt: string | null;
  lastKeyId: string | null;
  wasExpired?: boolean;
  proof?: string;
}): SubscriptionState {
  const now = Date.now();
  const expMs = params.expiresAt ? Date.parse(params.expiresAt) : 0;
  const daysLeft =
    params.isPro && expMs > now
      ? Math.max(1, Math.ceil((expMs - now) / (24 * 60 * 60 * 1000)))
      : 0;
  const status: SubscriptionState["status"] = params.isPro
    ? "active"
    : params.wasExpired
      ? "expired"
      : "free";
  return {
    plan: params.isPro ? "pro" : "free",
    isPro: params.isPro,
    status,
    startedAt: params.startedAt,
    expiresAt: params.expiresAt,
    daysLeft,
    lastKeyId: params.lastKeyId,
    durationDays: PRO_DURATION_DAYS,
    ...(params.proof ? { proof: params.proof } : {}),
  };
}

export function invalidateUserTierCache(uid: string): void {
  TIER_CACHE.delete(uid);
}

/**
 * Authoritatively checks whether an authenticated user currently has an active Pro subscription.
 * Requires a valid server-signed HMAC proof tied to `authed.id` AND an unexpired `expiresAt`.
 * Survives transient Firestore 429/5xx errors using TIER_CACHE and verified `X-IGseek-Sub-Proof`.
 */
export async function resolveEffectiveUserTier(
  authed: AuthedUser | null,
  fallbackProofHeader?: string | null,
): Promise<{
  tier: "pro" | "free";
  isPro: boolean;
  expiresAt: string | null;
}> {
  if (!authed || !authed.isJwt) {
    return { tier: "free", isPro: false, expiresAt: null };
  }

  const cached = TIER_CACHE.get(authed.id);
  const now = Date.now();
  if (cached && now - cached.checkedAt < TIER_CACHE_TTL_MS) {
    const active = cached.isPro && cached.expiresAtMs > now;
    return {
      tier: active ? "pro" : "free",
      isPro: active,
      expiresAt: active ? new Date(cached.expiresAtMs).toISOString() : null,
    };
  }

  const profileRes = await fetchUserProfileDocWithStatus(authed);

  if (profileRes.status === "transient_error") {
    if (cached && cached.isPro && cached.expiresAtMs > now) {
      return {
        tier: "pro",
        isPro: true,
        expiresAt: new Date(cached.expiresAtMs).toISOString(),
      };
    }
    const verifiedHeader = verifySubscriptionProof(fallbackProofHeader, authed.id);
    if (verifiedHeader && verifiedHeader.expiresAt > now) {
      TIER_CACHE.set(authed.id, {
        isPro: true,
        expiresAtMs: verifiedHeader.expiresAt,
        startedAtMs: verifiedHeader.startedAt,
        txnId: verifiedHeader.txnId,
        proof: fallbackProofHeader || undefined,
        checkedAt: now,
      });
      return {
        tier: "pro",
        isPro: true,
        expiresAt: new Date(verifiedHeader.expiresAt).toISOString(),
      };
    }
    return { tier: "free", isPro: false, expiresAt: null };
  }

  const profile = profileRes.status === "ok" ? profileRes.fields : null;
  const profileProofToken = profile?.subscription_proof || profile?.subscriptionProof || null;
  const verifiedProfile = verifySubscriptionProof(profileProofToken, authed.id);
  const verifiedHeader = verifySubscriptionProof(fallbackProofHeader, authed.id);
  const bestVerified =
    verifiedProfile && verifiedProfile.expiresAt > now
      ? verifiedProfile
      : verifiedHeader && verifiedHeader.expiresAt > now
        ? verifiedHeader
        : verifiedProfile || verifiedHeader;

  if (bestVerified && bestVerified.expiresAt > now) {
    const freshProof = signSubscriptionProof(bestVerified);
    // Self-heal profile in Firestore if profile doc was wiped/missing or proof was upgraded
    if (!verifiedProfile || profile?.plan !== "pro") {
      void patchUserProfileFields(authed, {
        plan: "pro",
        subscription_status: "active",
        subscription_started_at: new Date(bestVerified.startedAt).toISOString(),
        subscription_expires_at: new Date(bestVerified.expiresAt).toISOString(),
        subscription_txn_id: bestVerified.txnId,
        subscription_pending_txn_id: null,
        subscription_proof: freshProof,
        updated_at: new Date().toISOString(),
      });
    }
    TIER_CACHE.set(authed.id, {
      isPro: true,
      expiresAtMs: bestVerified.expiresAt,
      startedAtMs: bestVerified.startedAt,
      txnId: bestVerified.txnId,
      proof: freshProof,
      checkedAt: now,
    });
    return {
      tier: "pro",
      isPro: true,
      expiresAt: new Date(bestVerified.expiresAt).toISOString(),
    };
  }

  // Only downgrade Firestore plan when proof is genuinely expired (never wipe on transient unknown state)
  if (profile?.plan === "pro" && bestVerified && bestVerified.expiresAt <= now) {
    void patchUserProfileFields(authed, {
      plan: "free",
      subscription_status: "expired",
      updated_at: new Date().toISOString(),
    });
  }

  TIER_CACHE.set(authed.id, { isPro: false, expiresAtMs: 0, checkedAt: now });
  return { tier: "free", isPro: false, expiresAt: null };
}

/**
 * Redeems a single-use IGseek Pro license key for 30 days (or extends an active Pro
 * subscription by +30 days) and permanently burns the key so it can never be reused.
 * Automatically repairs/restores Pro if this same account previously claimed the key
 * while profile sync failed due to transient 429/503.
 */
export async function redeemLicenseKey(
  authed: AuthedUser,
  rawKey: string,
  options?: {
    clientIp?: string;
    skipFirestore?: boolean;
    extraAllowedHashes?: ReadonlySet<string>;
    fallbackProof?: string | null;
  },
): Promise<{
  redeemed: true;
  recovered?: boolean;
  subscription: SubscriptionState;
}> {
  const actorKey = `${authed.id}:${options?.clientIp || "direct"}`;
  checkRateLimit(actorKey);

  const normalized = normalizeLicenseKey(rawKey);
  if (!isValidLicenseKeyFormat(normalized)) {
    recordFailedAttempt(actorKey);
    throw new LicenseKeyError(
      "Неверный формат ключа. Ожидается формат IGSK-XXXX-XXXX-XXXX.",
      400,
    );
  }

  const keyHash = hashLicenseKey(normalized);
  if (!isKnownLicenseKeyHash(keyHash, options?.extraAllowedHashes)) {
    recordFailedAttempt(actorKey);
    throw new LicenseKeyError("Неверный ключ активации. Проверьте правильность ввода.", 400);
  }

  if (IN_FLIGHT_KEYS.has(keyHash)) {
    throw new LicenseKeyError("Этот ключ сейчас активируется. Подождите пару секунд.", 409);
  }

  if (options?.skipFirestore && isRedeemedLocally(keyHash)) {
    throw new LicenseKeyError("Этот ключ уже был использован.", 409);
  }

  if (!options?.skipFirestore && isRedeemedLocally(keyHash)) {
    const localRec = readLocalRedeemedStore()[keyHash];
    const remoteRec = await fetchRedeemedKeyRecord(authed, keyHash);
    const owner = remoteRec?.redeemedBy || localRec?.redeemedBy;
    if (!owner || owner !== authed.id) {
      throw new LicenseKeyError("Этот ключ уже был использован.", 409);
    }
  }

  IN_FLIGHT_KEYS.add(keyHash);
  const now = Date.now();
  const redeemedAtIso = new Date(now).toISOString();

  try {
    let recovered = false;
    let recoveredStartedAtMs = now;

    if (!options?.skipFirestore) {
      const claim = await claimKeyAtomicallyInFirestore(authed, keyHash, redeemedAtIso);
      if (claim.alreadyOwnedBySelf) {
        const origMs = claim.originalRedeemedAt ? Date.parse(claim.originalRedeemedAt) : now;
        const validOrigMs = Number.isFinite(origMs) && origMs > 0 ? origMs : now;
        if (validOrigMs + PRO_DURATION_MS <= now) {
          throw new LicenseKeyError("Срок действия этого ключа (30 дней) уже истёк.", 409);
        }
        recovered = true;
        recoveredStartedAtMs = validOrigMs;
      }
    } else if (isRedeemedLocally(keyHash)) {
      throw new LicenseKeyError("Этот ключ уже был использован.", 409);
    }

    const keyTag = `key_${keyHash.slice(0, 12)}`;
    const profileRes = options?.skipFirestore
      ? ({ status: "not_found" } as const)
      : await fetchUserProfileDocWithStatus(authed);
    const profile = profileRes.status === "ok" ? profileRes.fields : null;
    const existingProof =
      verifySubscriptionProof(profile?.subscription_proof || profile?.subscriptionProof, authed.id) ||
      verifySubscriptionProof(options?.fallbackProof, authed.id);

    let startedAtMs: number;
    let expiresAtMs: number;

    if (recovered) {
      if (existingProof && existingProof.expiresAt > now && existingProof.txnId === keyTag) {
        startedAtMs = existingProof.startedAt;
        expiresAtMs = existingProof.expiresAt;
      } else {
        startedAtMs = recoveredStartedAtMs;
        expiresAtMs = recoveredStartedAtMs + PRO_DURATION_MS;
      }
      markRedeemedLocally(keyHash, authed.id, new Date(recoveredStartedAtMs).toISOString());
    } else {
      markRedeemedLocally(keyHash, authed.id, redeemedAtIso);
      const baseStart =
        existingProof && existingProof.expiresAt > now ? existingProof.expiresAt : now;
      startedAtMs =
        existingProof && existingProof.expiresAt > now ? existingProof.startedAt : now;
      expiresAtMs = baseStart + PRO_DURATION_MS;
    }

    const proof = signSubscriptionProof({
      uid: authed.id,
      plan: "pro",
      txnId: keyTag,
      startedAt: startedAtMs,
      expiresAt: expiresAtMs,
    });

    const startedIso = new Date(startedAtMs).toISOString();
    const expiresIso = new Date(expiresAtMs).toISOString();

    if (!options?.skipFirestore) {
      await patchUserProfileFields(authed, {
        plan: "pro",
        subscription_status: "active",
        subscription_started_at: startedIso,
        subscription_expires_at: expiresIso,
        subscription_txn_id: keyTag,
        subscription_pending_txn_id: null,
        subscription_proof: proof,
        updated_at: new Date().toISOString(),
      });
    }

    TIER_CACHE.set(authed.id, {
      isPro: true,
      expiresAtMs,
      startedAtMs,
      txnId: keyTag,
      proof,
      checkedAt: Date.now(),
    });

    return {
      redeemed: true,
      ...(recovered ? { recovered: true } : {}),
      subscription: buildSubscriptionState({
        isPro: true,
        startedAt: startedIso,
        expiresAt: expiresIso,
        lastKeyId: keyTag,
        proof,
      }),
    };
  } finally {
    IN_FLIGHT_KEYS.delete(keyHash);
  }
}

/**
 * Fetches current subscription status for the authenticated user and automatically
 * expires lapsed subscriptions. Preserves active Pro via cache/signed proof during Firestore 429s.
 */
export async function getUserSubscriptionStatus(
  authed: AuthedUser,
  fallbackProofHeader?: string | null,
): Promise<SubscriptionState> {
  const now = Date.now();
  const profileRes = await fetchUserProfileDocWithStatus(authed);

  if (profileRes.status === "transient_error") {
    const cached = TIER_CACHE.get(authed.id);
    if (cached && cached.isPro && cached.expiresAtMs > now) {
      const startedMs = cached.startedAtMs || cached.expiresAtMs - PRO_DURATION_MS;
      const txnId = cached.txnId || "pro";
      const proof =
        cached.proof ||
        signSubscriptionProof({
          uid: authed.id,
          plan: "pro",
          txnId,
          startedAt: startedMs,
          expiresAt: cached.expiresAtMs,
        });
      return buildSubscriptionState({
        isPro: true,
        startedAt: new Date(startedMs).toISOString(),
        expiresAt: new Date(cached.expiresAtMs).toISOString(),
        lastKeyId: txnId,
        proof,
      });
    }
    const verifiedHeader = verifySubscriptionProof(fallbackProofHeader, authed.id);
    if (verifiedHeader && verifiedHeader.expiresAt > now) {
      const proof = signSubscriptionProof(verifiedHeader);
      TIER_CACHE.set(authed.id, {
        isPro: true,
        expiresAtMs: verifiedHeader.expiresAt,
        startedAtMs: verifiedHeader.startedAt,
        txnId: verifiedHeader.txnId,
        proof,
        checkedAt: now,
      });
      return buildSubscriptionState({
        isPro: true,
        startedAt: new Date(verifiedHeader.startedAt).toISOString(),
        expiresAt: new Date(verifiedHeader.expiresAt).toISOString(),
        lastKeyId: verifiedHeader.txnId,
        proof,
      });
    }
    throw new LicenseKeyError(
      "Облачная база временно перегружена (429). Повторная проверка выполнится автоматически.",
      503,
    );
  }

  const profile = profileRes.status === "ok" ? profileRes.fields : null;
  const profileProofToken = profile?.subscription_proof || profile?.subscriptionProof || null;
  const verifiedProfile = verifySubscriptionProof(profileProofToken, authed.id);
  const verifiedHeader = verifySubscriptionProof(fallbackProofHeader, authed.id);
  const verified =
    verifiedProfile && verifiedProfile.expiresAt > now
      ? verifiedProfile
      : verifiedHeader && verifiedHeader.expiresAt > now
        ? verifiedHeader
        : verifiedProfile || verifiedHeader;

  if (verified && verified.expiresAt > now) {
    const freshProof = signSubscriptionProof(verified);
    if (!verifiedProfile || profile?.plan !== "pro") {
      void patchUserProfileFields(authed, {
        plan: "pro",
        subscription_status: "active",
        subscription_started_at: new Date(verified.startedAt).toISOString(),
        subscription_expires_at: new Date(verified.expiresAt).toISOString(),
        subscription_txn_id: verified.txnId,
        subscription_pending_txn_id: null,
        subscription_proof: freshProof,
        updated_at: new Date().toISOString(),
      });
    }
    TIER_CACHE.set(authed.id, {
      isPro: true,
      expiresAtMs: verified.expiresAt,
      startedAtMs: verified.startedAt,
      txnId: verified.txnId,
      proof: freshProof,
      checkedAt: now,
    });
    return buildSubscriptionState({
      isPro: true,
      startedAt: new Date(verified.startedAt).toISOString(),
      expiresAt: new Date(verified.expiresAt).toISOString(),
      lastKeyId: verified.txnId,
      proof: freshProof,
    });
  }

  const wasExpired = Boolean(verified && verified.expiresAt <= now);
  if (profile?.plan === "pro" && wasExpired) {
    await patchUserProfileFields(authed, {
      plan: "free",
      subscription_status: "expired",
      updated_at: new Date().toISOString(),
    });
  }
  invalidateUserTierCache(authed.id);

  return buildSubscriptionState({
    isPro: false,
    startedAt: verified ? new Date(verified.startedAt).toISOString() : null,
    expiresAt: verified ? new Date(verified.expiresAt).toISOString() : null,
    lastKeyId: verified?.txnId ?? null,
    wasExpired,
  });
}
