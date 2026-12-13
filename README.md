# Local Bookmark Organizer

A Chrome Manifest V3 extension that reads bookmark metadata, detects duplicates locally, and uses a
local OpenAI-compatible LLM to propose bookmark folders, cleaner titles, and safe removals.

## Release 1.8 highlights

- Scope controls: analyze everything, selected folders, root-specific scopes, not-yet-organized, or since-date.
- Protected folders: anything under protected folder IDs is forced to keep and skipped again at apply time.
- Rule-first pipeline: domain/prefix rules, taxonomy hints, output preferences, and confidence threshold review.
- Classification cache: reusable non-delete model decisions are cached for 30 days and reused on incremental runs.
- Plan editing: inline folder/title edits, bulk move/keep actions, folder-grouped review mode, and persisted edits.
- Safety nets: IndexedDB plan store, undo stack (last 5), backup export (JSON/HTML), optional empty-folder cleanup.

## Privacy model

- Bookmark titles, URLs, and folder names are sent only to `localhost` or `127.0.0.1`.
- The extension never opens, fetches, or tests bookmark destinations.
- No data is uploaded to a hosted model or remote service.
- Changes are not applied until they are reviewed and selected.
- Deletions are disabled by default; you must enable **Allow deletions** and confirm removals.
- A local undo snapshot is stored for the most recent apply operation.

## Security model

- **Least privilege:** the extension requests only `bookmarks` and `storage`, plus host access to
  `localhost` / `127.0.0.1`. It has no content scripts, no externally connectable pages, and no
  access to browsing history or tabs' contents.
- **Strict CSP:** extension pages allow only their own scripts and may connect only to
  `http://localhost:*` and `http://127.0.0.1:*`. No inline script, `eval`, or remote code.
- **Hardened local requests:** requests omit cookies and referrers, refuse redirects, and reject
  responses larger than 2 MB.
- **Untrusted text:** bookmark titles/URLs are untrusted (the prompt tells the model so), and
  model output is stripped of control and bidirectional-override characters before it is shown or
  written back. Bookmarks with non-web URLs (`javascript:`, `data:`, `file:` …) are listed but
  never rendered as clickable links.
- **Deletion gates are enforced where the change happens:** `applyBookmarkPlan` itself refuses to
  delete unless deletions are enabled *and* confirmed, not only the popup.
- **No stale overwrites:** just before applying, every bookmark is compared with the snapshot the
  plan was built from. Anything edited, moved, or removed since the analysis is skipped, and a
  duplicate is not deleted if the bookmark it duplicates is gone.
- Only the extension's own pages can send messages to the background worker, and the worker
  re-validates every request.

The model cannot reliably determine whether a page is live or obsolete from its URL alone. Review every
suggested deletion, especially when a local model is configured with a low-quality or small context
window.

## Local server setup

The endpoint field accepts any `localhost` or `127.0.0.1` port. The extension includes presets for
both common OpenAI-compatible endpoints:

| Server | Default API base URL |
|---|---|
| LM Studio | `http://localhost:1234/v1` |
| llama.cpp `llama-server` | `http://localhost:8080/v1` |

For long bookmark lists, analysis runs directly in the extension's Manifest V3 background service
worker, so the popup can be closed. The recommended model batch size is 10 bookmarks. A stalled model
request reports a heartbeat every 15 seconds and, after 120 seconds, is retried with smaller batches.
The organizer requests a compact JSON schema and explicitly disables visible Qwen reasoning. If the
model still returns truncated or invalid output, the extension salvages complete rows, retries once
at a smaller batch size, and switches to deterministic local URL/title organization after two
unusable batches instead of waiting indefinitely.

### LM Studio

1. Install and load a chat model in LM Studio.
2. Start the **Local Server**.
3. Set the server URL to `http://localhost:1234/v1`.
4. Enable CORS for browser access if LM Studio requires it. The extension uses normal extension host
   permissions, but some local-server builds still expose a configurable CORS setting.
5. Open the extension popup and use **Test connection**.

### llama.cpp

1. Start `llama-server` with your GGUF model on port 8080.
2. Confirm the model has an OpenAI-compatible server route at `http://localhost:8080/v1`.
3. Choose the **llama.cpp — localhost:8080/v1** preset in the extension.
4. Select **Test connection**.

