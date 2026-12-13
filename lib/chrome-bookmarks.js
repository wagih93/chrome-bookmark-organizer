import { delete as deleteFromIdb, getAll, put } from "./idb.js";

const ORGANIZER_ROOT_TITLE = "AI Organized";
const LEGACY_BACKUP_KEY = "lastBookmarkBackup";
const STORAGE_STACK_KEY = "bookmarkUndoStack";
const OTHER_BOOKMARKS_ID = "2";
const MAX_REPORTED_FAILURES = 10;
const MAX_BACKUPS = 5;

function folderPathSignature(parentId, segments) {
  return `${parentId}\u0000${segments.join("\u0000")}`;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

async function resolveOtherBookmarksRoot() {
  const tree = await chrome.bookmarks.getTree();
  const root = tree[0]?.children ?? [];
  const other = root.find((node) => node.id === OTHER_BOOKMARKS_ID && !node.url)
    ?? root.find((node) => node.title === "Other bookmarks" && !node.url);
  if (!other) {
    throw new Error("Chrome's \"Other bookmarks\" folder could not be found, so nothing was changed.");
  }
  return other;
}

async function resolveOrganizerRoot() {
  const otherRoot = await resolveOtherBookmarksRoot();
  const children = await chrome.bookmarks.getChildren(otherRoot.id);
  const existing = children.find((child) => !child.url && child.title === ORGANIZER_ROOT_TITLE);
  return existing ?? null;
}

async function ensureFolderPath(rootId, segments, cache) {
  let parentId = rootId;
  let builtPath = [];

  for (const requestedSegment of segments) {
    builtPath = [...builtPath, requestedSegment];
    const signature = folderPathSignature(rootId, builtPath);
    if (cache.has(signature)) {
      parentId = cache.get(signature);
      continue;
    }

    const children = await chrome.bookmarks.getChildren(parentId);
    const existing = children.find((child) => !child.url && child.title === requestedSegment);
    if (existing) {
      parentId = existing.id;
    } else {
      const created = await chrome.bookmarks.create({
        parentId,
        title: requestedSegment
      });
      parentId = created.id;
    }
    cache.set(signature, parentId);
  }

  return parentId;
}

async function moveWithIndexFallback(id, destination) {
  try {
    return await chrome.bookmarks.move(id, destination);
  } catch (error) {
    if (destination.index === undefined) {
      throw error;
    }
    const { index, ...withoutIndex } = destination;
    return chrome.bookmarks.move(id, withoutIndex);
  }
}

async function createWithIndexFallback(details) {
  try {
    return await chrome.bookmarks.create(details);
  } catch (error) {
    if (details.index === undefined) {
      throw error;
    }
    const { index, ...withoutIndex } = details;
    return chrome.bookmarks.create(withoutIndex);
  }
}

async function readBookmark(id) {
  try {
    const [node] = await chrome.bookmarks.get(id);
    return node ?? null;
  } catch {
    return null;
  }
}

async function findStaleReason(plan) {
  const snapshot = plan.bookmark;
  const current = await readBookmark(snapshot.id);
  if (!current || !current.url) {
    return "no longer exists";
  }
  if (
    current.url !== snapshot.url
    || current.title !== snapshot.title
    || current.parentId !== snapshot.parentId
  ) {
    return "was changed after the analysis";
  }

  if (plan.action === "delete" && plan.source === "duplicate" && plan.keeperId) {
    const keeper = await readBookmark(plan.keeperId);
    if (!keeper?.url) {
      return "its duplicate original no longer exists";
    }
  }
  return null;
}

function backupCounts(originals) {
  const counts = { move: 0, rename: 0, delete: 0, folderDelete: 0 };
  for (const item of originals) {
    if (item.kind === "folder") {
      counts.folderDelete += 1;
    } else {
      counts[item.action] = (counts[item.action] ?? 0) + 1;
    }
  }
  return counts;
}

async function readStorageBackups() {
  const storedStack = await chrome.storage.local.get(STORAGE_STACK_KEY);
  const storedLegacy = await chrome.storage.local.get(LEGACY_BACKUP_KEY);
  const stack = Array.isArray(storedStack[STORAGE_STACK_KEY])
    ? storedStack[STORAGE_STACK_KEY]
    : [];
  if (stack.length > 0) {
    return stack;
  }
  const legacy = storedLegacy[LEGACY_BACKUP_KEY];
  if (legacy?.originals?.length) {
    return [{
      id: legacy.id ?? crypto.randomUUID(),
      createdAt: legacy.createdAt ?? new Date().toISOString(),
      label: legacy.label ?? "Legacy backup",
      counts: legacy.counts ?? backupCounts(legacy.originals),
      originals: legacy.originals
    }];
  }
  return [];
}

async function writeStorageBackups(backups) {
  const next = backups.slice(-MAX_BACKUPS);
  const latest = next.at(-1) ?? null;
  if (latest) {
    await chrome.storage.local.set({
      [STORAGE_STACK_KEY]: next,
      [LEGACY_BACKUP_KEY]: {
        createdAt: latest.createdAt,
        originals: latest.originals
      }
    });
  } else {
    await chrome.storage.local.remove(STORAGE_STACK_KEY);
    await chrome.storage.local.remove(LEGACY_BACKUP_KEY);
  }
}

function sortBackups(backups) {
  return [...backups].sort((left, right) => (
    new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime()
  ));
}

async function readBackups() {
  const fromIdb = await getAll("backups");
  if (Array.isArray(fromIdb)) {
    return sortBackups(fromIdb);
  }
  return sortBackups(await readStorageBackups());
}

async function persistBackups(backups) {
  const trimmed = backups.slice(-MAX_BACKUPS);
  const fromIdb = await getAll("backups");
  if (Array.isArray(fromIdb)) {
    const existing = new Map(fromIdb.map((entry) => [entry.id, entry]));
    const next = new Map(trimmed.map((entry) => [entry.id, entry]));
    for (const entry of trimmed) {
      await put("backups", entry);
    }
    for (const id of existing.keys()) {
      if (!next.has(id)) {
        await deleteFromIdb("backups", id);
      }
    }
    const latest = trimmed.at(-1);
    if (latest) {
      await chrome.storage.local.set({
        [LEGACY_BACKUP_KEY]: {
          createdAt: latest.createdAt,
          originals: latest.originals
        }
      });
    } else {
      await chrome.storage.local.remove(LEGACY_BACKUP_KEY);
    }
    return;
  }
  await writeStorageBackups(trimmed);
}

async function pushBackupEntry(entry) {
  const backups = await readBackups();
  backups.push(entry);
  await persistBackups(backups);
}

async function replaceLatestBackup(entry) {
  const backups = await readBackups();
  backups.pop();
  backups.push(entry);
  await persistBackups(backups);
}

async function removeLatestBackup() {
  const backups = await readBackups();
  backups.pop();
  await persistBackups(backups);
}

async function latestBackup() {
  const backups = await readBackups();
  return backups.at(-1) ?? null;
}

async function readProtectedFolderIds() {
  const stored = await chrome.storage.local.get("organizerRules");
  const ids = stored.organizerRules?.protectedFolderIds;
  return Array.isArray(ids) ? new Set(ids.filter((id) => typeof id === "string")) : new Set();
}

async function isInProtectedFolder(bookmarkId, protectedFolderIds, cache = new Map()) {
  if (!protectedFolderIds || protectedFolderIds.size === 0) {
    return false;
  }
  let currentId = bookmarkId;
  while (currentId) {
    if (protectedFolderIds.has(currentId)) {
      return true;
    }
    if (cache.has(currentId)) {
      currentId = cache.get(currentId);
      continue;
    }
    const node = await readBookmark(currentId);
    const parentId = node?.parentId ?? null;
    cache.set(currentId, parentId);
    currentId = parentId;
  }
  return false;
}

async function collectEmptyFolders(rootId, parentPath = []) {
  const children = await chrome.bookmarks.getChildren(rootId);
  const folders = children.filter((child) => !child.url);
  const empties = [];
  for (const folder of folders) {
    const nested = await collectEmptyFolders(folder.id, [...parentPath, folder.title]);
    empties.push(...nested);
    const liveChildren = await chrome.bookmarks.getChildren(folder.id);
    if (liveChildren.length === 0) {
      empties.push({
        id: folder.id,
        kind: "folder",
        title: folder.title,
        parentId: folder.parentId,
        index: folder.index ?? 0,
        path: [...parentPath, folder.title]
      });
    }
  }
  return empties;
}

export async function listEmptyOrganizedFolders() {
  const organizerRoot = await resolveOrganizerRoot();
  if (!organizerRoot) {
    return [];
  }
  const folders = await collectEmptyFolders(organizerRoot.id, [ORGANIZER_ROOT_TITLE]);
  return folders.sort((left, right) => right.path.length - left.path.length);
}

export async function removeEmptyOrganizedFolders(options = {}) {
  const allowDeletion = options.allowDeletion === true;
  const deleteConsent = options.deleteConsent === true;
  if (!(allowDeletion && deleteConsent)) {
    throw new Error("Empty-folder cleanup requires deletion mode and explicit confirmation.");
  }
  const empties = await listEmptyOrganizedFolders();
  if (empties.length === 0) {
    return { removed: 0, failed: 0, failures: [] };
  }
  const backup = {
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    label: "Empty-folder cleanup",
    counts: backupCounts(empties),
    originals: empties
  };
  await pushBackupEntry(backup);
  const failures = [];
  let removed = 0;
  for (const folder of empties) {
    try {
      await chrome.bookmarks.removeTree(folder.id);
      removed += 1;
    } catch (error) {
      if (failures.length < MAX_REPORTED_FAILURES) {
        failures.push(`Failed to remove empty folder "${folder.path.join(" / ")}": ${errorMessage(error)}`);
      }
    }
  }
  return { removed, failed: failures.length, failures };
}

export async function listUndoBackups() {
  const backups = await readBackups();
  return backups
    .slice()
    .reverse()
    .map((entry) => ({
      id: entry.id,
      createdAt: entry.createdAt,
      label: entry.label,
      counts: entry.counts
    }));
}

export async function applyBookmarkPlan(plans, options = {}) {
  const allowDeletion = options.allowDeletion === true;
  const deleteConsent = options.deleteConsent === true;
  const cleanupEmptyFolders = options.cleanupEmptyFolders === true;

  const selected = plans.filter((plan) => plan.selected && plan.action !== "keep");
  if (selected.length === 0) {
    throw new Error("Select at least one proposed change.");
  }
  if (selected.some((plan) => !plan.bookmark?.id)) {
    throw new Error("The plan contains an entry without a bookmark, so nothing was changed.");
  }
  if (selected.some((plan) => plan.action === "delete") && !(allowDeletion && deleteConsent)) {
    throw new Error("Removals require \"Allow deletions\" and explicit confirmation, so nothing was changed.");
  }

  const originals = selected.map((plan) => ({
    kind: "bookmark",
    id: plan.bookmark.id,
    parentId: plan.bookmark.parentId,
    index: plan.bookmark.index,
    title: plan.bookmark.title,
    url: plan.bookmark.url,
    action: plan.action
  }));
  const backupEntry = {
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    label: "Apply bookmark plan",
    counts: backupCounts(originals),
    originals
  };
  let backupWritten = false;
  const ensureBackup = async () => {
    if (!backupWritten) {
      await pushBackupEntry(backupEntry);
      backupWritten = true;
    }
  };

  let organizerRoot;
  const folderCache = new Map();
  const ancestorCache = new Map();
  const protectedFolderIds = await readProtectedFolderIds();
  const mutatedIds = new Set();
  const failures = [];
  const results = {
    moved: 0,
    renamed: 0,
    deleted: 0,
    skipped: 0,
    failed: 0,
    cleanedFolders: 0,
    failures
  };

  for (const plan of selected) {
    const label = plan.bookmark.title || plan.bookmark.url;
    try {
      if (await isInProtectedFolder(plan.bookmark.id, protectedFolderIds, ancestorCache)) {
        results.skipped += 1;
        if (failures.length < MAX_REPORTED_FAILURES) {
          failures.push(`Skipped "${label}": protected folder.`);
        }
        continue;
      }

      const staleReason = await findStaleReason(plan);
      if (staleReason) {
        results.skipped += 1;
        if (failures.length < MAX_REPORTED_FAILURES) {
          failures.push(`Skipped "${label}": ${staleReason}.`);
        }
        continue;
      }

      await ensureBackup();

      if (plan.action === "delete") {
        await chrome.bookmarks.remove(plan.bookmark.id);
        mutatedIds.add(plan.bookmark.id);
        results.deleted += 1;
        continue;
      }

      if (plan.action === "move") {
        if (!organizerRoot) {
          const otherRoot = await resolveOtherBookmarksRoot();
          const children = await chrome.bookmarks.getChildren(otherRoot.id);
          organizerRoot = children.find(
            (child) => !child.url && child.title === ORGANIZER_ROOT_TITLE
          ) ?? await chrome.bookmarks.create({
            parentId: otherRoot.id,
            title: ORGANIZER_ROOT_TITLE
          });
        }
        const targetParent = await ensureFolderPath(
          organizerRoot.id,
          plan.folderPath.length ? plan.folderPath : ["Unsorted"],
          folderCache
        );
        await chrome.bookmarks.move(plan.bookmark.id, { parentId: targetParent });
        mutatedIds.add(plan.bookmark.id);
        results.moved += 1;
      }

      if (plan.bookmark.title !== plan.title) {
        await chrome.bookmarks.update(plan.bookmark.id, { title: plan.title });
        mutatedIds.add(plan.bookmark.id);
        results.renamed += 1;
      }
    } catch (error) {
      results.failed += 1;
      if (failures.length < MAX_REPORTED_FAILURES) {
        failures.push(`Failed "${label}": ${errorMessage(error)}`);
      }
    }
  }

  if (cleanupEmptyFolders && allowDeletion && deleteConsent) {
    const removed = await removeEmptyOrganizedFolders({ allowDeletion: true, deleteConsent: true });
    results.cleanedFolders = removed.removed;
    failures.push(...removed.failures.slice(0, Math.max(0, MAX_REPORTED_FAILURES - failures.length)));
    results.failed += removed.failed;
  }

  if (backupWritten) {
    const applied = originals.filter((original) => mutatedIds.has(original.id));
    if (applied.length > 0) {
      await replaceLatestBackup({
        ...backupEntry,
        counts: backupCounts(applied),
        originals: applied
      });
    } else {
      await removeLatestBackup();
    }
  }

  return results;
}

export async function hasUndoBackup() {
  const backup = await latestBackup();
  return Boolean(backup?.originals?.length);
}

export async function undoLastBookmarkPlan() {
  const backup = await latestBackup();
  if (!backup?.originals?.length) {
    throw new Error("No bookmark changes are available to undo.");
  }

  const restoreOrder = [...backup.originals].sort((left, right) => (left.index ?? Infinity) - (right.index ?? Infinity));
  const failedEntries = [];
  for (const original of restoreOrder) {
    try {
      if (original.kind === "folder") {
        await createWithIndexFallback({
          parentId: original.parentId,
          index: original.index,
          title: original.title
        });
        continue;
      }

      if (original.action === "delete") {
        await createWithIndexFallback({
          parentId: original.parentId,
          index: original.index,
          title: original.title,
          url: original.url
        });
        continue;
      }

      await chrome.bookmarks.update(original.id, { title: original.title });
      if (original.action === "move") {
        await moveWithIndexFallback(original.id, {
          parentId: original.parentId,
          index: original.index
        });
      }
    } catch {
      failedEntries.push(original);
    }
  }

  if (failedEntries.length > 0) {
    await replaceLatestBackup({
      ...backup,
      counts: backupCounts(failedEntries),
      originals: failedEntries
    });
    throw new Error(`${failedEntries.length} bookmark(s) could not be restored. The backup was kept for another attempt.`);
  }

  await removeLatestBackup();
  return backup.originals.length;
}
