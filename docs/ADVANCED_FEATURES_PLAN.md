# Advanced Features Plan — Local Bookmark Organizer (target v1.8 → v1.9)

Audience: GitHub Copilot (implementer agent) and maintainers.
Baseline: v1.7.0 (MV3, vanilla ES modules, zero runtime deps, tests with `node --test`).

## 0. Non-negotiable constraints (read first)

These come from the existing invariants plus the v1.7.0 hardening. Every feature below must respect them.

1. **Analysis never mutates bookmarks.** Only the explicit Apply / Undo actions do.
2. **Deletions are off by default** and need `allowDeletion` + explicit consent, enforced inside
   `lib/chrome-bookmarks.js` (not only in the popup). Any new destructive action (e.g. removing empty
   folders) goes through the same gate.
3. **Local only.** Model endpoints are `http://localhost` / `127.0.0.1` only. Bookmark pages are never
   opened or fetched (the only exception is the opt-in backlog feature B1).
4. **Untrusted text.** Bookmark titles/URLs and model output are untrusted: sanitize with
   `lib/text-safety.js`, never `innerHTML`, only link `http(s)` URLs.
5. **Least privilege.** Current permissions are `bookmarks` + `storage`. Only the permissions listed
   per feature may be added. Keep the strict manifest CSP. No remote code, no new runtime dependencies.
6. **Stale-safe apply.** Apply re-checks each bookmark against its snapshot and skips changed ones.
7. **Single job writer.** `organizerJob` is written only through `lib/job-store.js`.
8. **Back-compat.** Existing exports in `lib/*.js` keep their signatures (add optional params only), so
   existing tests keep passing unchanged.
9. **Everything the user did not approve stays reversible:** each Apply writes an undo entry.

## 1. Pipeline after this plan

```
flatten → scope filter → protected-folder exclusion → duplicates (F6)
        → user rules (F3) → classification cache (F2) → LLM (only the remainder)
        → merge → confidence threshold (F4) → plan (stored in IndexedDB, F5)
```

Plan sources (`plan.source`): `llm`, `duplicate`, `rule`, `cache`, `user` (edited by hand), `local`, `fallback`.
`rule`, `cache` and `user` must be shown in the UI source label.

## 2. Release 1.8 — "Control & Speed" (implement together)

### D0. Technical debt (do first, needed by the rest)

- **D0.1 Localized root folders.** `stripChromeRootFolders` matches English titles only. At flatten time
  record each bookmark's root id (`"1"` bar, `"2"` other, `"3"` mobile) as `bookmark.rootId`, and
  provide `bookmark.folderPath` (path without the root folder). Use `folderPath` everywhere categories
  are derived (prompt `existingCategories`, `deduplicateFolderNames`, local classifier, merge). Keep
  `bookmark.path` for display and existing tests.
- **D0.2 IndexedDB layer** `lib/idb.js`: tiny promise wrapper (`openDb`, `get`, `put`, `delete`,
  `getAll`, `clear`, `transaction`), DB `bookmark-organizer` v1, stores: `plans`, `classifications`,
  `backups`, `suggestions`. Works in the service worker and the popup. All functions must tolerate
  IndexedDB being unavailable (return null / no-op, never throw into the UI).
- **D0.3 Settings schema versioning.** `organizerSettings.schemaVersion` + a `migrate()` step run at
  worker startup and popup init. Never lose existing settings.
- **D0.4 CI (optional).** `.github/workflows/ci.yml` running `node --check` on all JS and `npm test`,
  `permissions: contents: read`. Pin `actions/*` by commit SHA resolved with
  `git ls-remote --tags https://github.com/actions/<name>`; if not resolvable, skip and note it in the handoff.

### F1. Scope selection and protected folders

- **Scope** (popup, "Scope" control): Everything · Selected folder(s) · Bookmarks bar only ·
  Other bookmarks only · Not yet organized (not under `AI Organized`) · Added since a date.
  Folder picker shows the real tree (checkbox per folder, localized titles, collapsible).
