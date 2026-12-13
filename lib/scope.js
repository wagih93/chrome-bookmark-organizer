function asFolderSet(folderIds) {
  if (!Array.isArray(folderIds)) {
    return new Set();
  }
  return new Set(folderIds.filter((id) => typeof id === "string"));
}

function isDescendantOf(parentId, candidateIds, parentMap) {
  let cursor = parentId;
  while (cursor) {
    if (candidateIds.has(cursor)) {
      return true;
    }
    cursor = parentMap.get(cursor) ?? null;
  }
  return false;
}

function isAddedSince(bookmark, sinceDate) {
  if (!Number.isFinite(sinceDate) || sinceDate <= 0) {
    return true;
  }
  return Number(bookmark.dateAdded ?? 0) >= sinceDate;
}

export function filterByScope(bookmarks, scope = {}, parentMap = new Map()) {
  const mode = typeof scope.mode === "string" ? scope.mode : "everything";
  const folderIds = asFolderSet(scope.folderIds);
  const sinceDate = Number(scope.sinceDate);
  return bookmarks.filter((bookmark) => {
    if (!isAddedSince(bookmark, sinceDate)) {
      return false;
    }

    if (mode === "bookmarks-bar-only") {
      return bookmark.rootId === "1";
    }
    if (mode === "other-bookmarks-only") {
      return bookmark.rootId === "2";
    }
    if (mode === "selected-folders") {
      return folderIds.size > 0 && isDescendantOf(bookmark.parentId, folderIds, parentMap);
    }
    if (mode === "not-yet-organized") {
      return (bookmark.folderPath?.[0] ?? "") !== "AI Organized";
    }
    return true;
  });
}

export function isProtected(bookmark, protectedIds, parentMap = new Map()) {
  const set = protectedIds instanceof Set ? protectedIds : asFolderSet(protectedIds);
  if (set.size === 0) {
    return false;
  }
  return isDescendantOf(bookmark.parentId, set, parentMap);
}
