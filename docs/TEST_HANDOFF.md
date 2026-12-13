# Test handoff for Release 1.8

## D0.1 Localized roots + folderPath

### Public modules/functions
- `flattenBookmarks(tree)` in `lib/bookmark-core.js`
- `deduplicateFolderNames(paths)` in `lib/bookmark-core.js`
- `normalizeModelActions(payload, expectedBookmarks, options?)` in `lib/bookmark-core.js`
- `mergeBookmarkPlans(bookmarks, duplicateActions, modelActions)` in `lib/bookmark-core.js`

### Storage keys touched
- None directly.

### Invariants to test
- `bookmark.path` remains display-safe/legacy-compatible.
- `bookmark.rootId` and `bookmark.folderPath` are present for bookmarks and folders.
- Category derivation uses `folderPath`, not English root folder titles.

### Edge cases handled
- Unknown root names/localized root labels.
- Legacy plan/bookmark entries without `folderPath` fallback to previous behavior.

---

## D0.2 IndexedDB layer

### Public modules/functions
- `openDb()`
- `transaction(storeName, mode, callback)`
- `get(storeName, key)`
- `put(storeName, value, key?)`
- `delete(storeName, key)` (exported alias)
- `getAll(storeName)`
- `clear(storeName)`
  from `lib/idb.js`.

### Storage keys/stores
- IndexedDB DB: `bookmark-organizer` v1
- Stores: `plans`, `classifications`, `backups`, `suggestions`

### Invariants to test
- All methods are safe no-throw when IndexedDB is unavailable.
- Stores are created once at upgrade and reused in popup/background contexts.

### Edge cases handled
- Missing IndexedDB in tests/service worker cold start.
- Missing stores or transaction failures return `null` safely.

---

## D0.3 Settings schema versioning

### Public modules/functions
- `sanitizeAnalysisConfig(raw)`
- `sanitizeSettings(raw)`
- `sanitizeRulesSettings(raw)`
- `migrateSettings()`
  in `lib/config.js`.

### Storage keys
- `organizerSettings`
- `organizerRules`

### Invariants to test
- Existing values are preserved and normalized.
- `organizerSettings.schemaVersion` is written.
- New scope/rule/prefs fields are bounded and sanitized.

### Edge cases handled
- Old settings with missing keys.
- Invalid types and oversized arrays.

---

## F1 Scope + protected folders

### Public modules/functions
- `filterByScope(bookmarks, scope, parentMap?)`
- `isProtected(bookmark, protectedIds, parentMap?)`
  in `lib/scope.js`.
- Protected enforcement in `applyBookmarkPlan(plans, options?)` in `lib/chrome-bookmarks.js`.

### Storage keys
- `organizerSettings.scope`
- `organizerRules.protectedFolderIds`

### Invariants to test
- Scope filtering is applied before duplicate/rule/model classification.
- Protected bookmarks become keep in analysis.
- Apply skips protected-folder bookmarks even if selected.
- Undo is not blocked by protected-folder logic.

### Edge cases handled
- Empty/invalid scope config.
- Ancestor-chain protection with deep nesting.

---

## F2 Classification cache

### Public modules/functions
- `cacheKey(bookmark, ctx)`
- `readCached(bookmarks, ctx)`
- `writeCached(plans, ctx)`
- `clearCache()`
  in `lib/classification-cache.js`.

### Storage keys/stores
- IndexedDB `classifications` store.

### Invariants to test
- Cache key includes normalized URL + title hash + model + rules version.
- Only LLM non-delete decisions are cached.
- `source: "cache"` is used for reused entries.
- TTL (30 days), model/rules/schema mismatch invalidates cache.

### Edge cases handled
- Corrupt/partial cache rows.
- Missing IDB store gracefully falls back to model path.

---

## F3 Rules, taxonomy, output preferences

