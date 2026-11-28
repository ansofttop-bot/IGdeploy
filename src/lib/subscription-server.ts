import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import firebaseConfig from "../../firebase-applet-config.json";
import { getPostgresPool, isPostgresConfigured } from "../db/postgres";
import { getWritableDataDir } from "./server-data-dir";
import type { AuthedUser } from "./memory-server";
import {
  getLicenseKeyDurationDays,
  hashLicenseKey,
  isKnownLicenseKeyHash,
  isValidLicenseKeyFormat,
  normalizeLicenseKey,
} from "./license-keys";

export const PRO_DURATION_DAYS = 30;
export const PRO_DURATION_MS = PRO_DURATION_DAYS * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const LIFETIME_DURATION_DAYS = 36500;
const LIFETIME_DISPLAY_DAYS = 9999;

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
  durationDays?: number;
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
  {
    isPro: boolean;
    expiresAtMs: number;
    startedAtMs?: number;
    durationDays?: number;
    txnId?: string;
    proof?: string;
    checkedAt: number;
  }
>();
const TIER_CACHE_TTL_MS = 120_000;
const SELF_HEAL_COOLDOWN = new Map<string, number>();
const SELF_HEAL_COOLDOWN_MS = 15 * 60 * 1000;

// In-memory lock set + failed-attempt sliding window limiter (10 failures / 15 min)
const IN_MEMORY_REDEEMED = new Set<string>();
const IN_FLIGHT_KEYS = new Set<string>();
const FAILED_ATTEMPTS = new Map<string, number[]>();
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const RATE_LIMIT_MAX_FAILURES = 10;

let pgTablesInitPromise: Promise<void> | null = null;

