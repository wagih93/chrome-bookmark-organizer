const ORGANIZER_ROOT_TITLE = "AI Organized";
const BACKUP_KEY = "lastBookmarkBackup";
// Chromium's built-in "Other bookmarks" folder always has id "2", whatever the
// UI language is. Matching on the English title alone breaks localized builds.
const OTHER_BOOKMARKS_ID = "2";
const MAX_REPORTED_FAILURES = 10;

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

// chrome.bookmarks rejects an index that is past the end of the target folder.
// The position is a nicety, so retry without it instead of failing the item.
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

// Returns a human-readable reason when the live bookmark no longer matches the
// snapshot the plan was computed from, or null when it is safe to proceed.
// A plan can sit in the popup for a long time; applying it blindly could
// overwrite a title the user just edited or delete the wrong bookmark.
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

/**
 * Applies the selected plans to Chrome's bookmark tree.
 *
 * Deletions are gated here, not only in the UI: they are refused unless the
 * caller passes both `allowDeletion` and `deleteConsent`.
 *
 * Each bookmark is re-checked against its analysis snapshot first. Items that
 * changed meanwhile are skipped, and one failing item never aborts the rest.
 * Only bookmarks that were actually modified end up in the undo snapshot.
 */
export async function applyBookmarkPlan(plans, options = {}) {
  const allowDeletion = options.allowDeletion === true;
  const deleteConsent = options.deleteConsent === true;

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
    id: plan.bookmark.id,
    parentId: plan.bookmark.parentId,
    index: plan.bookmark.index,
    title: plan.bookmark.title,
    url: plan.bookmark.url,
    action: plan.action
  }));
  const createdAt = new Date().toISOString();
  let backupWritten = false;
  let previousBackup;
  // The previous undo snapshot is only replaced once the first bookmark is
  // really about to change, and the full list is stored first so an
  // interrupted run can still be undone. If nothing ends up changing, the
  // previous snapshot is put back.
  const ensureBackup = async () => {
    if (!backupWritten) {
      const stored = await chrome.storage.local.get(BACKUP_KEY);
      previousBackup = stored[BACKUP_KEY];
      await chrome.storage.local.set({ [BACKUP_KEY]: { createdAt, originals } });
      backupWritten = true;
    }
  };

  let organizerRoot;
  const folderCache = new Map();
  const mutatedIds = new Set();
  const failures = [];
  const results = {
    moved: 0,
    renamed: 0,
    deleted: 0,
    skipped: 0,
    failed: 0,
    failures
  };

  for (const plan of selected) {
    const label = plan.bookmark.title || plan.bookmark.url;
    try {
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

  if (backupWritten) {
    const applied = originals.filter((original) => mutatedIds.has(original.id));
    if (applied.length > 0) {
      await chrome.storage.local.set({ [BACKUP_KEY]: { createdAt, originals: applied } });
    } else if (previousBackup) {
      await chrome.storage.local.set({ [BACKUP_KEY]: previousBackup });
    } else {
      await chrome.storage.local.remove(BACKUP_KEY);
    }
  }

  return results;
}

export async function hasUndoBackup() {
  const stored = await chrome.storage.local.get(BACKUP_KEY);
  return Boolean(stored[BACKUP_KEY]?.originals?.length);
}

export async function undoLastBookmarkPlan() {
  const stored = await chrome.storage.local.get(BACKUP_KEY);
  const backup = stored[BACKUP_KEY];
  if (!backup?.originals?.length) {
    throw new Error("No bookmark changes are available to undo.");
  }

  // Restore by ascending original index. Each recorded index is a position in
  // the *original* folder layout, so when lower positions are put back first
  // every later item lands exactly where it used to be. (Reverse order puts
  // items at the wrong place whenever several siblings were moved or removed.)
  const restoreOrder = [...backup.originals].sort(
    (left, right) => (left.index ?? Infinity) - (right.index ?? Infinity)
  );
  const failedIds = new Set();
  for (const original of restoreOrder) {
    try {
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
      failedIds.add(original.id);
    }
  }

  if (failedIds.size > 0) {
    // Keep only what still needs restoring: retrying must not re-create the
    // bookmarks that were already brought back.
    await chrome.storage.local.set({
      [BACKUP_KEY]: {
        ...backup,
        originals: backup.originals.filter((original) => failedIds.has(original.id))
      }
    });
    throw new Error(`${failedIds.size} bookmark(s) could not be restored. The backup was kept for another attempt.`);
  }

  await chrome.storage.local.remove(BACKUP_KEY);
  return backup.originals.length;
}