### Public modules/functions
- `validateRule(rawRule)`
- `applyRules(bookmarks, rules?)`
- `rulesVersion(rules?, prefs?)`
  in `lib/rules.js`.
- Prompt/payload handling in `classifyBookmarkBatch(...)` in `lib/llm-client.js`.

### Storage keys
- `organizerRules.rules`
- `organizerRules.taxonomy`
- `organizerRules.outputLanguage`
- `organizerRules.maxDepth`
- `organizerRules.maxFolders`
- `organizerRules.folderNameStyle`

### Invariants to test
- Only `domain` and `prefix` rules are accepted.
- Rules run before cache/model.
- Max depth is enforced in parsed actions, not prompt-only.
- Folder/title text remains sanitized.

### Edge cases handled
- Invalid rules and oversized lists (>200) rejected in UI.
- Unsupported rule types ignored safely.

---

## F4 Plan editing + threshold + folder view

### Public modules/functions
- `applyEdit(plan, edit?)`
- `renameFolderInPlans(plans, fromFolderPath, toFolderPath)`
- `groupByFolder(plans)`
  in `lib/plan-edit.js`.

### Storage keys
- `organizerSelection` now persists:
  - `deselected: string[]`
  - `edits: { [bookmarkId]: { title?, folderPath? } }`
  - `confidenceThreshold: number`
  - `completedAt: number`

### Invariants to test
- User edits force `source: "user"` + `confidence: 1`.
- Edit cannot create `delete`.
- Low-confidence items are deselected by default.
- Folder-group rename rewrites all matching planned destinations.

### Edge cases handled
- Invalid edited folder/title values are sanitized.
- Reopen popup preserves edits and selection state.

---

## F5 Plan store, undo stack, backups, cleanup

### Public modules/functions
- `savePlans(planRef, plans)`, `loadPlans(planRef)`, `deletePlans(planRef)` in `lib/plan-store.js`.
- `applyBookmarkPlan(plans, options?)`, `hasUndoBackup()`, `undoLastBookmarkPlan()`
- `listUndoBackups()`
- `listEmptyOrganizedFolders()`
- `removeEmptyOrganizedFolders(options?)`
  in `lib/chrome-bookmarks.js`.
- `toJson(tree)`, `toNetscapeHtml(tree)` in `lib/export.js`.

### Storage keys/stores
- `organizerJob.planRef`
- `organizerJob.planCount`
- IndexedDB `plans` store
- IndexedDB `backups` store
- Fallback stack key: `bookmarkUndoStack`
- Legacy mirror key: `lastBookmarkBackup`

### Invariants to test
- Job stores plan metadata; popup loads plans by `planRef` (fallback to embedded plans).
- Undo stack keeps last 5 entries.
- Legacy `lastBookmarkBackup` compatibility is retained.
- Netscape HTML export escapes all text.
- Empty-folder cleanup only targets empty folders inside `AI Organized` and uses deletion gates.

### Edge cases handled
- IDB unavailable fallback remains functional.
- Partial undo restores successful entries and keeps only failed remainder.
- Apply with no mutations keeps previous backup intact.

---

## Needed updates to `tests/helpers/fake-chrome.js`

No changes are required for current tests to pass.

For future 1.8+ tests, optional helper additions would help:
- optional `bookmarks.removeTree`
- optional IndexedDB shim hooks
- optional richer `storage.local.get` multi-key behavior

---

## Existing tests requiring updates

None.

---

## Ambiguous plan decisions made during implementation

1. `regex-safe` rules are intentionally rejected (kept to domain/prefix only) to satisfy the no-RegExp safety requirement.
2. `organizerJob` keeps embedded `plans` only as fallback when IndexedDB plan store is unavailable (for compatibility and tests).
3. "Always download backup before applying" auto-download performs JSON backup; HTML remains explicitly available via manual button.
4. Empty-folder cleanup is exposed as an explicit button and uses deletion mode + consent gate before execution.
