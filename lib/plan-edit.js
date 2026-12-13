import { sanitizeDisplayText } from "./text-safety.js";

function sanitizeFolderPath(raw) {
  const segments = Array.isArray(raw)
    ? raw
    : String(raw ?? "")
      .split("/")
      .map((segment) => segment.trim());
  return segments
    .map((segment) => sanitizeDisplayText(String(segment).replace(/[\\:*?"<>|]/g, " "), 60))
    .filter(Boolean)
    .slice(0, 4);
}

function deriveAction(bookmark, title, folderPath) {
  const currentFolder = Array.isArray(bookmark.folderPath) ? bookmark.folderPath : [];
  const folderChanged = currentFolder.join("\u0000") !== folderPath.join("\u0000");
  const titleChanged = title !== bookmark.title;
  if (folderChanged) {
    return "move";
  }
  if (titleChanged) {
    return "rename";
  }
  return "keep";
}

export function applyEdit(plan, edit = {}) {
  const editedTitle = sanitizeDisplayText(edit.title ?? plan.title, 180) || plan.bookmark.title;
  const editedFolderPath = sanitizeFolderPath(edit.folderPath ?? plan.folderPath);
  const folderPath = editedFolderPath.length > 0 ? editedFolderPath : (plan.bookmark.folderPath ?? []);
  const action = deriveAction(plan.bookmark, editedTitle, folderPath);
  return {
    ...plan,
    action,
    title: editedTitle,
    folderPath,
    confidence: 1,
    source: action === "keep" ? plan.source : "user",
    reason: action === "keep" ? plan.reason : "Edited by user in review."
  };
}

export function renameFolderInPlans(plans, fromFolderPath, toFolderPath) {
  const from = sanitizeFolderPath(fromFolderPath);
  const to = sanitizeFolderPath(toFolderPath);
  if (from.length === 0 || to.length === 0) {
    return plans;
  }
  return plans.map((plan) => {
    if (plan.action === "keep") {
      return plan;
    }
    if (plan.folderPath.join("\u0000") !== from.join("\u0000")) {
      return plan;
    }
    return applyEdit(plan, { folderPath: to });
  });
}

export function groupByFolder(plans) {
  const groups = new Map();
  for (const plan of plans) {
    const key = (plan.folderPath?.length ? plan.folderPath : ["(unchanged)"]).join(" / ");
    if (!groups.has(key)) {
      groups.set(key, []);
    }
    groups.get(key).push(plan);
  }
  return [...groups.entries()].map(([folder, items]) => ({ folder, items }));
}
