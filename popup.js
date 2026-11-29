import { planSearchText } from "./lib/bookmark-core.js";
import { formatLogEntry } from "./lib/job-log.js";
import { readJob, updateJob } from "./lib/job-store.js";
import {
  testLocalConnection,
  validateLocalEndpoint
} from "./lib/llm-client.js";
import {
  applyBookmarkPlan,
  hasUndoBackup,
  undoLastBookmarkPlan
} from "./lib/chrome-bookmarks.js";
import { isOpenableUrl } from "./lib/text-safety.js";

const SELECTION_KEY = "organizerSelection";
const PAGE_SIZE = 100;
const FILTER_DEBOUNCE_MS = 120;
const SELECTION_SAVE_DEBOUNCE_MS = 300;

const ACTION_LABELS = {
  keep: "Keep",
  move: "Move",
  rename: "Rename",
  delete: "Remove"
};

const DEFAULT_EMPTY_STATE = {
  title: "Ready for a local review",
  text: "Start analysis to receive a safe, editable plan. Nothing changes until you apply it."
};

const elements = {
  serverPreset: document.querySelector("#serverPresetInput"),
  job: document.querySelector("#jobBadge"),
  settingsDetails: document.querySelector("#settingsDetails"),
  endpoint: document.querySelector("#endpointInput"),
  endpointError: document.querySelector("#endpointError"),
  model: document.querySelector("#modelInput"),
  allowDeletion: document.querySelector("#allowDeletionInput"),
  test: document.querySelector("#testButton"),
  saveSettings: document.querySelector("#saveSettingsButton"),
  analyze: document.querySelector("#analyzeButton"),
  undo: document.querySelector("#undoButton"),
  batchSize: document.querySelector("#batchSizeInput"),
  cancel: document.querySelector("#cancelButton"),
  connection: document.querySelector("#connectionBadge"),
  status: document.querySelector("#status"),
  progressRow: document.querySelector("#progressRow"),
  progress: document.querySelector("#progress"),
  progressLabel: document.querySelector("#progressLabel"),
  backgroundHint: document.querySelector("#backgroundHint"),
  activityPanel: document.querySelector("#activityPanel"),
  activityCount: document.querySelector("#activityCount"),
  activityLog: document.querySelector("#activityLog"),
  copyLog: document.querySelector("#copyLogButton"),
  clearLog: document.querySelector("#clearLogButton"),
  empty: document.querySelector("#emptyState"),
  results: document.querySelector("#results"),
  totalCount: document.querySelector("#totalCount"),
  keepCount: document.querySelector("#keepCount"),
  moveCount: document.querySelector("#moveCount"),
  deleteCount: document.querySelector("#deleteCount"),
  filter: document.querySelector("#filterInput"),
  actionFilter: document.querySelector("#actionFilterInput"),
  selectAll: document.querySelector("#selectAllInput"),
  listSummary: document.querySelector("#listSummary"),
  list: document.querySelector("#planList"),
  noMatches: document.querySelector("#noMatches"),
  showMore: document.querySelector("#showMoreButton"),
  template: document.querySelector("#planItemTemplate"),
  consentLabel: document.querySelector("#deleteConsentLabel"),
  consent: document.querySelector("#deleteConsentInput"),
  selectionSummary: document.querySelector("#selectionSummary"),
  apply: document.querySelector("#applyButton")
};

let plans = [];
let busy = false;
let currentLogs = [];
let renderedLogCount = 0;
let renderedLogFirstTimestamp = 0;
let renderedLogSignature = "";
let renderedCompletedAt = 0;
let previousJobStatus = "idle";
let visibleLimit = PAGE_SIZE;
let filterTimer = null;
let selectionTimer = null;
let lastWriteStamp = 0;
// Job writes made by this popup are stamped so the storage listener can skip
// their echo: the popup already updated its own UI, and repainting mid-apply
// would flicker the status line and re-enable the Apply button.
const selfWrites = new Set();

// ---------------------------------------------------------------- helpers

function setBusy(value) {
  busy = value;
  elements.analyze.disabled = value;
  elements.test.disabled = value;
  elements.saveSettings.disabled = value;
  elements.clearLog.disabled = value;
  elements.undo.disabled = value || !elements.undo.dataset.available;
  elements.apply.disabled = value || !canApply();
  elements.cancel.disabled = false;
}

