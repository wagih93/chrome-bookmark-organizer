import { sanitizeDisplayText } from "./text-safety.js";

const MAX_RULES = 200;
const MAX_FOLDER_DEPTH = 4;
const MAX_FOLDER_SEGMENT = 60;
const MAX_MATCH_VALUE = 400;

function hashString(value) {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function normalizePath(value) {
  const segments = Array.isArray(value)
    ? value
    : String(value ?? "")
      .split("/")
      .map((segment) => segment.trim());
  return segments
    .map((segment) => sanitizeDisplayText(String(segment).replace(/[\\:*?"<>|]/g, " "), MAX_FOLDER_SEGMENT))
    .filter(Boolean)
    .slice(0, MAX_FOLDER_DEPTH);
}

function normalizeMatch(raw) {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const type = raw.type === "domain" || raw.type === "prefix" || raw.type === "regex-safe"
    ? raw.type
    : null;
  if (!type || type === "regex-safe") {
    return null;
  }
  const value = sanitizeDisplayText(raw.value, MAX_MATCH_VALUE);
  if (!value) {
    return null;
  }
  return { type, value };
}

export function validateRule(rawRule) {
  if (!rawRule || typeof rawRule !== "object") {
    return { valid: false, error: "Rule must be an object." };
  }
  const id = typeof rawRule.id === "string" && rawRule.id.trim()
    ? sanitizeDisplayText(rawRule.id, 80)
    : crypto.randomUUID();
  const match = normalizeMatch(rawRule.match);
  if (!match) {
    return { valid: false, error: "Rule match must use type domain or prefix with a value." };
  }
  const folderPath = normalizePath(rawRule.folderPath);
  if (folderPath.length === 0) {
    return { valid: false, error: "Rule folder path must contain at least one segment." };
  }
  const renameTemplate = typeof rawRule.renameTemplate === "string"
    ? sanitizeDisplayText(rawRule.renameTemplate, 180)
    : "";
  return {
    valid: true,
    rule: {
      id,
      match,
      folderPath,
      ...(renameTemplate ? { renameTemplate } : {})
    }
  };
}

function normalizeDomain(value) {
  return sanitizeDisplayText(value, MAX_MATCH_VALUE).toLowerCase().replace(/^\.+/, "");
}

function getHostname(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function matchesRule(bookmark, rule) {
  if (rule.match.type === "domain") {
    const hostname = getHostname(bookmark.url);
    const domain = normalizeDomain(rule.match.value);
    return hostname === domain || hostname.endsWith(`.${domain}`);
  }
  if (rule.match.type === "prefix") {
    return String(bookmark.url).toLowerCase().startsWith(String(rule.match.value).toLowerCase());
  }
  return false;
}

function applyRenameTemplate(template, bookmark) {
  if (!template) {
    return bookmark.title;
  }
  const hostname = getHostname(bookmark.url);
  const rendered = template
    .replace(/\{title\}/g, bookmark.title ?? "")
    .replace(/\{hostname\}/g, hostname);
  return sanitizeDisplayText(rendered, 180) || bookmark.title;
}

export function applyRules(bookmarks, rules = []) {
  const validatedRules = rules
    .slice(0, MAX_RULES)
    .map((rule) => validateRule(rule))
    .filter((entry) => entry.valid)
    .map((entry) => entry.rule);
  const actions = [];
  for (const bookmark of bookmarks) {
    const rule = validatedRules.find((entry) => matchesRule(bookmark, entry));
    if (!rule) {
      continue;
    }
    const nextTitle = applyRenameTemplate(rule.renameTemplate, bookmark);
    const currentPath = Array.isArray(bookmark.folderPath) ? bookmark.folderPath : [];
    const pathChanged = currentPath.join("\u0000") !== rule.folderPath.join("\u0000");
    const titleChanged = nextTitle !== bookmark.title;
    const action = pathChanged ? "move" : titleChanged ? "rename" : "keep";
    actions.push({
      id: bookmark.id,
      action,
      title: nextTitle,
      folderPath: [...rule.folderPath],
      reason: `Matched ${rule.match.type} rule "${rule.match.value}".`,
      confidence: 1,
      source: "rule"
    });
  }
  return actions;
}

export function rulesVersion(rules = [], prefs = {}) {
  const normalizedRules = rules
    .slice(0, MAX_RULES)
    .map((rule) => validateRule(rule))
    .filter((entry) => entry.valid)
    .map((entry) => entry.rule);
  const normalizedPrefs = {
    taxonomy: Array.isArray(prefs.taxonomy)
      ? prefs.taxonomy.map((path) => normalizePath(path)).filter((path) => path.length > 0)
      : [],
    outputLanguage: prefs.outputLanguage ?? "auto",
    maxDepth: prefs.maxDepth ?? 2,
    maxFolders: prefs.maxFolders ?? 40,
    folderNameStyle: prefs.folderNameStyle ?? "Title Case"
  };
  return hashString(JSON.stringify({ rules: normalizedRules, prefs: normalizedPrefs }));
}