async function ensurePostgresSubTables(): Promise<boolean> {
  if (!isPostgresConfigured()) return false;
  if (!pgTablesInitPromise) {
    pgTablesInitPromise = (async () => {
      const pool = getPostgresPool();
      await pool.query(`
        CREATE TABLE IF NOT EXISTS igseek_redeemed_keys (
          key_hash TEXT PRIMARY KEY,
          redeemed_by TEXT NOT NULL,
          redeemed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          duration_days INTEGER NOT NULL DEFAULT 30
        );
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS igseek_user_subscriptions (
          user_id TEXT PRIMARY KEY,
          plan TEXT NOT NULL DEFAULT 'free',
          status TEXT NOT NULL DEFAULT 'free',
          started_at TIMESTAMPTZ,
          expires_at TIMESTAMPTZ,
          txn_id TEXT,
          duration_days INTEGER NOT NULL DEFAULT 30,
          proof TEXT,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
    })().catch((err) => {
      pgTablesInitPromise = null;
      throw err;
    });
  }
  try {
    await pgTablesInitPromise;
    return true;
  } catch (err) {
    console.warn("[subscription-pg] Schema init skipped:", err);
    return false;
  }
}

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

function resolveDurationDays(
  startedAtIso: string | null,
  expiresAtIso: string | null,
  explicitDays?: number | null,
): number {
  if (explicitDays && Number.isFinite(explicitDays) && explicitDays >= 1) {
    return Math.round(explicitDays);
  }
  if (startedAtIso && expiresAtIso) {
    const diffMs = Date.parse(expiresAtIso) - Date.parse(startedAtIso);
    if (Number.isFinite(diffMs)) {
      if (diffMs > 3650 * DAY_MS) return LIFETIME_DURATION_DAYS;
      if (diffMs >= 40 * DAY_MS) return 45;
    }
  }
  return PRO_DURATION_DAYS;
}

function isLifetimePayload(payload: Pick<SignedProofPayload, "txnId" | "durationDays" | "expiresAt">, now = Date.now()): boolean {
  return (
    payload.txnId === "pro_lifetime" ||
    (typeof payload.durationDays === "number" && payload.durationDays >= LIFETIME_DURATION_DAYS) ||
    payload.expiresAt - now > 3650 * DAY_MS
  );
}

export function extractProfileFallbackSubscription(
  uid: string,
  profile: Record<string, any> | null | undefined,
  now = Date.now(),
): { active: SignedProofPayload | null; expired: SignedProofPayload | null; isLifetime: boolean } {
  if (!profile) return { active: null, expired: null, isLifetime: false };

  const lifetime = profile.pro_lifetime === true || profile.proLifetime === true;
  const rawPlan = String(profile.plan || "").trim().toLowerCase();
  const rawStatus = String(
    profile.subscription_status ?? profile.subscriptionStatus ?? "",
  )
    .trim()
    .toLowerCase();
  const rawStarted = profile.subscription_started_at ?? profile.subscriptionStartedAt ?? null;
  const rawExpires = profile.subscription_expires_at ?? profile.subscriptionExpiresAt ?? null;
  const rawTxnId = String(
    profile.subscription_txn_id ?? profile.subscriptionTxnId ?? "",
  ).trim();

  const parsedStarted = rawStarted ? Date.parse(String(rawStarted)) : NaN;
  const startedAt = Number.isFinite(parsedStarted) && parsedStarted > 0 ? parsedStarted : now;
  const parsedExpires = rawExpires ? Date.parse(String(rawExpires)) : NaN;

  if (lifetime) {
    const expiresAt =
      Number.isFinite(parsedExpires) && parsedExpires > now + 3650 * DAY_MS
        ? parsedExpires
        : now + LIFETIME_DURATION_DAYS * DAY_MS;
    return {
      active: {
        uid,
        plan: "pro",
        txnId: rawTxnId || "pro_lifetime",
        startedAt,
        expiresAt,
        durationDays: LIFETIME_DURATION_DAYS,
      },
      expired: null,
      isLifetime: true,
    };
  }

  if (rawPlan === "pro") {
    if (Number.isFinite(parsedExpires) && parsedExpires > 0) {
      const durationDays = resolveDurationDays(
        rawStarted ? String(rawStarted) : null,
        String(rawExpires),
        null,
      );
      const payload: SignedProofPayload = {
        uid,
        plan: "pro",
        txnId: rawTxnId || "pro_account",
        startedAt: Math.min(startedAt, parsedExpires - DAY_MS),
        expiresAt: parsedExpires,
        durationDays,
      };
      if (parsedExpires > now) {
        return { active: payload, expired: null, isLifetime: false };
      }
      return { active: null, expired: payload, isLifetime: false };
    }

    if (rawStatus === "active" || rawTxnId.length > 0) {
      const baseStart = Number.isFinite(parsedStarted) && parsedStarted > 0 ? parsedStarted : now;
      const expiresAt = baseStart + PRO_DURATION_MS;
      const payload: SignedProofPayload = {
        uid,
        plan: "pro",
        txnId: rawTxnId || "pro_account",
        startedAt: baseStart,
        expiresAt,
        durationDays: PRO_DURATION_DAYS,
      };
      if (expiresAt > now) {
        return { active: payload, expired: null, isLifetime: false };
      }
      return { active: null, expired: payload, isLifetime: false };
    }
  }

  return { active: null, expired: null, isLifetime: false };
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
    // Non-fatal on read-only serverless FS; Postgres / Firestore remains authoritative.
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

function markRedeemedLocally(
  keyHash: string,
  uid: string,
  redeemedAt: string,
  durationDays = PRO_DURATION_DAYS,
): void {
  IN_MEMORY_REDEEMED.add(keyHash);
  const store = readLocalRedeemedStore();
  store[keyHash] = {
    redeemedBy: uid,
    redeemedAt,
    durationDays,
  };
  writeLocalRedeemedStore(store);
}

function findActiveLocalSubscriptionForUser(uid: string, now = Date.now()): SignedProofPayload | null {
  const store = readLocalRedeemedStore();
  let best: SignedProofPayload | null = null;
  for (const [keyHash, rec] of Object.entries(store)) {
    if (!rec || rec.redeemedBy !== uid) continue;
    const startedMs = Date.parse(rec.redeemedAt);
    const days = rec.durationDays || getLicenseKeyDurationDays(keyHash);
    if (!Number.isFinite(startedMs) || startedMs <= 0) continue;
    const expiresMs = startedMs + days * DAY_MS;
    if (expiresMs <= now) continue;
    if (!best || expiresMs > best.expiresAt) {
      best = {
        uid,
        plan: "pro",
        txnId: `key_${keyHash.slice(0, 12)}`,
        startedAt: startedMs,
        expiresAt: expiresMs,
        durationDays: days,
      };
    }
  }
  return best;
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
    const backoffMs = 200 * Math.pow(2, i) + Math.floor(Math.random() * 110);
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
      4,
    );
    return res.ok;
  } catch {
    return false;
  }
}

function buildProProfilePatchFields(
  verified: SignedProofPayload,
  proof: string,
  now = Date.now(),
  preserveLifetime = false,
): Record<string, unknown> {
  const lifetime = preserveLifetime || isLifetimePayload(verified, now);
  return {
    plan: "pro",
    ...(lifetime ? { pro_lifetime: true, proLifetime: true } : {}),
    subscription_status: "active",
    subscription_started_at: new Date(verified.startedAt).toISOString(),
    subscription_expires_at: new Date(verified.expiresAt).toISOString(),
    subscription_txn_id: verified.txnId,
    subscription_pending_txn_id: null,
    subscription_proof: proof,
    updated_at: new Date(now).toISOString(),
  };
}

async function healUserProfileIfNeeded(
  authed: AuthedUser,
  verified: SignedProofPayload,
  proof: string,
  options?: { force?: boolean; preserveLifetime?: boolean },
): Promise<boolean> {
  const now = Date.now();
  const lastHeal = SELF_HEAL_COOLDOWN.get(authed.id) || 0;
  if (!options?.force && now - lastHeal < SELF_HEAL_COOLDOWN_MS) return false;
  const ok = await patchUserProfileFields(
    authed,
    buildProProfilePatchFields(verified, proof, now, Boolean(options?.preserveLifetime)),
  );
  if (ok) {
    SELF_HEAL_COOLDOWN.set(authed.id, now);
  }
  return ok;
}

function maybeBackgroundHealProfile(
  authed: AuthedUser,
  verified: SignedProofPayload,
  proof: string,
): void {
  void healUserProfileIfNeeded(authed, verified, proof);
}

async function fetchRedeemedKeyRecord(
  authed: AuthedUser,
  keyHash: string,
): Promise<{ record: LocalRedeemedRecord | null; transientError?: boolean }> {
  if (!authed.isJwt || !PROJECT_ID) return { record: null };
  try {
    const res = await fetchWithRetry(
      `${FIRESTORE_REST_BASE}/redeemed_keys/${encodeURIComponent(keyHash)}`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${authed.token}` },
      },
      3,
    );
    if (res.status === 404) return { record: null };
    if (!res.ok) return { record: null, transientError: isTransientHttpStatus(res.status) };
    const doc = (await res.json()) as { fields?: Record<string, any> };
    if (!doc.fields) return { record: null };
    const redeemedBy = String(decodeFirestoreField(doc.fields.redeemedBy) || "");
    const redeemedAt = String(decodeFirestoreField(doc.fields.redeemedAt) || "");
    const durationDays = Number(
      decodeFirestoreField(doc.fields.durationDays) || getLicenseKeyDurationDays(keyHash),
    );
    if (!redeemedBy) return { record: null };
    return { record: { redeemedBy, redeemedAt, durationDays } };
  } catch {
    return { record: null, transientError: true };
  }
}