function syncServerPreset() {
  const endpoint = elements.endpoint.value.trim().replace(/\/$/, "");
  if (endpoint === "http://localhost:1234/v1") {
    elements.serverPreset.value = "lmstudio";
  } else if (endpoint === "http://localhost:8080/v1") {
    elements.serverPreset.value = "llamacpp";
  } else {
    elements.serverPreset.value = "custom";
  }
}

// Errors are announced assertively; everything else politely.
function setStatus(message, kind = "") {
  elements.status.textContent = message;
  elements.status.className = `status ${kind}`.trim();
  elements.status.setAttribute("role", kind === "error" ? "alert" : "status");
  elements.status.hidden = !message;
}

function setConnection(message, kind) {
  elements.connection.textContent = message;
  elements.connection.className = `badge ${kind}`;
}

function setProgress(value, max = 100) {
  elements.progress.max = max;
  elements.progress.value = value;
  elements.progressRow.hidden = false;
  const percent = max > 0 ? Math.max(0, Math.min(100, Math.round((value / max) * 100))) : 0;
  elements.progressLabel.textContent = `${percent}%`;
}

function showEndpointError(message) {
  elements.endpoint.setAttribute("aria-invalid", "true");
  elements.endpointError.textContent = message;
  elements.endpointError.hidden = false;
  elements.settingsDetails.open = true;
  elements.endpoint.focus();
}

function clearEndpointError() {
  elements.endpoint.removeAttribute("aria-invalid");
  elements.endpointError.textContent = "";
  elements.endpointError.hidden = true;
}

// Returns the normalized endpoint, or null after surfacing the problem on the
// field itself (not only in the status bar) so the user knows what to fix.
function readValidEndpoint() {
  try {
    const endpoint = validateLocalEndpoint(elements.endpoint.value.trim());
    clearEndpointError();
    return endpoint;
  } catch (error) {
    const message = error instanceof TypeError
      ? "Enter a full URL such as http://localhost:1234/v1."
      : error.message;
    showEndpointError(message);
    setStatus(message, "error");
    return null;
  }
}

function settings() {
  return {
    serverPreset: elements.serverPreset.value,
    endpoint: elements.endpoint.value.trim(),
    model: elements.model.value.trim(),
    allowDeletion: elements.allowDeletion.checked,
    batchSize: Number(elements.batchSize.value)
  };
}

function isDeletionEnabled() {
  return elements.allowDeletion.checked;
}

// ------------------------------------------------------- selection state

function isSelectable(plan) {
  return plan.action !== "keep" && (plan.action !== "delete" || isDeletionEnabled());
}

function getSelectedChanges() {
  return plans.filter((plan) => plan.selected && isSelectable(plan));
}

function canApply() {
  const changes = getSelectedChanges();
  return changes.length > 0
    && (!changes.some((plan) => plan.action === "delete") || elements.consent.checked);
}