Other OpenAI-compatible local servers and custom ports also work when they expose:

- `GET /v1/models`
- `POST /v1/chat/completions`

If the endpoint does not provide `/models`, enter the loaded model ID manually.

## Install in Chrome

1. Open `chrome://extensions`.
2. Turn on **Developer mode**.
3. Select **Load unpacked**.
4. Select this `chrome-bookmark-organizer` directory.
5. Pin **Local Bookmark Organizer** from the Chrome extensions menu.

## Use

1. Open the extension popup.
2. Confirm the local API URL and optionally a model ID.
3. Decide whether to enable **Allow deletions (optional)**.
   - Unchecked (default): organization-only mode (move/rename/keep, no deletions)
   - Checked: deletion proposals are allowed, but still require final confirmation before apply
4. Select **Analyze bookmarks**.
5. You may close the popup. Analysis continues in the extension background and progress is saved.
6. Reopen the popup to resume the live progress view or review the completed plan.
7. Review the proposed actions. By default only changes are listed; use **Show** to browse
   unchanged bookmarks or a single kind of action, and **Filter** to search. Long lists load 100
   cards at a time (**Show more**). Links open in a background tab so the popup stays open.
8. Uncheck anything that should remain unchanged. Your selection is remembered if the popup closes.
9. If removals are selected, check the explicit deletion confirmation.
10. Select **Apply selected changes**.

### New review controls in 1.8

- Use **Scope and protected folders** to narrow analysis and freeze sensitive areas.
- Add **Rules, taxonomy, and output preferences** to steer categories before the model runs.
- During review, use **Confidence threshold**, **Folder view**, and inline **Save edit** controls.
- In **Safety nets**, download a full bookmark backup (JSON or Netscape HTML) before applying.

If an older run is still shown as active after updating the extension, reload the unpacked extension
once at `chrome://extensions`, reopen the popup, stop that stale run if needed, and start a fresh one.

Use **Stop analysis** to cancel a running background job. Cancellation aborts the active local model
request when supported by the browser. No bookmark changes are made during analysis or cancellation.

The **Activity log** records timestamps for bookmark scanning, model connection, duplicate detection,
batch submission, retry splitting, completion, apply, and undo operations. The log is persisted while
the popup is closed and can be copied or cleared. It intentionally reports observable execution steps,
not hidden model chain-of-thought.

After applying, the plan is marked as consumed and will not be offered again. If some bookmarks
were skipped (changed since the analysis) or failed, the result says how many and the activity log
lists them. The popup follows your system light/dark theme.

Organized bookmarks are moved in place under **Other bookmarks → AI Organized** (found by Chrome's
stable folder id, so it also works in non-English browsers). Existing bookmark
folders are not deleted. Empty-folder cleanup is limited to empty folders inside **AI Organized** and
uses the same deletion gates. The last five operations can be restored from **Undo last changes**.

## Contributor docs

- Implementation guide: [MAINTAINERS_GUIDE.md](./MAINTAINERS_GUIDE.md)
- Auto-loaded coding rule: [.github/instructions/chrome-bookmark-organizer.instructions.md](./.github/instructions/chrome-bookmark-organizer.instructions.md)
- Reusable maintainer skill: [.github/skills/chrome-bookmark-organizer-maintainer/SKILL.md](./.github/skills/chrome-bookmark-organizer-maintainer/SKILL.md)

## Test

No package installation is required.

```powershell
npm test
```

The tests cover duplicate normalization, bookmark-tree flattening, model-response parsing, batch
behavior, plan merging, cancellation, direct background-worker startup, the manifest's
permissions and CSP, endpoint validation, text sanitization, the apply/undo flow against an
in-memory bookmark tree (deletion gates, stale-plan skipping, partial failures, undo ordering), and
serialized job updates.

If a local model returns malformed JSON, the extension first removes harmless trailing commas. If the
response is still invalid or truncated, the background analyzer recursively retries smaller bookmark
batches. A single bookmark that repeatedly produces invalid output is kept unchanged rather than
blocking the entire plan.
