import fs from "node:fs";
import path from "node:path";
import { getPostgresPool, isPostgresConfigured } from "../db/postgres";
import { getWritableDataDir } from "./server-data-dir";
import {
  isSupabaseRestConfigured,
  supabaseRestDelete,
  supabaseRestSelect,
  supabaseRestUpsert,
} from "./supabase-rest";

export const ALLOWED_SYNC_COLLECTIONS = new Set([
  "profiles",
  "chats",
  "chat_messages",
  "projects",
  "memories",
  "library_files",
  "engine_projects",
]);

export type SyncCollectionName =
  | "profiles"
  | "chats"
  | "chat_messages"
  | "projects"
  | "memories"
  | "library_files"
  | "engine_projects";

const SYNC_DOCS_FILE = path.join(getWritableDataDir(), "cloud-sync-docs.json");

type LocalSyncStore = Record<string, Record<string, Record<string, Record<string, any>>>>;
// Shape: store[userId][collection][docId] = docData

function getMemorySyncStore(): LocalSyncStore {
  const g = globalThis as typeof globalThis & { __igseekCloudSyncStore?: LocalSyncStore };
  if (!g.__igseekCloudSyncStore) {
    try {
      if (fs.existsSync(SYNC_DOCS_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(SYNC_DOCS_FILE, "utf-8"));
        if (parsed && typeof parsed === "object") {
          g.__igseekCloudSyncStore = parsed as LocalSyncStore;
        }
      }
    } catch {
      // ignore disk read error
    }
    if (!g.__igseekCloudSyncStore) {
      g.__igseekCloudSyncStore = {};
    }
  }
  return g.__igseekCloudSyncStore;
}

function persistLocalSyncStore(store: LocalSyncStore): void {
  try {
    const dir = path.dirname(SYNC_DOCS_FILE);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(SYNC_DOCS_FILE, JSON.stringify(store), "utf-8");
  } catch {
    // Non-fatal on read-only serverless FS; memory + Postgres still hold state
  }
}

let pgSyncTablePromise: Promise<void> | null = null;

async function ensurePostgresSyncTable(): Promise<boolean> {
  if (!isPostgresConfigured()) return false;
  if (!pgSyncTablePromise) {
    pgSyncTablePromise = (async () => {
      const pool = getPostgresPool();
      await pool.query(`
        CREATE TABLE IF NOT EXISTS igseek_cloud_docs (
          user_id TEXT NOT NULL,
          collection TEXT NOT NULL,
          doc_id TEXT NOT NULL,
          chat_id TEXT,
          data JSONB NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (user_id, collection, doc_id)
        );
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_igseek_cloud_docs_lookup
        ON igseek_cloud_docs (user_id, collection, chat_id);
      `);
    })().catch((err) => {
      pgSyncTablePromise = null;
      throw err;
    });
  }
  try {
    await pgSyncTablePromise;
    return true;
  } catch {
    return false;
  }
}

export async function listSyncedDocs(
  userId: string,
  collection: string,
  opts?: { chatId?: string | null; docId?: string | null },
): Promise<Array<Record<string, any>>> {
  if (!userId || !ALLOWED_SYNC_COLLECTIONS.has(collection)) return [];

  const byId = new Map<string, Record<string, any>>();

  // 1. Read from in-memory + disk store
  const store = getMemorySyncStore();
  const userCol = store[userId]?.[collection] || {};
  for (const [id, raw] of Object.entries(userCol)) {
    if (opts?.docId && id !== opts.docId) continue;
    if (opts?.chatId) {
      const msgChatId = String(raw?.chat_id || raw?.chatId || "");
      if (msgChatId !== opts.chatId) continue;
    }
    byId.set(id, { id, ...raw });
  }

  // 2. Merge from Supabase PostgREST if NEXT_PUBLIC_SUPABASE_URL + NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY are set
  if (isSupabaseRestConfigured()) {
    const queryParams: Record<string, string> = {
      select: "doc_id,data",
      user_id: `eq.${userId}`,
      collection: `eq.${collection}`,
      order: "updated_at.desc",
      limit: "500",
    };
    if (opts?.docId) queryParams.doc_id = `eq.${opts.docId}`;
    if (opts?.chatId) queryParams.chat_id = `eq.${opts.chatId}`;
    const restRows = await supabaseRestSelect<{ doc_id?: string; data?: Record<string, any> }>(
      "igseek_cloud_docs",
      queryParams,
      { "x-igseek-tenant": userId },
    );
    if (Array.isArray(restRows)) {
      for (const r of restRows) {
        const id = String(r?.doc_id || "");
        const data = r?.data && typeof r.data === "object" ? r.data : {};
        if (id) {
          byId.set(id, { id, ...data });
        }
      }
    }
  }

  // 3. Merge from direct PostgreSQL if DATABASE_URL / POSTGRES_URL is configured
  if (await ensurePostgresSyncTable()) {
    try {
      const pool = getPostgresPool();
      let queryText = `SELECT doc_id, data FROM igseek_cloud_docs WHERE user_id = $1 AND collection = $2`;
      const params: any[] = [userId, collection];
      if (opts?.docId) {
        params.push(opts.docId);
        queryText += ` AND doc_id = $${params.length}`;
      }
      if (opts?.chatId) {
        params.push(opts.chatId);
        queryText += ` AND chat_id = $${params.length}`;
      }
      queryText += ` ORDER BY updated_at DESC LIMIT 500`;
      const { rows } = await pool.query(queryText, params);
      for (const r of rows) {
        const id = String(r.doc_id || "");
        const data = r.data && typeof r.data === "object" ? r.data : {};
        if (id) {
          byId.set(id, { id, ...data });
        }
      }
    } catch {
      // Fallback to local memory/disk map
    }
  }

  return Array.from(byId.values());
}