function plural(count, word) {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function updateSelectionState() {
  const changes = getSelectedChanges();
  const counts = { move: 0, rename: 0, delete: 0 };
  for (const plan of changes) {
    counts[plan.action] += 1;
  }

  if (changes.length === 0) {
    elements.selectionSummary.textContent = "No changes selected";
    elements.apply.textContent = "Apply selected changes";
  } else {
    const parts = [
      counts.move && `${counts.move} to move`,
      counts.rename && `${counts.rename} to rename`,
      counts.delete && `${counts.delete} to remove`
    ].filter(Boolean);
    elements.selectionSummary.textContent = `${plural(changes.length, "change")} selected · ${parts.join(" · ")}`;
    elements.apply.textContent = `Apply ${plural(changes.length, "change")}`;
  }

  elements.consentLabel.hidden = counts.delete === 0;
  if (counts.delete === 0) {
    elements.consent.checked = false;
  }
  // The button only turns red when it can actually delete something.
  elements.apply.classList.toggle("danger", counts.delete > 0);
  elements.apply.classList.toggle("primary", counts.delete === 0);
  elements.apply.disabled = busy || !canApply();
}

function applyDeletionPolicyToPlans() {
  if (isDeletionEnabled()) {
    return;
  }
  for (const plan of plans) {
    if (plan.action === "delete") {
      plan.selected = false;
    }
  }
  elements.consent.checked = false;
}

// The selection lives in memory, and the popup closes whenever it loses focus.
// Persisting which items were unchecked keeps a long review from being lost.
function scheduleSelectionSave() {
  clearTimeout(selectionTimer);
  selectionTimer = setTimeout(saveSelection, SELECTION_SAVE_DEBOUNCE_MS);
}

async function saveSelection() {
  if (!renderedCompletedAt) {
    return;
  }
  const deselected = plans
    .filter((plan) => plan.action !== "keep" && !plan.selected)
    .map((plan) => plan.id);
  try {
    await chrome.storage.local.set({
      [SELECTION_KEY]: { completedAt: renderedCompletedAt, deselected }
    });
  } catch {
    // Persisting the selection is best effort.
  }
}

async function loadSelection(completedAt) {
  try {
    const stored = await chrome.storage.local.get(SELECTION_KEY);
    const entry = stored[SELECTION_KEY];
    if (entry?.completedAt === completedAt && Array.isArray(entry.deselected)) {
      return new Set(entry.deselected);
    }
  } catch {
    // Fall back to the default selection.
  }
  return new Set();
}

// ------------------------------------------------------------- rendering

function getFilteredPlans() {
  const query = elements.filter.value.trim().toLowerCase();
  const mode = elements.actionFilter.value;
  return plans.filter((plan) => {
    if (mode === "changes" ? plan.action === "keep" : mode !== "all" && plan.action !== mode) {
      return false;
    }
    return !query || plan.searchText.includes(query);
  });
}

function formatConfidence(confidence) {
  return `${Math.round(confidence * 100)}% confidence`;
}

function sourceLabel(source) {
  return source === "duplicate"
    ? "detected locally"
    : source === "local"
      ? "local fallback rules"
      : source === "fallback"
        ? "safe fallback"
        : "local LLM";
}

function hostnameOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

// Open bookmarks in a background tab so the popup stays open (a normal link
// click would close it and discard the reviewer's place in the list).
function openInBackgroundTab(event, url) {
  if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
    return;
  }
  if (typeof chrome.tabs?.create !== "function") {
    return;
  }
  event.preventDefault();
  Promise.resolve(chrome.tabs.create({ url, active: false })).catch(() => {});
}

function renderPlan(plan) {
  const node = elements.template.content.firstElementChild.cloneNode(true);
  const checkbox = node.querySelector(".action-checkbox");
  let link = node.querySelector(".bookmark-link");
  const badge = node.querySelector(".action-badge");
  const path = node.querySelector(".plan-path");
  const reason = node.querySelector(".plan-reason");
  const meta = node.querySelector(".plan-meta");
  const deletionSuppressed = plan.action === "delete" && !isDeletionEnabled();
  const heading = plan.title !== plan.bookmark.title
    ? `${plan.bookmark.title} → ${plan.title}`
    : plan.bookmark.title;

  node.classList.toggle("keep", plan.action === "keep");
  node.classList.toggle("deselect", !plan.selected);
  checkbox.checked = plan.selected && !deletionSuppressed;
  checkbox.disabled = plan.action === "keep" || deletionSuppressed;
  checkbox.setAttribute("aria-label", `Select ${ACTION_LABELS[plan.action].toLowerCase()} for ${plan.bookmark.title}`);
  checkbox.addEventListener("change", () => {
    plan.selected = checkbox.checked;
    node.classList.toggle("deselect", !plan.selected);
    updateSelectionState();
    updateSelectAllState();
    scheduleSelectionSave();
  });

  if (isOpenableUrl(plan.bookmark.url)) {
    link.href = plan.bookmark.url;
    link.addEventListener("click", (event) => openInBackgroundTab(event, plan.bookmark.url));
  } else {
    // javascript:, data:, file:, chrome: ... bookmarks are shown but never linked.
    const label = document.createElement("span");
    label.className = "bookmark-link";
    link.replaceWith(label);
    link = label;
  }
  link.textContent = heading;
  link.dir = "auto";
  link.title = plan.bookmark.url;

  badge.textContent = ACTION_LABELS[plan.action];
  badge.classList.add(plan.action);

  const currentFolder = plan.bookmark.path.join(" / ") || "Root";
  const targetFolder = plan.folderPath.join(" / ") || "Unchanged";
  path.dir = "auto";
  path.textContent = plan.action === "move"
    ? `${currentFolder} → AI Organized / ${targetFolder}`
    : plan.action === "delete"
      ? `${currentFolder} · ${deletionSuppressed ? "deletion disabled (organization-only mode)" : "will be removed"}`
      : currentFolder;
  reason.dir = "auto";
  reason.textContent = deletionSuppressed
    ? `${plan.reason} (Not applied unless "Allow deletions" is enabled.)`
    : plan.reason;
  meta.textContent = [
    hostnameOf(plan.bookmark.url),
    formatConfidence(plan.confidence),
    sourceLabel(plan.source)
  ].filter(Boolean).join(" · ");

  return node;
}