- **Protected folders:** user marks folders that must never be touched. Everything inside (any depth)
  becomes `keep` with reason "Protected folder" and is never moved, renamed or deleted. The folder
  itself is never renamed/removed either.
- Storage: `organizerRules.protectedFolderIds: string[]`, `organizerSettings.scope`.
- **Defense in depth:** `applyBookmarkPlan` re-reads protected ids and skips any bookmark whose ancestor
  chain includes one (report as skipped: "protected folder"). Undo must not be blocked by protection.
- Worker: `sanitizeAnalysisConfig` whitelists the new scope fields (validate ids are strings, cap list
  length at 500, `sinceDate` is a finite number ≤ now).
- Files: new `lib/scope.js` (pure: `filterByScope(bookmarks, scope)`, `isProtected(bookmark, ids, parentMap)`),
  edit `lib/config.js`, `lib/analysis-engine.js`, `lib/chrome-bookmarks.js`, `popup.*`.

### F2. Classification cache and incremental runs

- Cache classifications per **normalized URL + title hash + model id + rulesVersion** in the
  `classifications` store: `{ key, action, title, folderPath, confidence, reason, ts, schemaVersion }`.
- Before calling the LLM, serve hits from cache (`source: "cache"`); only misses are batched.
  Show "N reused from cache, M sent to the model" in status and log.
- Invalidate on: model change, rules change (hash of rules+taxonomy+outputLanguage+maxDepth),
  schemaVersion bump, TTL 30 days. Settings button "Clear classification cache".
- **Never cache** `delete` decisions (they must always be re-evaluated) and never cache fallback/local results.
- Cached `folderPath` still passes `sanitizeDisplayText`/segment sanitizing when read back.
- Files: new `lib/classification-cache.js` (`cacheKey`, `readCached(bookmarks, ctx)`, `writeCached(plans, ctx)`,
  `clearCache()`), edit `lib/analysis-engine.js`.

### F3. User rules, taxonomy and output preferences

- **Domain/URL rules:** `{ id, match: { type: "domain"|"prefix"|"regex-safe", value }, folderPath: string[], renameTemplate? }`.
  Deterministic, evaluated before the LLM, `confidence: 1`, `source: "rule"`.
  Regex rules are **not** allowed (ReDoS); support only exact domain, subdomain suffix and URL prefix.
- **Taxonomy:** optional list of preferred folder paths. The prompt tells the model to prefer these
  and to create new categories only when none fits; `existingCategories` is merged with it.
- **Output prefs:** `outputLanguage` (en/fr/ar/auto), `maxDepth` (1–4, default 2), `maxFolders` (soft
  cap used in the prompt), `folderNameStyle` ("Title Case" | "as-is"). Enforce `maxDepth` after
  parsing in `normalizeModelActions` (truncate deeper paths), not only via the prompt.
- UI: "Rules" panel (list, add/edit/delete, import/export JSON). Validate every field; cap 200 rules.
- Files: new `lib/rules.js` (`validateRule`, `applyRules(bookmarks, rules)`, `rulesVersion(rules, prefs)`),
  edit `lib/llm-client.js` (prompt), `lib/bookmark-core.js`, `lib/config.js`, `popup.*`.

### F4. Plan editing, confidence threshold, folder view

- **Inline edit** per card: target folder path (autocomplete from existing + planned folders) and new
  title. Result is sanitized with `text-safety`, `source` becomes `"user"`, `confidence: 1`.
  An edit can change `move`↔`rename`↔`keep` but can never create a `delete`.
- **Bulk actions** on the filtered set: "Move all to folder…", "Keep all (unselect)", "Select by confidence ≥ X".
- **Confidence threshold** slider (default 0.6): items below it are *deselected by default* (not removed
  from the plan) and badged "Low confidence".
