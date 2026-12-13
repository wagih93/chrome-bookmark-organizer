import { sanitizeDisplayText } from "./text-safety.js";

export const ALLOWED_BATCH_SIZES = [5, 10, 15, 20];
export const DEFAULT_BATCH_SIZE = 10;
export const SETTINGS_SCHEMA_VERSION = 2;
const MAX_ENDPOINT_LENGTH = 200;
const MAX_MODEL_LENGTH = 200;
const MAX_SCOPE_FOLDERS = 500;
const MAX_RULES = 200;

const DEFAULT_SCOPE = Object.freeze({ mode: "everything", folderIds: [], sinceDate: null });
const DEFAULT_RULES = Object.freeze({
  schemaVersion: SETTINGS_SCHEMA_VERSION,
  protectedFolderIds: [],
  rules: [],
  taxonomy: [],
  outputLanguage: "auto",
  maxDepth: 2,
  maxFolders: 40,
  folderNameStyle: "Title Case",
  clearCacheOnSave: false
});

function sanitizeScope(rawScope) {
  if (!rawScope || typeof rawScope !== "object") {
    return null;
  }
  const mode = [
    "everything",
    "selected-folders",
    "bookmarks-bar-only",
    "other-bookmarks-only",
    "not-yet-organized",
    "added-since"
  ].includes(rawScope.mode) ? rawScope.mode : "everything";
  const folderIds = Array.isArray(rawScope.folderIds)
    ? [...new Set(rawScope.folderIds.filter((id) => typeof id === "string").slice(0, MAX_SCOPE_FOLDERS))]
    : [];
  const sinceDate = Number(rawScope.sinceDate);
  const normalizedSinceDate = Number.isFinite(sinceDate) && sinceDate > 0 && sinceDate <= Date.now()
    ? sinceDate
    : null;
  return { mode, folderIds, sinceDate: normalizedSinceDate };
}

function sanitizeProtectedFolderIds(raw) {
  if (!Array.isArray(raw)) {
    return [];
  }
  return [...new Set(raw.filter((id) => typeof id === "string").slice(0, MAX_SCOPE_FOLDERS))];
}

function sanitizeRule(rule) {
  if (!rule || typeof rule !== "object") {
    return null;
  }
  const type = rule.match?.type;
  if (!["domain", "prefix"].includes(type)) {
    return null;
  }
  const value = sanitizeDisplayText(rule.match?.value, 400);
  if (!value) {
    return null;
  }
  const folderPath = Array.isArray(rule.folderPath)
    ? rule.folderPath
      .map((segment) => sanitizeDisplayText(String(segment), 60))
      .filter(Boolean)
      .slice(0, 4)
    : [];
  if (folderPath.length === 0) {
    return null;
  }
  const id = typeof rule.id === "string" && rule.id.trim()
    ? sanitizeDisplayText(rule.id, 80)
    : crypto.randomUUID();
  const renameTemplate = typeof rule.renameTemplate === "string"
    ? sanitizeDisplayText(rule.renameTemplate, 180)
    : "";
  return {
    id,
    match: { type, value },
    folderPath,
    ...(renameTemplate ? { renameTemplate } : {})
  };
}

function sanitizeTaxonomy(raw) {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw
    .map((entry) => Array.isArray(entry)
      ? entry
      : String(entry ?? "")
        .split("/")
        .map((segment) => segment.trim()))
    .map((segments) => segments
      .map((segment) => sanitizeDisplayText(String(segment), 60))
      .filter(Boolean)
      .slice(0, 4))
    .filter((segments) => segments.length > 0)
    .slice(0, 120);
}

export function sanitizeRulesSettings(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const maxDepth = Number(source.maxDepth);
  const maxFolders = Number(source.maxFolders);
  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    protectedFolderIds: sanitizeProtectedFolderIds(source.protectedFolderIds),
    rules: Array.isArray(source.rules)
      ? source.rules.map(sanitizeRule).filter(Boolean).slice(0, MAX_RULES)
      : [],
    taxonomy: sanitizeTaxonomy(source.taxonomy),
    outputLanguage: ["en", "fr", "ar", "auto"].includes(source.outputLanguage)
      ? source.outputLanguage
      : "auto",
    maxDepth: Number.isInteger(maxDepth) ? Math.max(1, Math.min(4, maxDepth)) : 2,
    maxFolders: Number.isInteger(maxFolders) ? Math.max(1, Math.min(200, maxFolders)) : 40,
    folderNameStyle: source.folderNameStyle === "as-is" ? "as-is" : "Title Case",
    clearCacheOnSave: source.clearCacheOnSave === true
  };
}

export function sanitizeSettings(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const base = sanitizeAnalysisConfig(source);
  return {
    ...base,
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    scope: sanitizeScope(source.scope) ?? { ...DEFAULT_SCOPE },
    alwaysDownloadBackup: source.alwaysDownloadBackup !== false
  };
}

export async function migrateSettings() {
  const stored = await chrome.storage.local.get(["organizerSettings", "organizerRules"]);
  const nextSettings = sanitizeSettings(stored.organizerSettings);
  const nextRules = sanitizeRulesSettings(stored.organizerRules ?? DEFAULT_RULES);
  await chrome.storage.local.set({
    organizerSettings: nextSettings,
    organizerRules: nextRules
  });
  return { settings: nextSettings, rules: nextRules };
}

// Normalizes an untrusted analysis request (message payload or stored
// settings) into the exact shape the worker understands. Unknown keys are
// dropped; deletion is only enabled by a literal boolean `true`.
export function sanitizeAnalysisConfig(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const batchSize = Number(source.batchSize);
  const config = {
    endpoint: typeof source.endpoint === "string"
      ? source.endpoint.trim().slice(0, MAX_ENDPOINT_LENGTH)
      : "",
    model: typeof source.model === "string"
      ? sanitizeDisplayText(source.model, MAX_MODEL_LENGTH)
      : "",
    allowDeletion: source.allowDeletion === true,
    batchSize: ALLOWED_BATCH_SIZES.includes(batchSize) ? batchSize : DEFAULT_BATCH_SIZE
  };
  const scope = sanitizeScope(source.scope);
  if (scope) {
    config.scope = scope;
  }
  const protectedFolderIds = sanitizeProtectedFolderIds(source.protectedFolderIds);
  if (protectedFolderIds.length > 0) {
    config.protectedFolderIds = protectedFolderIds;
  }
  if (Array.isArray(source.rules)) {
    config.rules = source.rules.map(sanitizeRule).filter(Boolean).slice(0, MAX_RULES);
  }
  if (Array.isArray(source.taxonomy)) {
    config.taxonomy = sanitizeTaxonomy(source.taxonomy);
  }
  if (["en", "fr", "ar", "auto"].includes(source.outputLanguage)) {
    config.outputLanguage = source.outputLanguage;
  }
  const maxDepth = Number(source.maxDepth);
  if (Number.isInteger(maxDepth)) {
    config.maxDepth = Math.max(1, Math.min(4, maxDepth));
  }
  const maxFolders = Number(source.maxFolders);
  if (Number.isInteger(maxFolders)) {
    config.maxFolders = Math.max(1, Math.min(200, maxFolders));
  }
  if (["Title Case", "as-is"].includes(source.folderNameStyle)) {
    config.folderNameStyle = source.folderNameStyle;
  }
  return config;
}