function updateSelectAllState(filtered = getFilteredPlans()) {
  const selectable = filtered.filter(isSelectable);
  elements.selectAll.disabled = selectable.length === 0;
  elements.selectAll.checked = selectable.length > 0 && selectable.every((plan) => plan.selected);
  elements.selectAll.indeterminate = selectable.some((plan) => plan.selected) && !elements.selectAll.checked;
}

function describeNoMatches() {
  if (elements.filter.value.trim()) {
    return "No bookmarks match this search. Try different words or another “Show” option.";
  }
  if (elements.actionFilter.value === "changes") {
    return "No changes were proposed. Choose “Everything” in “Show” to browse all bookmarks.";
  }
  return "No bookmarks in this category.";
}

function updateListFooter(filtered, renderedCount) {
  elements.noMatches.hidden = filtered.length > 0;
  elements.noMatches.textContent = filtered.length > 0 ? "" : describeNoMatches();
  elements.listSummary.textContent = filtered.length > 0
    ? `Showing ${renderedCount} of ${filtered.length}`
    : "";
  const remaining = filtered.length - renderedCount;
  elements.showMore.hidden = remaining <= 0;
  elements.showMore.textContent = `Show ${Math.min(PAGE_SIZE, Math.max(remaining, 0))} more`;
}

// Only one page of cards is built at a time: with thousands of bookmarks the
// full list took long to build and re-build on every keystroke.
function renderPlans() {
  const filtered = getFilteredPlans();
  const page = filtered.slice(0, visibleLimit);
  elements.list.replaceChildren(...page.map(renderPlan));

  updateListFooter(filtered, page.length);
  updateSelectAllState(filtered);
  updateSelectionState();
}

function resetListAndRender() {
  visibleLimit = PAGE_SIZE;
  elements.list.scrollTop = 0;
  renderPlans();
}

async function showResults(nextPlans, completedAt = 0) {
  const deselected = completedAt ? await loadSelection(completedAt) : new Set();
  plans = nextPlans.map((plan) => ({
    ...plan,
    searchText: planSearchText(plan),
    selected: plan.action !== "keep" && !deselected.has(plan.id)
  }));
  applyDeletionPolicyToPlans();
  elements.totalCount.textContent = plans.length;
  elements.keepCount.textContent = plans.filter((plan) => plan.action === "keep").length;
  elements.moveCount.textContent = plans.filter((plan) => ["move", "rename"].includes(plan.action)).length;
  elements.deleteCount.textContent = plans.filter((plan) => plan.action === "delete").length;
  elements.empty.hidden = true;
  elements.results.hidden = false;
  elements.filter.value = "";
  elements.actionFilter.value = "changes";
  elements.consent.checked = false;
  resetListAndRender();
}

function showEmptyState(title = DEFAULT_EMPTY_STATE.title, text = DEFAULT_EMPTY_STATE.text) {
  plans = [];
  elements.results.hidden = true;
  elements.empty.hidden = false;
  elements.empty.querySelector("h2").textContent = title;
  elements.empty.querySelector("p").textContent = text;
}

// ------------------------------------------------------------ activity log

function createLogItem(entry) {
  const item = document.createElement("li");
  item.className = `log-entry ${entry.level}`;
  item.textContent = formatLogEntry(entry);
  return item;
}