- **Folder view:** toggle List | Folders. Groups planned moves by target folder (count, collapse), so the
  user can review a whole category at once and rename a proposed folder (rewrites all its plans).
- Selection persistence (existing `organizerSelection`) must include edits: persist
  `edits: { [bookmarkId]: { title?, folderPath? } }` alongside `deselected`.
- Files: `popup.html/js/css` (extract plan-view code into `lib/plan-view.js` if popup.js grows past ~900 lines),
  new pure helpers in `lib/plan-edit.js` (`applyEdit`, `renameFolderInPlans`, `groupByFolder`).

### F5. Safety nets: backups, undo history, cleanup, plan store

- **Plan store → IndexedDB.** Move `plans` out of `organizerJob`. Job keeps `planCount` and `planRef`
  (job id). Popup/worker read plans through `lib/plan-store.js` (`savePlans`, `loadPlans`, `deletePlans`).
  Backward compatible: if a job still contains `plans`, use them. Fixes the ~10k bookmark quota risk.
- **Undo history:** replace the single `lastBookmarkBackup` with a stack of the last **5** entries in the
  `backups` store `{ id, createdAt, label, counts, originals }`. Undo pops the newest. UI lists entries
  (date, counts) read-only. Migrate a legacy `lastBookmarkBackup` once at startup. Keep
  `hasUndoBackup()` / `undoLastBookmarkPlan()` exports working.
- **Full backup export before Apply:** button "Download backup" → JSON of `chrome.bookmarks.getTree()`
  via Blob + `<a download>` (no `downloads` permission). Also "Export as HTML" (Netscape bookmark
  format) for portability. Offer an "Always download a backup before applying" checkbox (default on).
- **Empty-folder cleanup:** after Apply, list empty folders **inside `AI Organized` only**; removing them
  is a destructive action (same gate + consent) and is undoable (recreate folders with titles/indexes).
- Files: new `lib/idb.js`, `lib/plan-store.js`, `lib/export.js` (`toJson`, `toNetscapeHtml`),
  edit `lib/chrome-bookmarks.js`, `lib/job-store.js`, `lib/analysis-engine.js`, `popup.*`.
  Escape all text in the HTML export.

## 3. Release 1.9 — "Automation & Reach" (second run)

### F6. Near-duplicates and keeper policy
- Extend `normalizeBookmarkUrl`: ignore `http`/`https` difference, `www.`, trailing slash,
  `index.(html|php)`, default ports, fragment (keep existing tracking-param stripping).
- Keeper policy setting: oldest (default) · newest · already inside a preferred/taxonomy folder.
- New option (default **on**): "Move duplicates to `AI Organized / Duplicates (review)` instead of
  deleting". Deleting duplicates stays behind the deletion gate.
- Files: `lib/bookmark-core.js`, `lib/config.js`, popup settings.

### F7. Full-tab review mode
- "Open in a tab" button → `chrome.tabs.create({ url: chrome.runtime.getURL("popup.html?view=tab") })`
  (no new permission). `body.tab-view` layout: wider, taller list, two-column (filters left, list right),
  page size 200. The popup and tab share the same code and storage; both can be open (second one
  re-renders from storage events and ignores its own writes).
- Stretch (only if trivial): `sidePanel` permission + `chrome.sidePanel`. Skip if unsure of the API surface.

### F8. New-bookmark suggestions ("Inbox")
- Opt-in setting (default **off**). `chrome.bookmarks.onCreated` (ignore folders, ignore events during
  our own Apply via an `applyInProgress` flag in `chrome.storage.session`, ignore import: `onImportBegan/Ended`).
- Debounce 5 s, then ask the local model (or rules/cache first) for a folder using the existing taxonomy.
  Store `{ bookmarkId, folderPath, confidence, ts }` in `suggestions`. Show a badge count
  (`chrome.action.setBadgeText`) and an "Inbox" panel: Accept / Edit / Dismiss / Accept all.
  **Never auto-move.** Accept goes through `applyBookmarkPlan` (so stale checks, undo, protection apply).