/**
 * Atomically claims a license key in Firestore via create-only POST
 * (`/redeemed_keys?documentId={keyHash}`).
 */
async function claimKeyAtomicallyInFirestore(
  authed: AuthedUser,
  keyHash: string,
  redeemedAt: string,
  durationDays: number,
): Promise<{ alreadyOwnedBySelf: boolean; originalRedeemedAt?: string; durationDays: number }> {
  if (!authed.isJwt || !PROJECT_ID) return { alreadyOwnedBySelf: false, durationDays };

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
            durationDays: encodeFirestoreField(durationDays),
          },
        }),
      },
      4,
    );
  } catch {
    throw new LicenseKeyError(
      "Сервис облачной базы временно недоступен. Попробуйте через минуту — ключ не сгорел.",
      503,
    );
  }

  if (res.ok) return { alreadyOwnedBySelf: false, durationDays };

  if (res.status === 409 || res.status === 403) {
    const fetched = await fetchRedeemedKeyRecord(authed, keyHash);
    if (fetched.transientError) {
      throw new LicenseKeyError(
        "Облачная база перегружена запросами (429). Подождите 1 минуту и попробуйте снова — ваш ключ сохранён.",
        503,
      );
    }
    const existing = fetched.record;
    if (existing) {
      if (existing.redeemedBy === authed.id) {
        return {
          alreadyOwnedBySelf: true,
          originalRedeemedAt: existing.redeemedAt || redeemedAt,
          durationDays: existing.durationDays || durationDays,
        };
      }
      markRedeemedLocally(
        keyHash,
        existing.redeemedBy,
        existing.redeemedAt || redeemedAt,
        existing.durationDays || durationDays,
      );
      throw new LicenseKeyError("Этот ключ уже был использован другим аккаунтом.", 409);
    }
    if (res.status === 409) {
      markRedeemedLocally(keyHash, "already_used", redeemedAt, durationDays);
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

// ---------- PostgreSQL durable store (when POSTGRES_URL / DATABASE_URL is configured) ----------
async function pgGetUserSubscription(uid: string): Promise<SignedProofPayload | null> {
  if (!(await ensurePostgresSubTables())) return null;
  try {
    const pool = getPostgresPool();
    const { rows } = await pool.query(
      `SELECT plan, status, started_at, expires_at, txn_id, duration_days, proof
       FROM igseek_user_subscriptions
       WHERE user_id = $1
       LIMIT 1`,
      [uid],
    );
    const row = rows[0];
    if (!row || !row.expires_at) return null;
    const verified = row.proof ? verifySubscriptionProof(String(row.proof), uid) : null;
    if (verified) return verified;
    const startedMs = row.started_at ? new Date(row.started_at).getTime() : Date.now();
    const expiresMs = new Date(row.expires_at).getTime();
    if (!Number.isFinite(expiresMs)) return null;
    return {
      uid,
      plan: "pro",
      txnId: String(row.txn_id || "pro"),
      startedAt: Number.isFinite(startedMs) ? startedMs : expiresMs - PRO_DURATION_MS,
      expiresAt: expiresMs,
      durationDays: Number(row.duration_days || PRO_DURATION_DAYS),
    };
  } catch (err) {
    console.warn("[subscription-pg] Read error:", err);
    return null;
  }
}

async function pgUpsertUserSubscription(payload: SignedProofPayload, proof: string): Promise<void> {
  if (!(await ensurePostgresSubTables())) return;
  try {
    const pool = getPostgresPool();
    const days = resolveDurationDays(
      new Date(payload.startedAt).toISOString(),
      new Date(payload.expiresAt).toISOString(),
      payload.durationDays,
    );
    await pool.query(
      `INSERT INTO igseek_user_subscriptions (
        user_id, plan, status, started_at, expires_at, txn_id, duration_days, proof, updated_at
      ) VALUES ($1, 'pro', 'active', $2, $3, $4, $5, $6, NOW())
      ON CONFLICT (user_id) DO UPDATE SET
        plan = EXCLUDED.plan,
        status = EXCLUDED.status,
        started_at = EXCLUDED.started_at,
        expires_at = EXCLUDED.expires_at,
        txn_id = EXCLUDED.txn_id,
        duration_days = EXCLUDED.duration_days,
        proof = EXCLUDED.proof,
        updated_at = NOW()`,
      [
        payload.uid,
        new Date(payload.startedAt).toISOString(),
        new Date(payload.expiresAt).toISOString(),
        payload.txnId,
        days,
        proof,
      ],
    );
  } catch (err) {
    console.warn("[subscription-pg] Upsert error:", err);
  }
}

async function pgClaimAndActivateKey(params: {
  uid: string;
  keyHash: string;
  redeemedAtIso: string;
  durationDays: number;
  now: number;
  fallbackProofPayload?: SignedProofPayload | null;
}): Promise<{
  recovered: boolean;
  startedAtMs: number;
  expiresAtMs: number;
  durationDays: number;
  txnId: string;
  proof: string;
} | null> {
  if (!(await ensurePostgresSubTables())) return null;
  const pool = getPostgresPool();
  const client = await pool.connect();
  const keyTag = `key_${params.keyHash.slice(0, 12)}`;
  try {
    await client.query("BEGIN");
    const ins = await client.query(
      `INSERT INTO igseek_redeemed_keys (key_hash, redeemed_by, redeemed_at, duration_days)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (key_hash) DO NOTHING
       RETURNING key_hash`,
      [params.keyHash, params.uid, params.redeemedAtIso, params.durationDays],
    );

    let recovered = false;
    let recoveredStartedAtMs = params.now;
    let effectiveDays = params.durationDays;

    if (ins.rowCount === 0) {
      const existingKeyRes = await client.query(
        `SELECT redeemed_by, redeemed_at, duration_days
         FROM igseek_redeemed_keys
         WHERE key_hash = $1
         LIMIT 1`,
        [params.keyHash],
      );
      const existingKey = existingKeyRes.rows[0];
      if (!existingKey || existingKey.redeemed_by !== params.uid) {
        await client.query("ROLLBACK");
        if (existingKey?.redeemed_by) {
          markRedeemedLocally(
            params.keyHash,
            String(existingKey.redeemed_by),
            existingKey.redeemed_at ? new Date(existingKey.redeemed_at).toISOString() : params.redeemedAtIso,
            Number(existingKey.duration_days || params.durationDays),
          );
        }
        throw new LicenseKeyError("Этот ключ уже был использован другим аккаунтом.", 409);
      }
      effectiveDays = Number(existingKey.duration_days || params.durationDays);
      const origMs = existingKey.redeemed_at ? new Date(existingKey.redeemed_at).getTime() : params.now;
      const validOrigMs = Number.isFinite(origMs) && origMs > 0 ? origMs : params.now;
      if (validOrigMs + effectiveDays * DAY_MS <= params.now) {
        await client.query("ROLLBACK");
        throw new LicenseKeyError(`Срок действия этого ключа (${effectiveDays} дней) уже истёк.`, 409);
      }
      recovered = true;
      recoveredStartedAtMs = validOrigMs;
    }

    const subRes = await client.query(
      `SELECT started_at, expires_at, txn_id, duration_days, proof
       FROM igseek_user_subscriptions
       WHERE user_id = $1
       FOR UPDATE`,
      [params.uid],
    );
    const currentSub = subRes.rows[0];
    const currentStartedMs = currentSub?.started_at ? new Date(currentSub.started_at).getTime() : 0;
    const currentExpiresMs = currentSub?.expires_at ? new Date(currentSub.expires_at).getTime() : 0;
    const fallbackExp = params.fallbackProofPayload?.expiresAt || 0;
    const activeExp = Math.max(
      Number.isFinite(currentExpiresMs) ? currentExpiresMs : 0,
      fallbackExp,
    );
    const activeStart =
      currentExpiresMs >= fallbackExp && Number.isFinite(currentStartedMs) && currentStartedMs > 0
        ? currentStartedMs
        : params.fallbackProofPayload?.startedAt || params.now;

    let startedAtMs: number;
    let expiresAtMs: number;
    if (recovered) {
      if (currentExpiresMs > params.now && currentSub?.txn_id === keyTag) {
        startedAtMs = Number.isFinite(currentStartedMs) && currentStartedMs > 0 ? currentStartedMs : recoveredStartedAtMs;
        expiresAtMs = currentExpiresMs;
      } else {
        startedAtMs = recoveredStartedAtMs;
        expiresAtMs = recoveredStartedAtMs + effectiveDays * DAY_MS;
      }
    } else {
      const baseStart = activeExp > params.now ? activeExp : params.now;
      startedAtMs = activeExp > params.now ? activeStart : params.now;
      expiresAtMs = baseStart + effectiveDays * DAY_MS;
    }

    const payload: SignedProofPayload = {
      uid: params.uid,
      plan: "pro",
      txnId: keyTag,
      startedAt: startedAtMs,
      expiresAt: expiresAtMs,
      durationDays: effectiveDays,
    };
    const proof = signSubscriptionProof(payload);

    await client.query(
      `INSERT INTO igseek_user_subscriptions (
        user_id, plan, status, started_at, expires_at, txn_id, duration_days, proof, updated_at
      ) VALUES ($1, 'pro', 'active', $2, $3, $4, $5, $6, NOW())
      ON CONFLICT (user_id) DO UPDATE SET
        plan = EXCLUDED.plan,
        status = EXCLUDED.status,
        started_at = EXCLUDED.started_at,
        expires_at = EXCLUDED.expires_at,
        txn_id = EXCLUDED.txn_id,
        duration_days = EXCLUDED.duration_days,
        proof = EXCLUDED.proof,
        updated_at = NOW()`,
      [
        params.uid,
        new Date(startedAtMs).toISOString(),
        new Date(expiresAtMs).toISOString(),
        keyTag,
        effectiveDays,
        proof,
      ],
    );

    await client.query("COMMIT");
    return {
      recovered,
      startedAtMs,
      expiresAtMs,
      durationDays: effectiveDays,
      txnId: keyTag,
      proof,
    };
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // ignore rollback errors
    }
    if (err instanceof LicenseKeyError) throw err;
    console.warn("[subscription-pg] Claim error, falling back to Firestore:", err);
    return null;
  } finally {
    client.release();
  }
}

function buildSubscriptionState(params: {
  isPro: boolean;
  startedAt: string | null;
  expiresAt: string | null;
  lastKeyId: string | null;
  durationDays?: number | null;
  wasExpired?: boolean;
  proof?: string;
}): SubscriptionState {
  const now = Date.now();
  const expMs = params.expiresAt ? Date.parse(params.expiresAt) : 0;
  const resolvedDuration = resolveDurationDays(
    params.startedAt,
    params.expiresAt,
    params.durationDays,
  );
  const lifetime =
    params.isPro &&
    (params.lastKeyId === "pro_lifetime" ||
      resolvedDuration >= LIFETIME_DURATION_DAYS ||
      expMs - now > 3650 * DAY_MS);
  const daysLeft = !params.isPro
    ? 0
    : lifetime
      ? LIFETIME_DISPLAY_DAYS
      : expMs > now
        ? Math.max(1, Math.ceil((expMs - now) / DAY_MS))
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
    durationDays: resolvedDuration,
    ...(params.proof ? { proof: params.proof } : {}),
  };
}

