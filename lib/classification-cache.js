import { normalizeBookmarkUrl } from "./bookmark-core.js";
import { clear, get, put } from "./idb.js";
import { sanitizeDisplayText } from "./text-safety.js";

const CACHE_SCHEMA_VERSION = 1;
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function hashString(value) {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = ((hash << 5) - hash) + value.charCodeAt(index);
    hash |= 0;
  }
  return (hash >>> 0).toString(16);
}

function normalizeFolderPath(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((segment) => sanitizeDisplayText(String(segment), 60))
    .filter(Boolean)
    .slice(0, 4);
}

export function cacheKey(bookmark, ctx) {
  const normalizedUrl = normalizeBookmarkUrl(bookmark.url ?? "");
  const titleHash = hashString(sanitizeDisplayText(bookmark.title, 180).toLowerCase());
  const model = sanitizeDisplayText(ctx.model ?? "", 120);
  const version = sanitizeDisplayText(ctx.rulesVersion ?? "", 120);
  return `${model}\u0000${version}\u0000${normalizedUrl}\u0000${titleHash}`;
}

function toCachedAction(bookmark, record) {
  const action = record?.action;
  if (!["keep", "move", "rename"].includes(action)) {
    return null;
  }
  if (action === "delete") {
    return null;
  }
  const folderPath = normalizeFolderPath(record.folderPath);
  return {
    id: bookmark.id,
    action,
    title: sanitizeDisplayText(record.title ?? bookmark.title, 180) || bookmark.title,
    folderPath: folderPath.length > 0 ? folderPath : (bookmark.folderPath ?? []),
    reason: sanitizeDisplayText(record.reason ?? "Reused from cache.", 400) || "Reused from cache.",
    confidence: Number.isFinite(record.confidence) ? Math.max(0, Math.min(1, Number(record.confidence))) : 0.9,
    source: "cache"
  };
}

function isCacheRecordValid(record, ctx, now) {
  if (!record || typeof record !== "object") {
    return false;
  }
  if (record.schemaVersion !== CACHE_SCHEMA_VERSION) {
    return false;
  }
  if (record.model !== ctx.model || record.rulesVersion !== ctx.rulesVersion) {
    return false;
  }
  if (!Number.isFinite(record.ts) || now - record.ts > CACHE_TTL_MS) {
    return false;
  }
  if (record.action === "delete") {
    return false;
  }
  return true;
}

export async function readCached(bookmarks, ctx) {
  const now = Date.now();
  const hits = [];
  const misses = [];
  for (const bookmark of bookmarks) {
    const key = cacheKey(bookmark, ctx);
    const record = await get("classifications", key);
    if (!isCacheRecordValid(record, ctx, now)) {
      misses.push(bookmark);
      continue;
    }
    const action = toCachedAction(bookmark, record);
    if (!action) {
      misses.push(bookmark);
      continue;
    }
    hits.push(action);
  }
  return { hits, misses };
}

export async function writeCached(plans, ctx) {
  const now = Date.now();
  for (const plan of plans) {
    if (plan.source !== "llm" || plan.action === "delete" || !plan.bookmark) {
      continue;
    }
    const key = cacheKey(plan.bookmark, ctx);
    await put("classifications", {
      key,
      action: plan.action,
      title: sanitizeDisplayText(plan.title, 180),
      folderPath: normalizeFolderPath(plan.folderPath),
      confidence: Number(plan.confidence ?? 0.8),
      reason: sanitizeDisplayText(plan.reason, 400),
      ts: now,
      schemaVersion: CACHE_SCHEMA_VERSION,
      model: ctx.model,
      rulesVersion: ctx.rulesVersion
    });
  }
}

export async function clearCache() {
  await clear("classifications");
}