- If the model is unreachable: use rules/cache only, otherwise do nothing silently.
- Files: new `lib/suggestions.js`, `lib/badge.js` (shared with F11), edit `background.js`.

### F9. i18n and RTL (en, fr, ar)
- `_locales/{en,fr,ar}/messages.json`, `default_locale: "en"`, `data-i18n` attributes in `popup.html`,
  helper `lib/i18n.js` (`t(key, substitutions)`), use `chrome.i18n.getMessage`.
- Worker messages that reach the UI (log lines, status) use message keys + params, not hard-coded English.
- RTL: set `<html dir>` from `chrome.i18n.getUILanguage()`; convert CSS to logical properties
  (`margin-inline-*`, `padding-inline-*`, `text-align: start`). Test visually with `ar`.
- Keep `lang` in sync. Do not translate model prompts; `outputLanguage` (F3) handles folder names.

### F10. Review reminders (no automation of changes)
- Permission `alarms`. Setting: off / weekly / monthly (default off). The alarm only counts bookmarks
  with `dateAdded > lastAnalysisAt` and shows a badge + popup banner "N new bookmarks since last analysis".
  It never runs an analysis and never changes bookmarks. No `notifications` permission.

## 4. Backlog (do NOT implement unless the owner explicitly asks)

- **B1. Dead-link check (opt-in).** Violates the "pages are never fetched" invariant and needs a CSP
  `connect-src` relaxation plus `optional_host_permissions`. If ever enabled: runtime permission request
  from a user gesture, HEAD with `credentials: "omit"`, concurrency ≤ 4, 8 s timeout, per-host delay,
  block private/loopback/link-local ranges and `.local`, results labelled heuristic, never auto-delete
  (default: move to `Needs review`), clear UI disclosure that sites see the user's IP.
- **B2.** Local embeddings clustering via `/v1/embeddings` to cut LLM calls.
- **B3.** Rules import/export sharing, Firefox port.

## 5. Manifest changes allowed by this plan

| Release | Change |
|---|---|
| 1.8 | none (IndexedDB and Blob downloads need no permission) |
| 1.9 | `default_locale` + `_locales`; `alarms` permission (F10). Nothing else. |

Bump `manifest.json` and `package.json` to `1.8.0` (and `1.9.0`). The CSP stays unchanged.

## 6. New message types (service worker)

Existing: `START_ANALYSIS`, `CANCEL_ANALYSIS`, `GET_ANALYSIS_STATUS`. Add only when needed:
`GET_SUGGESTIONS`, `DISMISS_SUGGESTION` (F8). Every handler: trusted sender check, input sanitized via
`lib/config.js`-style validators, bounded payload sizes.

## 7. Definition of done (per release)

- All files pass `node --check`; existing `npm test` still passes **without editing existing tests**.
- No new runtime dependencies; manifest diff limited to section 5.
- Every constraint in section 0 still holds (list any deliberate deviation in the handoff).
- README, `MAINTAINERS_GUIDE.md`, `.github/instructions/*.md` and the maintainer SKILL updated
  (new modules, storage keys, invariants such as "protected folders are enforced in apply").
- `docs/TEST_HANDOFF.md` written (format in the implementer agent file).
- Manual smoke checklist added to `docs/MANUAL_SMOKE_TEST.md` (load unpacked, analyze, edit, apply, undo, reopen).

## 8. Risks to call out in the PR description

- IndexedDB migration (plans/backups) — verify legacy data still loads.
- Cache correctness (stale classifications) — invalidation rules in F2.
- Protected folders must be enforced in three places: scope/plan creation, apply, suggestions.
- i18n touches every UI string; review `popup.html`, `popup.js`, `lib/*` message sites.