export function invalidateUserTierCache(uid: string): void {
  TIER_CACHE.delete(uid);
}

/**
 * Authoritatively checks whether an authenticated user currently has an active Pro subscription.
 * Fast-paths verified HMAC `X-IGseek-Sub-Proof` and Postgres without burning Firestore quota on every chat turn.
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

  const now = Date.now();
  const cached = TIER_CACHE.get(authed.id);
  if (cached && now - cached.checkedAt < TIER_CACHE_TTL_MS) {
    const active = cached.isPro && cached.expiresAtMs > now;
    return {
      tier: active ? "pro" : "free",
      isPro: active,
      expiresAt: active ? new Date(cached.expiresAtMs).toISOString() : null,
    };
  }

  // Zero-Firestore fast path: cryptographically signed proof already sent by Web/Android
  const verifiedHeader = verifySubscriptionProof(fallbackProofHeader, authed.id);
  if (verifiedHeader && verifiedHeader.expiresAt > now) {
    const freshProof = signSubscriptionProof(verifiedHeader);
    TIER_CACHE.set(authed.id, {
      isPro: true,
      expiresAtMs: verifiedHeader.expiresAt,
      startedAtMs: verifiedHeader.startedAt,
      durationDays: verifiedHeader.durationDays,
      txnId: verifiedHeader.txnId,
      proof: freshProof,
      checkedAt: now,
    });
    maybeBackgroundHealProfile(authed, verifiedHeader, freshProof);
    return {
      tier: "pro",
      isPro: true,
      expiresAt: new Date(verifiedHeader.expiresAt).toISOString(),
    };
  }

  // Durable PostgreSQL check (immune to Firestore 429)
  const pgSub = await pgGetUserSubscription(authed.id);
  if (pgSub && pgSub.expiresAt > now) {
    const freshProof = signSubscriptionProof(pgSub);
    TIER_CACHE.set(authed.id, {
      isPro: true,
      expiresAtMs: pgSub.expiresAt,
      startedAtMs: pgSub.startedAt,
      durationDays: pgSub.durationDays,
      txnId: pgSub.txnId,
      proof: freshProof,
      checkedAt: now,
    });
    maybeBackgroundHealProfile(authed, pgSub, freshProof);
    return {
      tier: "pro",
      isPro: true,
      expiresAt: new Date(pgSub.expiresAt).toISOString(),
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
    const localSub = findActiveLocalSubscriptionForUser(authed.id, now);
    if (localSub) {
      return {
        tier: "pro",
        isPro: true,
        expiresAt: new Date(localSub.expiresAt).toISOString(),
      };
    }
    return { tier: "free", isPro: false, expiresAt: null };
  }

  const profile = profileRes.status === "ok" ? profileRes.fields : null;
  const profileProofToken = profile?.subscription_proof || profile?.subscriptionProof || null;
  const verifiedProfile = verifySubscriptionProof(profileProofToken, authed.id);
  const profileFallback = extractProfileFallbackSubscription(authed.id, profile, now);
  const bestVerified =
    profileFallback.isLifetime && profileFallback.active
      ? profileFallback.active
      : verifiedProfile && verifiedProfile.expiresAt > now
        ? verifiedProfile
        : profileFallback.active && profileFallback.active.expiresAt > now
          ? profileFallback.active
          : verifiedProfile || verifiedHeader || profileFallback.expired;

  if (bestVerified && bestVerified.expiresAt > now) {
    const freshProof = signSubscriptionProof(bestVerified);
    void pgUpsertUserSubscription(bestVerified, freshProof);
    if (!verifiedProfile || profile?.plan !== "pro" || profileProofToken !== freshProof) {
      maybeBackgroundHealProfile(authed, bestVerified, freshProof);
    }
    TIER_CACHE.set(authed.id, {
      isPro: true,
      expiresAtMs: bestVerified.expiresAt,
      startedAtMs: bestVerified.startedAt,
      durationDays: bestVerified.durationDays,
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

  if (profile?.plan === "pro" && !profileFallback.isLifetime && bestVerified && bestVerified.expiresAt <= now) {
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
 * Redeems a single-use IGseek Pro license key for 30 or 45 days (or extends active Pro)
 * and permanently burns the key so it can never be reused.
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
  profileSynced: boolean;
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

  const defaultDurationDays = getLicenseKeyDurationDays(keyHash);

  if (IN_FLIGHT_KEYS.has(keyHash)) {
    throw new LicenseKeyError("Этот ключ сейчас активируется. Подождите пару секунд.", 409);
  }

  if (options?.skipFirestore && isRedeemedLocally(keyHash)) {
    throw new LicenseKeyError("Этот ключ уже был использован.", 409);
  }

  if (!options?.skipFirestore && isRedeemedLocally(keyHash)) {
    const localRec = readLocalRedeemedStore()[keyHash];
    const remoteFetched = await fetchRedeemedKeyRecord(authed, keyHash);
    if (remoteFetched.transientError) {
      throw new LicenseKeyError(
        "Облачная база перегружена запросами (429). Подождите 1 минуту и попробуйте снова — ваш ключ сохранён.",
        503,
      );
    }
    const owner = remoteFetched.record?.redeemedBy || localRec?.redeemedBy;
    if (!owner || owner !== authed.id) {
      throw new LicenseKeyError("Этот ключ уже был использован.", 409);
    }
  }

  IN_FLIGHT_KEYS.add(keyHash);
  const now = Date.now();
  const redeemedAtIso = new Date(now).toISOString();

  try {
    const verifiedFallbackProof = verifySubscriptionProof(options?.fallbackProof, authed.id);

    // Path 1: Postgres is configured (reliable atomic lock & cross-device sync immune to Firestore 429)
    if (!options?.skipFirestore && isPostgresConfigured()) {
      const existingFsFetched = await fetchRedeemedKeyRecord(authed, keyHash);
      const existingFs = existingFsFetched.record;
      if (existingFs && existingFs.redeemedBy !== authed.id) {
        markRedeemedLocally(
          keyHash,
          existingFs.redeemedBy,
          existingFs.redeemedAt || redeemedAtIso,
          existingFs.durationDays || defaultDurationDays,
        );
        throw new LicenseKeyError("Этот ключ уже был использован другим аккаунтом.", 409);
      }

      const pgRes = await pgClaimAndActivateKey({
        uid: authed.id,
        keyHash,
        redeemedAtIso,
        durationDays: defaultDurationDays,
        now,
        fallbackProofPayload: verifiedFallbackProof,
      });

      if (pgRes) {
        markRedeemedLocally(keyHash, authed.id, redeemedAtIso, pgRes.durationDays);
        const startedIso = new Date(pgRes.startedAtMs).toISOString();
        const expiresIso = new Date(pgRes.expiresAtMs).toISOString();

        // Best-effort Firestore mirror so mobile & Firebase console stay updated when quota allows
        await Promise.allSettled([
          claimKeyAtomicallyInFirestore(authed, keyHash, redeemedAtIso, pgRes.durationDays).catch(() => null),
        ]);
        const profileSynced = await patchUserProfileFields(authed, {
          plan: "pro",
          subscription_status: "active",
          subscription_started_at: startedIso,
          subscription_expires_at: expiresIso,
          subscription_txn_id: pgRes.txnId,
          subscription_pending_txn_id: null,
          subscription_proof: pgRes.proof,
          updated_at: new Date().toISOString(),
        });
        if (!profileSynced) SELF_HEAL_COOLDOWN.delete(authed.id);

        TIER_CACHE.set(authed.id, {
          isPro: true,
          expiresAtMs: pgRes.expiresAtMs,
          startedAtMs: pgRes.startedAtMs,
          durationDays: pgRes.durationDays,
          txnId: pgRes.txnId,
          proof: pgRes.proof,
          checkedAt: Date.now(),
        });

        return {
          redeemed: true,
          ...(pgRes.recovered ? { recovered: true } : {}),
          profileSynced,
          subscription: buildSubscriptionState({
            isPro: true,
            startedAt: startedIso,
            expiresAt: expiresIso,
            lastKeyId: pgRes.txnId,
            durationDays: pgRes.durationDays,
            proof: pgRes.proof,
          }),
        };
      }
    }

    // Path 2: Firestore / Local store
    let recovered = false;
    let recoveredStartedAtMs = now;
    let effectiveDurationDays = defaultDurationDays;

    if (!options?.skipFirestore) {
      const claim = await claimKeyAtomicallyInFirestore(
        authed,
        keyHash,
        redeemedAtIso,
        defaultDurationDays,
      );
      effectiveDurationDays = claim.durationDays || defaultDurationDays;
      if (claim.alreadyOwnedBySelf) {
        const origMs = claim.originalRedeemedAt ? Date.parse(claim.originalRedeemedAt) : now;
        const validOrigMs = Number.isFinite(origMs) && origMs > 0 ? origMs : now;
        if (validOrigMs + effectiveDurationDays * DAY_MS <= now) {
          throw new LicenseKeyError(
            `Срок действия этого ключа (${effectiveDurationDays} дней) уже истёк.`,
            409,
          );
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
      verifiedFallbackProof;

    let startedAtMs: number;
    let expiresAtMs: number;

    if (recovered) {
      if (existingProof && existingProof.expiresAt > now && existingProof.txnId === keyTag) {
        startedAtMs = existingProof.startedAt;
        expiresAtMs = existingProof.expiresAt;
      } else {
        startedAtMs = recoveredStartedAtMs;
        expiresAtMs = recoveredStartedAtMs + effectiveDurationDays * DAY_MS;
      }
      markRedeemedLocally(
        keyHash,
        authed.id,
        new Date(recoveredStartedAtMs).toISOString(),
        effectiveDurationDays,
      );
    } else {
      markRedeemedLocally(keyHash, authed.id, redeemedAtIso, effectiveDurationDays);
      const baseStart =
        existingProof && existingProof.expiresAt > now ? existingProof.expiresAt : now;
      startedAtMs =
        existingProof && existingProof.expiresAt > now ? existingProof.startedAt : now;
      expiresAtMs = baseStart + effectiveDurationDays * DAY_MS;
    }

    const proofPayload: SignedProofPayload = {
      uid: authed.id,
      plan: "pro",
      txnId: keyTag,
      startedAt: startedAtMs,
      expiresAt: expiresAtMs,
      durationDays: effectiveDurationDays,
    };
    const proof = signSubscriptionProof(proofPayload);

    const startedIso = new Date(startedAtMs).toISOString();
    const expiresIso = new Date(expiresAtMs).toISOString();

    let profileSynced = true;
    if (!options?.skipFirestore) {
      profileSynced = await patchUserProfileFields(authed, {
        plan: "pro",
        subscription_status: "active",
        subscription_started_at: startedIso,
        subscription_expires_at: expiresIso,
        subscription_txn_id: keyTag,
        subscription_pending_txn_id: null,
        subscription_proof: proof,
        updated_at: new Date().toISOString(),
      });
      if (!profileSynced) SELF_HEAL_COOLDOWN.delete(authed.id);
    }

    TIER_CACHE.set(authed.id, {
      isPro: true,
      expiresAtMs,
      startedAtMs,
      durationDays: effectiveDurationDays,
      txnId: keyTag,
      proof,
      checkedAt: Date.now(),
    });

    return {
      redeemed: true,
      ...(recovered ? { recovered: true } : {}),
      profileSynced,
      subscription: buildSubscriptionState({
        isPro: true,
        startedAt: startedIso,
        expiresAt: expiresIso,
        lastKeyId: keyTag,
        durationDays: effectiveDurationDays,
        proof,
      }),
    };
  } finally {
    IN_FLIGHT_KEYS.delete(keyHash);
  }
}

/**
 * Fetches current subscription status for the authenticated user, self-heals
 * cross-device Firestore profile state, and survives Firestore 429 outages.
 */