// Appends only the new entries instead of rebuilding up to 160 nodes on every
// background update, and keeps the log out of the live region so a screen
// reader is not flooded (the status line already announces progress).
function renderActivityLog(logs) {
  currentLogs = logs;
  const last = logs.at(-1);
  const signature = `${logs.length}:${last?.timestamp ?? 0}:${last?.message ?? ""}`;
  if (signature === renderedLogSignature) {
    return;
  }
  renderedLogSignature = signature;
  elements.activityCount.textContent = logs.length ? `(${logs.length})` : "";

  if (logs.length === 0) {
    const empty = document.createElement("li");
    empty.className = "log-empty";
    empty.textContent = "No activity yet. Start an analysis to see each step.";
    elements.activityLog.replaceChildren(empty);
    renderedLogCount = 0;
    renderedLogFirstTimestamp = 0;
    return;
  }

  const canAppend = renderedLogCount > 0
    && logs.length > renderedLogCount
    && logs[0].timestamp === renderedLogFirstTimestamp;
  if (canAppend) {
    elements.activityLog.append(...logs.slice(renderedLogCount).map(createLogItem));
  } else {
    elements.activityLog.replaceChildren(...logs.map(createLogItem));
  }
  renderedLogCount = logs.length;
  renderedLogFirstTimestamp = logs[0].timestamp;
  elements.activityLog.scrollTop = elements.activityLog.scrollHeight;
}

// ------------------------------------------------------------ job state

const JOB_BADGES = {
  running: ["Running in background", "running"],
  completed: ["Analysis ready", "success"],
  applied: ["Changes applied", "success"],
  failed: ["Needs attention", "error"],
  cancelled: ["Stopped", "neutral"]
};

function applyJobState(job) {
  if (!job) {
    return;
  }
  const status = job.status ?? "idle";
  document.body.dataset.jobStatus = status;

  const running = status === "running";
  const [badgeText, badgeKind] = JOB_BADGES[status] ?? ["Idle", "neutral"];
  elements.job.textContent = badgeText;
  elements.job.className = `badge ${badgeKind}`;
  elements.cancel.hidden = !running;
  elements.cancel.disabled = false;
  elements.analyze.textContent = running ? "Analysis running…" : "Analyze bookmarks";
  setStatus(
    job.message ?? "",
    status === "failed" || (status === "applied" && job.appliedHadFailures)
      ? "error"
      : status === "completed" || status === "applied" ? "success" : ""
  );
  setBusy(running);
  renderActivityLog(job.logs ?? []);

  if (running || status === "failed") {
    if (previousJobStatus !== status) {
      elements.activityPanel.open = true;
    }
  }
  previousJobStatus = status;

  if (running) {
    setProgress(job.progress ?? 0, Math.max(1, job.progressMax ?? 100));
    elements.backgroundHint.hidden = false;
  } else {
    elements.progressRow.hidden = true;
    elements.backgroundHint.hidden = true;
  }

  if (status === "completed" && Array.isArray(job.plans) && job.plans.length > 0) {
    if (job.completedAt !== renderedCompletedAt) {
      // Set before awaiting so a second storage event cannot render twice.
      renderedCompletedAt = job.completedAt;
      showResults(job.plans, job.completedAt).catch((error) => setStatus(error.message, "error"));
      if (job.model) {
        elements.model.value = job.model;
        setConnection("Connected", "success");
      }
    }
  } else {
    renderedCompletedAt = 0;
    if (status === "applied") {
      showEmptyState("Changes applied", `${job.appliedSummary ?? "Your selection was applied."} Use Undo if needed.`);
    } else if (running) {
      elements.results.hidden = true;
      elements.empty.hidden = true;
      plans = [];
    } else {
      showEmptyState();
    }
  }
  if (status === "failed") {
    setConnection("Unavailable", "error");
  }
}

async function loadJob() {
  // Asking the worker lets it flag a job whose worker was killed as
  // interrupted; reading storage directly would leave it "running" forever.
  try {
    const response = await chrome.runtime.sendMessage({ type: "GET_ANALYSIS_STATUS" });
    if (response?.ok) {
      return response.job;
    }
  } catch {
    // Fall through to the stored job.
  }
  return readJob();
}

// --------------------------------------------------------------- settings

async function saveSettings() {
  const config = settings();
  config.endpoint = validateLocalEndpoint(config.endpoint);
  await chrome.storage.local.set({ organizerSettings: config });
  clearEndpointError();
  setStatus("Local LLM settings saved.", "success");
}

async function loadSettings() {
  const stored = await chrome.storage.local.get("organizerSettings");
  const config = stored.organizerSettings;
  if (!config) {
    return;
  }
  elements.endpoint.value = config.endpoint ?? elements.endpoint.value;
  elements.model.value = config.model ?? "";
  elements.allowDeletion.checked = config.allowDeletion === true;
  syncServerPreset();
  elements.batchSize.value = [5, 10, 15, 20].includes(config.batchSize)
    ? String(config.batchSize)
    : "10";
}