export async function upsertSyncedDoc(
  userId: string,
  collection: string,
  docId: string,
  data: Record<string, any>,
): Promise<Record<string, any>> {
  if (!userId || !ALLOWED_SYNC_COLLECTIONS.has(collection)) {
    throw new Error("Invalid sync collection");
  }
  const cleanId = String(docId || `${collection}_${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 128);
  const nowIso = new Date().toISOString();

  const store = getMemorySyncStore();
  if (!store[userId]) store[userId] = {};
  if (!store[userId][collection]) store[userId][collection] = {};

  const existing = store[userId][collection][cleanId] || {};
  const merged: Record<string, any> = {
    ...existing,
    ...data,
    id: cleanId,
    user_id: userId,
    userId,
    updated_at: data.updated_at || data.updatedAt || nowIso,
    updatedAt: data.updatedAt || data.updated_at || nowIso,
    created_at: data.created_at || data.createdAt || existing.created_at || existing.createdAt || nowIso,
    createdAt: data.createdAt || data.created_at || existing.createdAt || existing.created_at || nowIso,
  };
  if (merged.chat_id && !merged.chatId) merged.chatId = merged.chat_id;
  if (merged.chatId && !merged.chat_id) merged.chat_id = merged.chatId;

  store[userId][collection][cleanId] = merged;
  persistLocalSyncStore(store);

  const chatId = merged.chat_id || merged.chatId || null;

  if (isSupabaseRestConfigured()) {
    await supabaseRestUpsert(
      "igseek_cloud_docs",
      {
        user_id: userId,
        collection,
        doc_id: cleanId,
        chat_id: chatId,
        data: merged,
        updated_at: nowIso,
      },
      "user_id,collection,doc_id",
      { "x-igseek-tenant": userId },
    );
  }

  if (await ensurePostgresSyncTable()) {
    try {
      const pool = getPostgresPool();
      await pool.query(
        `INSERT INTO igseek_cloud_docs (user_id, collection, doc_id, chat_id, data, updated_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, NOW())
         ON CONFLICT (user_id, collection, doc_id) DO UPDATE SET
           chat_id = COALESCE(EXCLUDED.chat_id, igseek_cloud_docs.chat_id),
           data = igseek_cloud_docs.data || EXCLUDED.data,
           updated_at = NOW()`,
        [userId, collection, cleanId, chatId, JSON.stringify(merged)],
      );
    } catch {
      // Local store already updated
    }
  }

  return merged;
}

export async function deleteSyncedDocs(
  userId: string,
  collection: string,
  opts: { docId?: string | null; chatId?: string | null; field?: string | null; value?: any },
): Promise<number> {
  if (!userId || !ALLOWED_SYNC_COLLECTIONS.has(collection)) return 0;
  let removed = 0;

  const store = getMemorySyncStore();
  const userCol = store[userId]?.[collection];
  if (userCol) {
    for (const [id, raw] of Object.entries(userCol)) {
      const matchDoc = opts.docId && id === opts.docId;
      const matchChat =
        opts.chatId && (raw?.chat_id === opts.chatId || raw?.chatId === opts.chatId || (collection === "chats" && id === opts.chatId));
      const matchField = opts.field && opts.value !== undefined && raw?.[opts.field] === opts.value;
      if (matchDoc || matchChat || matchField) {
        delete userCol[id];
        removed += 1;
      }
    }
    persistLocalSyncStore(store);
  }

  if (isSupabaseRestConfigured()) {
    if (opts.docId) {
      await supabaseRestDelete(
        "igseek_cloud_docs",
        {
          user_id: `eq.${userId}`,
          collection: `eq.${collection}`,
          doc_id: `eq.${opts.docId}`,
        },
        { "x-igseek-tenant": userId },
      );
    } else if (opts.chatId) {
      await supabaseRestDelete(
        "igseek_cloud_docs",
        {
          user_id: `eq.${userId}`,
          collection: `eq.${collection}`,
          or: `(chat_id.eq.${opts.chatId},doc_id.eq.${opts.chatId})`,
        },
        { "x-igseek-tenant": userId },
      );
    }
  }

  if (await ensurePostgresSyncTable()) {
    try {
      const pool = getPostgresPool();
      if (opts.docId) {
        await pool.query(
          `DELETE FROM igseek_cloud_docs WHERE user_id = $1 AND collection = $2 AND doc_id = $3`,
          [userId, collection, opts.docId],
        );
      } else if (opts.chatId) {
        await pool.query(
          `DELETE FROM igseek_cloud_docs WHERE user_id = $1 AND collection = $2 AND (chat_id = $3 OR doc_id = $3)`,
          [userId, collection, opts.chatId],
        );
      }
    } catch {
      // ignore
    }
  }

  return removed;
}
