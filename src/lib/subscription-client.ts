import { doc, db, setDoc } from "./firebase";
import { setUserProStatus } from "./prompt-limits";

export interface ClientSubscriptionState {
  plan: "free" | "pro";
  isPro: boolean;
  status: "active" | "expired" | "free";
  startedAt: string | null;
  expiresAt: string | null;
  daysLeft: number;
  lastKeyId: string | null;
  durationDays: number;
  proof?: string | null;
}

export const DEFAULT_FREE_SUBSCRIPTION: ClientSubscriptionState = {
  plan: "free",
  isPro: false,
  status: "free",
  startedAt: null,
  expiresAt: null,
  daysLeft: 0,
  lastKeyId: null,
  durationDays: 30,
  proof: null,
};

const REG_OFFER_SHOWN_PREFIX = "igseek:pro_reg_offer_shown:";
const SUB_CACHE_PREFIX = "igseek:sub_cache_v1:";

export function saveCachedSubscription(
  uid: string | null | undefined,
  state: ClientSubscriptionState | null | undefined,
): void {
  if (!uid || !state || typeof window === "undefined") return;
  try {
    if (state.isPro) {
      const expMs = state.expiresAt ? Date.parse(state.expiresAt) : 0;
      if (expMs > Date.now()) {
        window.localStorage.setItem(
          `${SUB_CACHE_PREFIX}${uid}`,
          JSON.stringify({
            subscription: state,
            cachedAt: Date.now(),
          }),
        );
        return;
      }
    }
    window.localStorage.removeItem(`${SUB_CACHE_PREFIX}${uid}`);
  } catch {
    // ignore storage errors
  }
}

export function readCachedSubscription(
  uid: string | null | undefined,
): ClientSubscriptionState | null {
  if (!uid || typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(`${SUB_CACHE_PREFIX}${uid}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { subscription?: ClientSubscriptionState };
    const sub = parsed?.subscription;
    if (!sub || !sub.isPro) return null;
    const expMs = sub.expiresAt ? Date.parse(sub.expiresAt) : 0;
    if (!expMs || expMs <= Date.now()) {
      window.localStorage.removeItem(`${SUB_CACHE_PREFIX}${uid}`);
      return null;
    }
    const daysLeft = Math.max(1, Math.ceil((expMs - Date.now()) / (24 * 60 * 60 * 1000)));
    return { ...sub, plan: "pro", isPro: true, status: "active", daysLeft };
  } catch {
    return null;
  }
}

export function getStoredSubscriptionProof(uid: string | null | undefined): string | null {
  const cached = readCachedSubscription(uid);
  const proof = cached?.proof;
  return typeof proof === "string" && proof.includes(".") ? proof : null;
}

export function hasSeenRegistrationProOffer(uid: string | null | undefined): boolean {
  if (!uid || typeof window === "undefined") return true;
  try {
    return window.localStorage.getItem(`${REG_OFFER_SHOWN_PREFIX}${uid}`) === "1";
  } catch {
    return false;
  }
}

export function markRegistrationProOfferSeen(uid: string | null | undefined): void {
  if (!uid || typeof window === "undefined") return;
  try {
    window.localStorage.setItem(`${REG_OFFER_SHOWN_PREFIX}${uid}`, "1");
  } catch {
    // ignore storage errors
  }
}

async function syncSubscriptionProofToProfileFallback(
  uid: string,
  sub: ClientSubscriptionState,
): Promise<void> {
  if (!uid || uid.startsWith("local_") || !sub.isPro || !sub.proof) return;
  try {
    await setDoc(
      doc(db, "profiles", uid),
      {
        plan: "pro",
        subscription_status: "active",
        ...(sub.startedAt ? { subscription_started_at: sub.startedAt } : {}),
        ...(sub.expiresAt ? { subscription_expires_at: sub.expiresAt } : {}),
        ...(sub.lastKeyId ? { subscription_txn_id: sub.lastKeyId } : {}),
        subscription_pending_txn_id: null,
        subscription_proof: sub.proof,
        updated_at: new Date().toISOString(),
      },
      { merge: true },
    );
  } catch {
    // Non-fatal; /api/subscription self-heals on next check with X-IGseek-Sub-Proof
  }
}

export async function fetchSubscriptionStatus(
  token: string,
  uid?: string | null,
): Promise<ClientSubscriptionState> {
  const cachedProof = getStoredSubscriptionProof(uid);
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (cachedProof) headers["X-IGseek-Sub-Proof"] = cachedProof;

  const res = await fetch("/api/subscription", {
    method: "GET",
    headers,
  });
  if (!res.ok) {
    throw new Error(`Subscription status error (${res.status})`);
  }
  const data = (await res.json()) as ClientSubscriptionState;
  if (uid) {
    setUserProStatus(uid, Boolean(data.isPro));
    saveCachedSubscription(uid, data);
  }
  return data;
}

export async function redeemLicenseKey(
  token: string,
  key: string,
  uid?: string | null,
): Promise<{
  redeemed: boolean;
  recovered?: boolean;
  profileSynced?: boolean;
  subscription: ClientSubscriptionState;
}> {
  const cachedProof = getStoredSubscriptionProof(uid);
  const res = await fetch("/api/subscription", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...(cachedProof ? { "X-IGseek-Sub-Proof": cachedProof } : {}),
    },
    body: JSON.stringify({
      action: "redeem",
      key: key.trim(),
    }),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) {
    throw new Error(data.error || `Не удалось активировать ключ (${res.status})`);
  }
  const sub = (data.subscription || DEFAULT_FREE_SUBSCRIPTION) as ClientSubscriptionState;
  if (uid) {
    setUserProStatus(uid, Boolean(sub.isPro));
    saveCachedSubscription(uid, sub);
    if (data.profileSynced === false && sub.isPro) {
      void syncSubscriptionProofToProfileFallback(uid, sub);
    }
  }
  if (typeof window !== "undefined") {
    try {
      window.dispatchEvent(new CustomEvent("igseek:subscription-updated", { detail: sub }));
    } catch {}
  }
  return {
    redeemed: Boolean(data.redeemed),
    recovered: Boolean(data.recovered),
    profileSynced: data.profileSynced !== false,
    subscription: sub,
  };
}