async function testConnection() {
  if (!readValidEndpoint()) {
    return;
  }
  setBusy(true);
  setStatus("Testing the local model…");
  try {
    const config = settings();
    const model = await testLocalConnection(config.endpoint, config.model);
    elements.model.value = model;
    await chrome.storage.local.set({
      organizerSettings: { ...config, model }
    });
    setConnection("Connected", "success");
    setStatus(`Connected to local model "${model}".`, "success");
  } catch (error) {
    setConnection("Unavailable", "error");
    setStatus(error.message, "error");
  } finally {
    setBusy(false);
  }
}

async function analyzeBookmarks() {
  try {
    const endpoint = readValidEndpoint();
    if (!endpoint) {
      return;
    }
    const config = { ...settings(), endpoint };
    await chrome.storage.local.set({ organizerSettings: config });
    const response = await chrome.runtime.sendMessage({
      type: "START_ANALYSIS",
      config
    });
    if (!response?.ok) {
      throw new Error(response?.error ?? "The analysis could not be started.");
    }
    setStatus("Analysis started. You can close this popup; progress will continue in the background.");
    setBusy(true);
    document.body.dataset.jobStatus = "running";
    setProgress(1, 100);
    elements.cancel.hidden = false;
  } catch (error) {
    setStatus(error.message, "error");
    elements.job.textContent = "Idle";
    elements.job.className = "badge neutral";
    elements.progressRow.hidden = true;
    document.body.dataset.jobStatus = "idle";
  }
}

// -------------------------------------------------------- apply and undo

async function writeJob(patch) {
  lastWriteStamp = Math.max(Date.now(), lastWriteStamp + 1);
  selfWrites.add(lastWriteStamp);
  const job = await updateJob({ ...patch, updatedAt: lastWriteStamp });
  renderActivityLog(job.logs ?? []);
  return job;
}

async function appendPopupLog(level, message) {
  await writeJob({ log: { level, message } });
}

function describeApplyResults(results) {
  const parts = [
    `${results.moved} organized`,
    `${results.renamed} renamed`,
    `${results.deleted} removed`
  ];
  if (results.skipped) {
    parts.push(`${results.skipped} skipped because they changed after the analysis`);
  }
  if (results.failed) {
    parts.push(`${results.failed} failed`);
  }
  return `${parts.join(", ")}.`;
}

async function applySelected() {
  applyDeletionPolicyToPlans();
  if (!canApply()) {
    setStatus("Review the selection and confirm removals before applying.", "error");
    return;
  }

  const selected = getSelectedChanges();
  setBusy(true);
  setStatus("Applying the selected bookmark changes…");
  setProgress(20);
  try {
    await appendPopupLog("info", `Applying ${plural(selected.length, "selected bookmark change")}.`);
    const results = await applyBookmarkPlan(plans, {
      allowDeletion: isDeletionEnabled(),
      deleteConsent: elements.consent.checked
    });
    const summary = describeApplyResults(results);
    if (results.moved + results.renamed + results.deleted > 0) {
      elements.undo.dataset.available = "true";
    }

    // Mark the plan as consumed so reopening the popup does not offer the same
    // (now outdated) plan again.
    clearTimeout(selectionTimer);
    await chrome.storage.local.remove(SELECTION_KEY);
    await writeJob({
      status: "applied",
      stage: "applied",
      plans: [],
      appliedSummary: `Applied: ${summary}`,
      appliedHadFailures: results.failed > 0,
      message: `Applied: ${summary}`,
      log: [
        ...results.failures.map((message) => ({ level: "warning", message })),
        { level: results.failed ? "warning" : "success", message: `Applied changes: ${summary}` }
      ]
    });
    renderedCompletedAt = 0;
    showEmptyState("Changes applied", `Applied: ${summary} Use Undo if needed.`);
    setStatus(`Applied: ${summary}`, results.failed ? "error" : "success");
  } catch (error) {
    setStatus(error.message, "error");
    await appendPopupLog("error", `Apply failed: ${error.message}`);
  } finally {
    elements.progressRow.hidden = true;
    setBusy(false);
  }
}