export async function getUserSubscriptionStatus(
  authed: AuthedUser,
  fallbackProofHeader?: string | null,
): Promise<SubscriptionState> {
  const now = Date.now();
  const verifiedHeader = verifySubscriptionProof(fallbackProofHeader, authed.id);

  // 1. Check durable PostgreSQL subscription record first if configured
  const pgSub = await pgGetUserSubscription(authed.id);
  if (pgSub && pgSub.expiresAt > now) {
    const freshProof = signSubscriptionProof(pgSub);
    TIER_CACHE.set(authed.id, {
      isPro: true,
      expiresAtMs: pgSub.expiresAt,
      startedAtMs: pgSub.startedAt,
      durationDays: pgSub.durationDays,
      txnId: pgSub.txnId,
      proof: freshProof,
      checkedAt: now,
    });
    // Await healing cleanly on serverless (cooldown-guarded) so Firestore profile mirrors Postgres
    await healUserProfileIfNeeded(authed, pgSub, freshProof);
    return buildSubscriptionState({
      isPro: true,
      startedAt: new Date(pgSub.startedAt).toISOString(),
      expiresAt: new Date(pgSub.expiresAt).toISOString(),
      lastKeyId: pgSub.txnId,
      durationDays: pgSub.durationDays,
      proof: freshProof,
    });
  }

  // 2. Check Firestore profile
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
          durationDays: cached.durationDays,
        });
      return buildSubscriptionState({
        isPro: true,
        startedAt: new Date(startedMs).toISOString(),
        expiresAt: new Date(cached.expiresAtMs).toISOString(),
        lastKeyId: txnId,
        durationDays: cached.durationDays,
        proof,
      });
    }
    if (verifiedHeader && verifiedHeader.expiresAt > now) {
      const proof = signSubscriptionProof(verifiedHeader);
      TIER_CACHE.set(authed.id, {
        isPro: true,
        expiresAtMs: verifiedHeader.expiresAt,
        startedAtMs: verifiedHeader.startedAt,
        durationDays: verifiedHeader.durationDays,
        txnId: verifiedHeader.txnId,
        proof,
        checkedAt: now,
      });
      return buildSubscriptionState({
        isPro: true,
        startedAt: new Date(verifiedHeader.startedAt).toISOString(),
        expiresAt: new Date(verifiedHeader.expiresAt).toISOString(),
        lastKeyId: verifiedHeader.txnId,
        durationDays: verifiedHeader.durationDays,
        proof,
      });
    }
    const localSub = findActiveLocalSubscriptionForUser(authed.id, now);
    if (localSub) {
      const proof = signSubscriptionProof(localSub);
      TIER_CACHE.set(authed.id, {
        isPro: true,
        expiresAtMs: localSub.expiresAt,
        startedAtMs: localSub.startedAt,
        durationDays: localSub.durationDays,
        txnId: localSub.txnId,
        proof,
        checkedAt: now,
      });
      return buildSubscriptionState({
        isPro: true,
        startedAt: new Date(localSub.startedAt).toISOString(),
        expiresAt: new Date(localSub.expiresAt).toISOString(),
        lastKeyId: localSub.txnId,
        durationDays: localSub.durationDays,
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
  const profileFallback = extractProfileFallbackSubscription(authed.id, profile, now);
  const localActive = findActiveLocalSubscriptionForUser(authed.id, now);
  const verified =
    profileFallback.isLifetime && profileFallback.active
      ? profileFallback.active
      : verifiedProfile && verifiedProfile.expiresAt > now
        ? verifiedProfile
        : profileFallback.active && profileFallback.active.expiresAt > now
          ? profileFallback.active
          : verifiedHeader && verifiedHeader.expiresAt > now
            ? verifiedHeader
            : localActive && localActive.expiresAt > now
              ? localActive
              : verifiedProfile || verifiedHeader || profileFallback.expired;

  if (verified && verified.expiresAt > now) {
    const freshProof = signSubscriptionProof(verified);
    await pgUpsertUserSubscription(verified, freshProof);
    // Synchronously heal Firestore profile before returning so Android/Web other devices sync cleanly
    if (!verifiedProfile || profile?.plan !== "pro" || profileProofToken !== freshProof) {
      await healUserProfileIfNeeded(authed, verified, freshProof, {
        force: true,
        preserveLifetime: profileFallback.isLifetime,
      });
    }
    TIER_CACHE.set(authed.id, {
      isPro: true,
      expiresAtMs: verified.expiresAt,
      startedAtMs: verified.startedAt,
      durationDays: verified.durationDays,
      txnId: verified.txnId,
      proof: freshProof,
      checkedAt: now,
    });
    return buildSubscriptionState({
      isPro: true,
      startedAt: new Date(verified.startedAt).toISOString(),
      expiresAt: new Date(verified.expiresAt).toISOString(),
      lastKeyId: verified.txnId,
      durationDays: verified.durationDays,
      proof: freshProof,
    });
  }

  const wasExpired = Boolean(verified && verified.expiresAt <= now);
  if (profile?.plan === "pro" && !profileFallback.isLifetime && wasExpired) {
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
    durationDays: verified?.durationDays,
    wasExpired,
  });
}
