# Local Bookmark Organizer — Maintainer Guide

This guide is the quick onboarding reference for engineers and agents editing the extension.

## Product behavior summary

- The extension analyzes bookmark metadata (title, URL, folder path) with a local OpenAI-compatible API.
- All analysis is **preview-only** until the user applies selected changes.
- Deletions are guarded by two gates:
  1. **Allow deletions (optional)** checkbox (default OFF)
  2. Explicit deletion confirmation before apply

When deletions are disabled, the extension must remain organization-only (move / rename / keep).

## Runtime architecture

### UI layer

- [popup.html](./popup.html) + [popup.js](./popup.js) + [popup.css](./popup.css)
- Handles settings, progress display, activity logs, plan review, and apply/undo actions.

### Analysis worker

- [background.js](./background.js) receives `START_ANALYSIS` and `CANCEL_ANALYSIS`.
- It starts [runAnalysis](./lib/analysis-engine.js) and persists job state in `chrome.storage.local.organizerJob`.

### Core modules

- [llm-client.js](./lib/llm-client.js): endpoint validation, model discovery, structured chat requests.
- [bookmark-core.js](./lib/bookmark-core.js): flattening tree, duplicate detection, JSON parsing, normalization, plan merge.
- [local-classifier.js](./lib/local-classifier.js): deterministic fallback categorization when model output is unusable.
- [chrome-bookmarks.js](./lib/chrome-bookmarks.js): applies move/rename/delete (with deletion gates and stale-plan checks) and supports undo snapshot restore.
- [job-store.js](./lib/job-store.js): the single serialized writer for `organizerJob`.
- [config.js](./lib/config.js): sanitizes analysis requests received by the worker.
- [text-safety.js](./lib/text-safety.js): strips spoofing characters from untrusted text; decides which URLs may be linked.
- [scope.js](./lib/scope.js): scope filtering and protected-folder checks.
- [rules.js](./lib/rules.js): rule validation/application and deterministic rules version hashing.
- [classification-cache.js](./lib/classification-cache.js): IndexedDB cache for reusable non-delete model classifications.
- [plan-store.js](./lib/plan-store.js): stores/retrieves large review plans in IndexedDB.
- [idb.js](./lib/idb.js): safe IndexedDB wrapper (returns null/no-op when unavailable).
- [plan-edit.js](./lib/plan-edit.js): user edit helpers for inline plan editing and folder-group rename.
- [export.js](./lib/export.js): backup export to JSON and Netscape HTML.

## Safety invariants (must preserve)

1. **No bookmark changes during analysis**.
2. **Deletion mode OFF** must produce no executable delete actions.
3. Apply still requires explicit deletion consent when deletions are selected.
4. Local fallback is allowed, but never bypasses user review/apply.
5. Only localhost endpoints are accepted.
6. `applyBookmarkPlan` refuses deletions unless called with both `allowDeletion` and `deleteConsent`
   (the UI gates are not enough on their own).
7. Apply re-checks each bookmark against its analysis snapshot and skips anything that changed.
8. Model output and bookmark text are untrusted: sanitize before display or write-back, and only
   link `http(s)` URLs.
9. Write `organizerJob` only through `lib/job-store.js`; never add another read-modify-write path.
10. Keep the manifest minimal: no new permissions or CSP relaxations without a documented reason
    (`tests/security.test.js` pins them).
11. Protected folders (`organizerRules.protectedFolderIds`) are enforced in both planning and apply.
12. Plans are stored by reference (`planRef`) in IndexedDB when available; `organizerJob` keeps metadata.
13. Undo is a stack (max 5 entries) and includes destructive empty-folder cleanup actions.

## Model reliability strategy

1. Request compact JSON schema output with reduced reasoning.
2. Parse strict JSON first, then salvage complete row objects from truncated output.
3. Retry once with smaller sub-batches.
4. If model remains unusable, switch remaining batches to deterministic local classification.

## Common edit recipes

### Add a new category rule

Edit [local-classifier.js](./lib/local-classifier.js):
- Add host + keyword signals in `CATEGORY_RULES`.
- Keep categories short and user-readable.
- Avoid aggressive deletes in local rules.

### Change deletion behavior

You must update all of:
- [popup.js](./popup.js) (checkbox policy and selection logic)
- [analysis-engine.js](./lib/analysis-engine.js) (`allowDeletion` propagation)
- [llm-client.js](./lib/llm-client.js) (prompt/schema action set)
- [local-classifier.js](./lib/local-classifier.js) (delete gating)
- [chrome-bookmarks.js](./lib/chrome-bookmarks.js) (apply-time gate enforcement and cleanup gate)

## Test commands

```powershell
cd chrome-bookmark-organizer
npm test
node --check popup.js
node --check background.js
node --check lib/analysis-engine.js
node --check lib/llm-client.js
```

Run these after behavior changes; do not skip tests for deletion-path edits.