async function undoChanges() {
  setBusy(true);
  setStatus("Restoring the previous bookmark layout…");
  try {
    const restored = await undoLastBookmarkPlan();
    elements.undo.dataset.available = "";
    setStatus(`Restored ${plural(restored, "bookmark")}.`, "success");
    await appendPopupLog("success", `Undo restored ${plural(restored, "bookmark")}.`);
  } catch (error) {
    setStatus(error.message, "error");
    await appendPopupLog("error", `Undo failed: ${error.message}`);
    elements.undo.dataset.available = (await hasUndoBackup()) ? "true" : "";
  } finally {
    setBusy(false);
  }
}

// ----------------------------------------------------------------- events

elements.test.addEventListener("click", testConnection);
elements.serverPreset.addEventListener("change", () => {
  const endpoints = {
    lmstudio: "http://localhost:1234/v1",
    llamacpp: "http://localhost:8080/v1"
  };
  if (endpoints[elements.serverPreset.value]) {
    elements.endpoint.value = endpoints[elements.serverPreset.value];
    elements.model.value = "";
    clearEndpointError();
    setConnection("Not tested", "neutral");
    setStatus(`${elements.serverPreset.selectedOptions[0].textContent} selected. Test the connection before analysis.`);
  }
});
elements.endpoint.addEventListener("input", () => {
  clearEndpointError();
  syncServerPreset();
});
elements.allowDeletion.addEventListener("change", () => {
  applyDeletionPolicyToPlans();
  renderPlans();
  setStatus(
    isDeletionEnabled()
      ? "Deletion mode enabled. Deletions still require explicit confirmation."
      : "Organization-only mode enabled. Delete actions are disabled."
  );
});
elements.saveSettings.addEventListener("click", async () => {
  try {
    await saveSettings();
  } catch (error) {
    const message = error instanceof TypeError
      ? "Enter a full URL such as http://localhost:1234/v1."
      : error.message;
    showEndpointError(message);
    setStatus(message, "error");
  }
});
elements.analyze.addEventListener("click", analyzeBookmarks);
elements.cancel.addEventListener("click", async () => {
  elements.cancel.disabled = true;
  await chrome.runtime.sendMessage({ type: "CANCEL_ANALYSIS" });
  setStatus("Stopping the background analysis…");
});
elements.copyLog.addEventListener("click", async () => {
  const text = currentLogs.map(formatLogEntry).join("\n");
  if (!text) {
    setStatus("The activity log is empty.", "error");
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    setStatus("Activity log copied to the clipboard.", "success");
  } catch {
    setStatus("The browser blocked clipboard access. Select the log text and copy it manually.", "error");
  }
});
elements.clearLog.addEventListener("click", async () => {
  await writeJob({ logs: [] });
});
elements.undo.addEventListener("click", undoChanges);
elements.apply.addEventListener("click", applySelected);
elements.consent.addEventListener("change", updateSelectionState);
elements.filter.addEventListener("input", () => {
  clearTimeout(filterTimer);
  filterTimer = setTimeout(resetListAndRender, FILTER_DEBOUNCE_MS);
});
elements.actionFilter.addEventListener("change", resetListAndRender);
elements.showMore.addEventListener("click", () => {
  const filtered = getFilteredPlans();
  const next = filtered.slice(visibleLimit, visibleLimit + PAGE_SIZE);
  visibleLimit += next.length;
  elements.list.append(...next.map(renderPlan));
  updateListFooter(filtered, visibleLimit);
});
elements.selectAll.addEventListener("change", () => {
  for (const plan of getFilteredPlans()) {
    if (isSelectable(plan)) {
      plan.selected = elements.selectAll.checked;
    }
  }
  elements.consent.checked = false;
  scheduleSelectionSave();
  renderPlans();
});

async function initialize() {
  document.body.dataset.jobStatus = "idle";
  await loadSettings();
  syncServerPreset();
  const job = await loadJob();
  if (job) {
    applyJobState(job);
  } else {
    renderActivityLog([]);
  }
  const canUndo = await hasUndoBackup();
  elements.undo.dataset.available = canUndo ? "true" : "";
  elements.undo.disabled = busy || !canUndo;
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  const job = changes.organizerJob?.newValue;
  if (areaName === "local" && job && !selfWrites.has(job.updatedAt)) {
    applyJobState(job);
  }
});

initialize().catch((error) => setStatus(error.message, "error"));
