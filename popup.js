import { planSearchText } from "./lib/bookmark-core.js";
import { clearCache } from "./lib/classification-cache.js";
import {
  migrateSettings,
  sanitizeRulesSettings,
  sanitizeSettings,
  SETTINGS_SCHEMA_VERSION
} from "./lib/config.js";
import { toJson, toNetscapeHtml } from "./lib/export.js";
import { formatLogEntry } from "./lib/job-log.js";
import { readJob, updateJob } from "./lib/job-store.js";
import {
  testLocalConnection,
  validateLocalEndpoint
} from "./lib/llm-client.js";
import { applyEdit, groupByFolder, renameFolderInPlans } from "./lib/plan-edit.js";
import { deletePlans, loadPlans } from "./lib/plan-store.js";
import { validateRule } from "./lib/rules.js";
import {
  applyBookmarkPlan,
  hasUndoBackup,
  listEmptyOrganizedFolders,
  listUndoBackups,
  removeEmptyOrganizedFolders,
  undoLastBookmarkPlan
} from "./lib/chrome-bookmarks.js";
import { isOpenableUrl, sanitizeDisplayText } from "./lib/text-safety.js";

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
  clearCache: document.querySelector("#clearCacheButton"),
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
  viewMode: document.querySelector("#viewModeInput"),
  selectAll: document.querySelector("#selectAllInput"),
  listSummary: document.querySelector("#listSummary"),
  list: document.querySelector("#planList"),
  noMatches: document.querySelector("#noMatches"),
  showMore: document.querySelector("#showMoreButton"),
  template: document.querySelector("#planItemTemplate"),
  consentLabel: document.querySelector("#deleteConsentLabel"),
  consent: document.querySelector("#deleteConsentInput"),
  selectionSummary: document.querySelector("#selectionSummary"),
  apply: document.querySelector("#applyButton"),
  scopeMode: document.querySelector("#scopeModeInput"),
  scopeSinceDate: document.querySelector("#scopeSinceDateInput"),
  scopeFoldersTree: document.querySelector("#scopeFoldersTree"),
  protectedFoldersTree: document.querySelector("#protectedFoldersTree"),
  ruleMatchType: document.querySelector("#ruleMatchTypeInput"),
  ruleMatchValue: document.querySelector("#ruleMatchValueInput"),
  ruleFolderPath: document.querySelector("#ruleFolderPathInput"),
  ruleRenameTemplate: document.querySelector("#ruleRenameTemplateInput"),
  addRule: document.querySelector("#addRuleButton"),
  rulesList: document.querySelector("#rulesList"),
  exportRules: document.querySelector("#exportRulesButton"),
  importRules: document.querySelector("#importRulesButton"),
  importRulesFile: document.querySelector("#importRulesFileInput"),
  taxonomy: document.querySelector("#taxonomyInput"),
  outputLanguage: document.querySelector("#outputLanguageInput"),
  maxDepth: document.querySelector("#maxDepthInput"),
  maxFolders: document.querySelector("#maxFoldersInput"),
  folderNameStyle: document.querySelector("#folderNameStyleInput"),
  confidenceThreshold: document.querySelector("#confidenceThresholdInput"),
  confidenceThresholdLabel: document.querySelector("#confidenceThresholdLabel"),
  selectByConfidence: document.querySelector("#selectByConfidenceButton"),
  bulkMoveFolder: document.querySelector("#bulkMoveFolderInput"),
  bulkMove: document.querySelector("#bulkMoveButton"),
  bulkKeep: document.querySelector("#bulkKeepButton"),
  downloadBackupJson: document.querySelector("#downloadBackupJsonButton"),
  downloadBackupHtml: document.querySelector("#downloadBackupHtmlButton"),
  alwaysBackupBeforeApply: document.querySelector("#alwaysBackupBeforeApplyInput"),
  undoHistory: document.querySelector("#undoHistoryList"),
  removeEmptyFolders: document.querySelector("#removeEmptyFoldersButton")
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
const selfWrites = new Set();
let folderNodes = [];
let scopeFolderIds = new Set();
let protectedFolderIds = new Set();
let rulesState = [];
let editsByBookmarkId = {};
let confidenceThreshold = 0.6;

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
    batchSize: Number(elements.batchSize.value),
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    scope: scopeConfig(),
    alwaysDownloadBackup: elements.alwaysBackupBeforeApply.checked
  };
}

function taxonomyLines() {
  return elements.taxonomy.value
    .split(/\r?\n/g)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.split("/").map((segment) => segment.trim()).filter(Boolean))
    .filter((segments) => segments.length > 0);
}

function rulesConfig() {
  return sanitizeRulesSettings({
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    protectedFolderIds: [...protectedFolderIds],
    rules: rulesState,
    taxonomy: taxonomyLines(),
    outputLanguage: elements.outputLanguage.value,
    maxDepth: Number(elements.maxDepth.value),
    maxFolders: Number(elements.maxFolders.value),
    folderNameStyle: elements.folderNameStyle.value
  });
}

function scopeConfig() {
  const mode = elements.scopeMode.value;
  const sinceDateInput = elements.scopeSinceDate.value;
  const sinceDate = sinceDateInput
    ? new Date(`${sinceDateInput}T00:00:00`).getTime()
    : null;
  return {
    mode,
    folderIds: [...scopeFolderIds],
    sinceDate: Number.isFinite(sinceDate) ? sinceDate : null
  };
}

function analysisConfig() {
  const base = settings();
  const rules = rulesConfig();
  return {
    ...base,
    protectedFolderIds: rules.protectedFolderIds,
    rules: rules.rules,
    taxonomy: rules.taxonomy,
    outputLanguage: rules.outputLanguage,
    maxDepth: rules.maxDepth,
    maxFolders: rules.maxFolders,
    folderNameStyle: rules.folderNameStyle
  };
}

function isDeletionEnabled() {
  return elements.allowDeletion.checked;
}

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

function scheduleSelectionSave() {
  clearTimeout(selectionTimer);
  selectionTimer = setTimeout(saveSelection, SELECTION_SAVE_DEBOUNCE_MS);
}

function currentEditsPayload() {
  return Object.fromEntries(Object.entries(editsByBookmarkId).map(([id, edit]) => [
    id,
    {
      ...(typeof edit.title === "string" ? { title: edit.title } : {}),
      ...(Array.isArray(edit.folderPath) ? { folderPath: edit.folderPath } : {})
    }
  ]));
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
      [SELECTION_KEY]: {
        completedAt: renderedCompletedAt,
        deselected,
        edits: currentEditsPayload(),
        confidenceThreshold
      }
    });
  } catch {
    // Best-effort persistence.
  }
}

async function loadSelection(completedAt) {
  try {
    const stored = await chrome.storage.local.get(SELECTION_KEY);
    const entry = stored[SELECTION_KEY];
    if (entry?.completedAt === completedAt && Array.isArray(entry.deselected)) {
      return {
        deselected: new Set(entry.deselected),
        edits: entry.edits && typeof entry.edits === "object" ? entry.edits : {},
        confidenceThreshold: Number.isFinite(entry.confidenceThreshold)
          ? Math.max(0, Math.min(1, Number(entry.confidenceThreshold)))
          : 0.6
      };
    }
  } catch {
    // Fall back to default selection.
  }
  return { deselected: new Set(), edits: {}, confidenceThreshold: 0.6 };
}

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
  if (source === "duplicate") {
    return "duplicate";
  }
  if (source === "rule") {
    return "rule";
  }
  if (source === "cache") {
    return "cache";
  }
  if (source === "user") {
    return "user edit";
  }
  if (source === "local") {
    return "local fallback";
  }
  if (source === "fallback") {
    return "safe fallback";
  }
  return "local LLM";
}

function hostnameOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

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

function updatePlan(plan, nextPlan) {
  const index = plans.findIndex((entry) => entry.id === plan.id);
  if (index >= 0) {
    plans[index] = {
      ...nextPlan,
      searchText: planSearchText(nextPlan)
    };
  }
}

function applyPlanEdit(plan, rawEdit) {
  const next = applyEdit(plan, rawEdit);
  if (next.action === "delete") {
    return;
  }
  updatePlan(plan, {
    ...next,
    selected: next.action !== "keep" ? plan.selected : false
  });
  editsByBookmarkId[plan.id] = {
    title: next.title,
    folderPath: [...next.folderPath]
  };
}

function renderPlan(plan) {
  const node = elements.template.content.firstElementChild.cloneNode(true);
  const checkbox = node.querySelector(".action-checkbox");
  let link = node.querySelector(".bookmark-link");
  const badge = node.querySelector(".action-badge");
  const path = node.querySelector(".plan-path");
  const reason = node.querySelector(".plan-reason");
  const meta = node.querySelector(".plan-meta");
  const editTitle = node.querySelector(".edit-title-input");
  const editFolder = node.querySelector(".edit-folder-input");
  const saveEdit = node.querySelector(".save-edit-button");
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

  const currentFolder = (plan.bookmark.folderPath ?? plan.bookmark.path ?? []).join(" / ") || "Root";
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
  const lowConfidence = plan.confidence < confidenceThreshold ? "Low confidence" : "";
  if (plan.confidence < confidenceThreshold) {
    reason.classList.add("low-confidence");
  }
  meta.textContent = [
    hostnameOf(plan.bookmark.url),
    formatConfidence(plan.confidence),
    sourceLabel(plan.source),
    lowConfidence
  ].filter(Boolean).join(" · ");

  editTitle.value = plan.title;
  editFolder.value = plan.folderPath.join(" / ");
  saveEdit.disabled = plan.action === "delete";
  saveEdit.addEventListener("click", () => {
    applyPlanEdit(plan, {
      title: editTitle.value,
      folderPath: editFolder.value.split("/").map((segment) => segment.trim()).filter(Boolean)
    });
    scheduleSelectionSave();
    renderPlans();
  });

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

function renderFolderView(page) {
  const groups = groupByFolder(page);
  const nodes = groups.map((group) => {
    const details = document.createElement("details");
    details.className = "folder-group";
    details.open = true;
    const summary = document.createElement("summary");
    summary.textContent = `${group.folder} (${group.items.length})`;
    details.append(summary);

    const controls = document.createElement("div");
    controls.className = "folder-group-controls";
    const renameInput = document.createElement("input");
    renameInput.type = "text";
    renameInput.value = group.folder === "(unchanged)" ? "" : group.folder;
    renameInput.placeholder = "Rename target folder";
    const renameButton = document.createElement("button");
    renameButton.type = "button";
    renameButton.className = "secondary";
    renameButton.textContent = "Rename group";
    renameButton.disabled = group.folder === "(unchanged)";
    renameButton.addEventListener("click", () => {
      const toFolderPath = renameInput.value.split("/").map((segment) => segment.trim()).filter(Boolean);
      plans = renameFolderInPlans(plans, group.folder.split("/").map((segment) => segment.trim()), toFolderPath)
        .map((plan) => ({
          ...plan,
          searchText: planSearchText(plan)
        }));
      for (const item of group.items) {
        const updated = plans.find((plan) => plan.id === item.id);
        if (updated) {
          editsByBookmarkId[updated.id] = {
            title: updated.title,
            folderPath: [...updated.folderPath]
          };
        }
      }
      scheduleSelectionSave();
      renderPlans();
    });
    controls.append(renameInput, renameButton);
    details.append(controls);

    const groupList = document.createElement("div");
    groupList.className = "plan-list";
    groupList.style.maxHeight = "unset";
    groupList.style.overflow = "visible";
    groupList.append(...group.items.map(renderPlan));
    details.append(groupList);
    return details;
  });
  elements.list.replaceChildren(...nodes);
}

function renderPlans() {
  const filtered = getFilteredPlans();
  const page = filtered.slice(0, visibleLimit);
  if (elements.viewMode.value === "folders") {
    renderFolderView(page);
  } else {
    elements.list.replaceChildren(...page.map(renderPlan));
  }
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
  const restored = completedAt ? await loadSelection(completedAt) : {
    deselected: new Set(),
    edits: {},
    confidenceThreshold: 0.6
  };
  editsByBookmarkId = restored.edits ?? {};
  confidenceThreshold = restored.confidenceThreshold;
  elements.confidenceThreshold.value = String(confidenceThreshold);
  elements.confidenceThresholdLabel.textContent = confidenceThreshold.toFixed(2);

  plans = nextPlans.map((plan) => ({
    ...plan,
    searchText: planSearchText(plan),
    selected: plan.action !== "keep" && plan.confidence >= confidenceThreshold && !restored.deselected.has(plan.id)
  }));
  for (const [id, edit] of Object.entries(editsByBookmarkId)) {
    const plan = plans.find((entry) => entry.id === id);
    if (plan) {
      applyPlanEdit(plan, edit);
    }
  }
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
  editsByBookmarkId = {};
  elements.results.hidden = true;
  elements.empty.hidden = false;
  elements.empty.querySelector("h2").textContent = title;
  elements.empty.querySelector("p").textContent = text;
}

function createLogItem(entry) {
  const item = document.createElement("li");
  item.className = `log-entry ${entry.level}`;
  item.textContent = formatLogEntry(entry);
  return item;
}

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

const JOB_BADGES = {
  running: ["Running in background", "running"],
  completed: ["Analysis ready", "success"],
  applied: ["Changes applied", "success"],
  failed: ["Needs attention", "error"],
  cancelled: ["Stopped", "neutral"]
};

async function loadPlansForJob(job) {
  if (Array.isArray(job?.plans) && job.plans.length > 0) {
    return job.plans;
  }
  if (job?.planRef) {
    const loaded = await loadPlans(job.planRef);
    if (Array.isArray(loaded)) {
      return loaded;
    }
  }
  return [];
}

async function applyJobState(job) {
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

  if (status === "completed" && (job.planCount > 0 || (Array.isArray(job.plans) && job.plans.length > 0))) {
    if (job.completedAt !== renderedCompletedAt) {
      renderedCompletedAt = job.completedAt;
      const loadedPlans = await loadPlansForJob(job);
      await showResults(loadedPlans, job.completedAt);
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
  try {
    const response = await chrome.runtime.sendMessage({ type: "GET_ANALYSIS_STATUS" });
    if (response?.ok) {
      return response.job;
    }
  } catch {
    // Fall through to storage.
  }
  return readJob();
}

async function saveSettings() {
  const normalized = sanitizeSettings(settings());
  const normalizedRules = rulesConfig();
  normalized.endpoint = validateLocalEndpoint(normalized.endpoint);
  await chrome.storage.local.set({
    organizerSettings: normalized,
    organizerRules: normalizedRules
  });
  clearEndpointError();
  setStatus("Settings saved.", "success");
}

function applyLoadedSettings(config, rules) {
  elements.endpoint.value = config.endpoint ?? elements.endpoint.value;
  elements.model.value = config.model ?? "";
  elements.allowDeletion.checked = config.allowDeletion === true;
  elements.batchSize.value = [5, 10, 15, 20].includes(config.batchSize)
    ? String(config.batchSize)
    : "10";
  elements.scopeMode.value = config.scope?.mode ?? "everything";
  if (Number.isFinite(config.scope?.sinceDate) && config.scope.sinceDate > 0) {
    const date = new Date(config.scope.sinceDate);
    elements.scopeSinceDate.value = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  } else {
    elements.scopeSinceDate.value = "";
  }
  elements.alwaysBackupBeforeApply.checked = config.alwaysDownloadBackup !== false;
  syncServerPreset();

  rulesState = Array.isArray(rules.rules) ? rules.rules : [];
  protectedFolderIds = new Set(Array.isArray(rules.protectedFolderIds) ? rules.protectedFolderIds : []);
  scopeFolderIds = new Set(Array.isArray(config.scope?.folderIds) ? config.scope.folderIds : []);
  elements.taxonomy.value = Array.isArray(rules.taxonomy)
    ? rules.taxonomy.map((path) => path.join(" / ")).join("\n")
    : "";
  elements.outputLanguage.value = rules.outputLanguage ?? "auto";
  elements.maxDepth.value = String(rules.maxDepth ?? 2);
  elements.maxFolders.value = String(rules.maxFolders ?? 40);
  elements.folderNameStyle.value = rules.folderNameStyle ?? "Title Case";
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
      organizerSettings: sanitizeSettings({ ...config, model })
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
    const config = analysisConfig();
    config.endpoint = endpoint;
    await chrome.storage.local.set({
      organizerSettings: sanitizeSettings(config),
      organizerRules: rulesConfig()
    });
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
  if (results.cleanedFolders) {
    parts.push(`${results.cleanedFolders} empty folders removed`);
  }
  if (results.skipped) {
    parts.push(`${results.skipped} skipped`);
  }
  if (results.failed) {
    parts.push(`${results.failed} failed`);
  }
  return `${parts.join(", ")}.`;
}

function downloadTextFile(content, fileName, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.click();
  URL.revokeObjectURL(url);
}

async function downloadBackup(kind) {
  const tree = await chrome.bookmarks.getTree();
  const stamp = new Date().toISOString().replace(/[:]/g, "-");
  if (kind === "html") {
    downloadTextFile(toNetscapeHtml(tree), `bookmark-backup-${stamp}.html`, "text/html;charset=utf-8");
    return;
  }
  downloadTextFile(toJson(tree), `bookmark-backup-${stamp}.json`, "application/json;charset=utf-8");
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
    if (elements.alwaysBackupBeforeApply.checked) {
      await downloadBackup("json");
    }
    await appendPopupLog("info", `Applying ${plural(selected.length, "selected bookmark change")}.`);
    const results = await applyBookmarkPlan(plans, {
      allowDeletion: isDeletionEnabled(),
      deleteConsent: elements.consent.checked
    });
    const job = await readJob();
    if (job?.planRef) {
      await deletePlans(job.planRef);
    }
    const summary = describeApplyResults(results);
    if (results.moved + results.renamed + results.deleted + results.cleanedFolders > 0) {
      elements.undo.dataset.available = "true";
    }

    clearTimeout(selectionTimer);
    await chrome.storage.local.remove(SELECTION_KEY);
    await writeJob({
      status: "applied",
      stage: "applied",
      plans: [],
      planRef: null,
      planCount: 0,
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
    await refreshUndoHistory();
    await refreshEmptyFolderButton();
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
    await refreshUndoHistory();
  } catch (error) {
    setStatus(error.message, "error");
    await appendPopupLog("error", `Undo failed: ${error.message}`);
    elements.undo.dataset.available = (await hasUndoBackup()) ? "true" : "";
  } finally {
    setBusy(false);
  }
}

async function refreshUndoHistory() {
  const entries = await listUndoBackups();
  if (entries.length === 0) {
    const item = document.createElement("li");
    item.textContent = "No undo entries yet.";
    elements.undoHistory.replaceChildren(item);
    return;
  }
  const items = entries.map((entry) => {
    const li = document.createElement("li");
    const label = `${new Date(entry.createdAt).toLocaleString()} · ${entry.label ?? "Apply"} · ${
      Object.entries(entry.counts ?? {})
        .filter(([, value]) => value > 0)
        .map(([key, value]) => `${value} ${key}`)
        .join(", ")
    }`;
    li.textContent = label;
    return li;
  });
  elements.undoHistory.replaceChildren(...items);
}

async function refreshEmptyFolderButton() {
  try {
    const folders = await listEmptyOrganizedFolders();
    if (folders.length === 0) {
      elements.removeEmptyFolders.hidden = true;
      return;
    }
    elements.removeEmptyFolders.hidden = false;
    elements.removeEmptyFolders.textContent = `Remove ${folders.length} empty AI Organized folders`;
  } catch {
    elements.removeEmptyFolders.hidden = true;
  }
}

function renderRulesList() {
  if (rulesState.length === 0) {
    const li = document.createElement("li");
    li.textContent = "No rules yet.";
    elements.rulesList.replaceChildren(li);
    return;
  }
  const nodes = rulesState.map((rule) => {
    const li = document.createElement("li");
    const text = document.createElement("span");
    const rename = rule.renameTemplate ? ` · rename: ${rule.renameTemplate}` : "";
    text.textContent = `${rule.match.type} "${rule.match.value}" → ${rule.folderPath.join(" / ")}${rename}`;
    const removeButton = document.createElement("button");
    removeButton.type = "button";
    removeButton.className = "secondary";
    removeButton.textContent = "Delete";
    removeButton.addEventListener("click", () => {
      rulesState = rulesState.filter((entry) => entry.id !== rule.id);
      renderRulesList();
      saveSettings().catch((error) => setStatus(error.message, "error"));
    });
    li.append(text, removeButton);
    return li;
  });
  elements.rulesList.replaceChildren(...nodes);
}

function addRuleFromInputs() {
  const check = validateRule({
    match: {
      type: elements.ruleMatchType.value,
      value: elements.ruleMatchValue.value.trim()
    },
    folderPath: elements.ruleFolderPath.value
      .split("/")
      .map((segment) => segment.trim())
      .filter(Boolean),
    renameTemplate: elements.ruleRenameTemplate.value.trim()
  });
  if (!check.valid) {
    setStatus(check.error, "error");
    return;
  }
  if (rulesState.length >= 200) {
    setStatus("You can store up to 200 rules.", "error");
    return;
  }
  rulesState.push(check.rule);
  elements.ruleMatchValue.value = "";
  elements.ruleFolderPath.value = "";
  elements.ruleRenameTemplate.value = "";
  renderRulesList();
  saveSettings().catch((error) => setStatus(error.message, "error"));
}

function exportRulesJson() {
  const payload = JSON.stringify(rulesConfig(), null, 2);
  const stamp = new Date().toISOString().replace(/[:]/g, "-");
  downloadTextFile(payload, `organizer-rules-${stamp}.json`, "application/json;charset=utf-8");
}

async function importRulesJson(file) {
  const text = await file.text();
  const parsed = JSON.parse(text);
  const normalized = sanitizeRulesSettings(parsed);
  rulesState = normalized.rules;
  protectedFolderIds = new Set(normalized.protectedFolderIds);
  elements.taxonomy.value = normalized.taxonomy.map((path) => path.join(" / ")).join("\n");
  elements.outputLanguage.value = normalized.outputLanguage;
  elements.maxDepth.value = String(normalized.maxDepth);
  elements.maxFolders.value = String(normalized.maxFolders);
  elements.folderNameStyle.value = normalized.folderNameStyle;
  renderRulesList();
  renderFolderTrees();
  await saveSettings();
}

function renderFolderSubtree(node, selectedSet, onToggle) {
  const wrapper = document.createElement("div");
  wrapper.className = "folder-node";
  const label = document.createElement("label");
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.checked = selectedSet.has(node.id);
  checkbox.addEventListener("change", () => onToggle(node.id, checkbox.checked));
  const text = document.createElement("span");
  text.textContent = node.path.join(" / ");
  text.dir = "auto";
  label.append(checkbox, text);
  wrapper.append(label);
  if (node.children.length > 0) {
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = `${node.children.length} subfolders`;
    details.append(summary);
    details.append(...node.children.map((child) => renderFolderSubtree(child, selectedSet, onToggle)));
    wrapper.append(details);
  }
  return wrapper;
}

function folderTreeFromChromeNode(node, path = [], rootId = null) {
  if (node.url || node.id === "0") {
    const children = node.children ?? [];
    return children
      .filter((child) => !child.url)
      .flatMap((child) => folderTreeFromChromeNode(child, path, rootId));
  }
  const nextRootId = node.parentId === "0" ? node.id : rootId;
  const currentPath = node.parentId === "0" ? [node.title] : [...path, node.title];
  const children = (node.children ?? [])
    .filter((child) => !child.url)
    .flatMap((child) => folderTreeFromChromeNode(child, currentPath, nextRootId));
  return [{
    id: node.id,
    title: node.title,
    rootId: nextRootId,
    path: currentPath,
    children
  }];
}

function renderFolderTrees() {
  const scopeNodes = folderNodes.map((node) => renderFolderSubtree(node, scopeFolderIds, (id, checked) => {
    if (checked) {
      scopeFolderIds.add(id);
    } else {
      scopeFolderIds.delete(id);
    }
    saveSettings().catch((error) => setStatus(error.message, "error"));
  }));
  const protectedNodes = folderNodes.map((node) => renderFolderSubtree(node, protectedFolderIds, (id, checked) => {
    if (checked) {
      protectedFolderIds.add(id);
    } else {
      protectedFolderIds.delete(id);
    }
    saveSettings().catch((error) => setStatus(error.message, "error"));
  }));
  elements.scopeFoldersTree.replaceChildren(...scopeNodes);
  elements.protectedFoldersTree.replaceChildren(...protectedNodes);
}

async function loadFolderTrees() {
  const tree = await chrome.bookmarks.getTree();
  folderNodes = folderTreeFromChromeNode(tree[0]);
  renderFolderTrees();
}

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
elements.clearCache.addEventListener("click", async () => {
  await clearCache();
  setStatus("Classification cache cleared.", "success");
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
elements.viewMode.addEventListener("change", resetListAndRender);
elements.showMore.addEventListener("click", () => {
  const filtered = getFilteredPlans();
  visibleLimit += Math.min(PAGE_SIZE, Math.max(filtered.length - visibleLimit, 0));
  renderPlans();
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
elements.addRule.addEventListener("click", addRuleFromInputs);
elements.exportRules.addEventListener("click", exportRulesJson);
elements.importRules.addEventListener("click", () => elements.importRulesFile.click());
elements.importRulesFile.addEventListener("change", async () => {
  const file = elements.importRulesFile.files?.[0];
  if (!file) {
    return;
  }
  try {
    await importRulesJson(file);
    setStatus("Rules imported.", "success");
  } catch (error) {
    setStatus(`Rules import failed: ${error.message}`, "error");
  } finally {
    elements.importRulesFile.value = "";
  }
});
elements.taxonomy.addEventListener("change", () => saveSettings().catch((error) => setStatus(error.message, "error")));
elements.outputLanguage.addEventListener("change", () => saveSettings().catch((error) => setStatus(error.message, "error")));
elements.maxDepth.addEventListener("change", () => saveSettings().catch((error) => setStatus(error.message, "error")));
elements.maxFolders.addEventListener("change", () => saveSettings().catch((error) => setStatus(error.message, "error")));
elements.folderNameStyle.addEventListener("change", () => saveSettings().catch((error) => setStatus(error.message, "error")));
elements.scopeMode.addEventListener("change", () => saveSettings().catch((error) => setStatus(error.message, "error")));
elements.scopeSinceDate.addEventListener("change", () => saveSettings().catch((error) => setStatus(error.message, "error")));
elements.downloadBackupJson.addEventListener("click", () => downloadBackup("json").catch((error) => setStatus(error.message, "error")));
elements.downloadBackupHtml.addEventListener("click", () => downloadBackup("html").catch((error) => setStatus(error.message, "error")));
elements.alwaysBackupBeforeApply.addEventListener("change", () => saveSettings().catch((error) => setStatus(error.message, "error")));
elements.removeEmptyFolders.addEventListener("click", async () => {
  try {
    const result = await removeEmptyOrganizedFolders({
      allowDeletion: isDeletionEnabled(),
      deleteConsent: elements.consent.checked
    });
    setStatus(`Removed ${result.removed} empty folders.`, result.failed ? "error" : "success");
    await refreshUndoHistory();
    await refreshEmptyFolderButton();
  } catch (error) {
    setStatus(error.message, "error");
  }
});
elements.confidenceThreshold.addEventListener("input", () => {
  confidenceThreshold = Math.max(0, Math.min(1, Number(elements.confidenceThreshold.value)));
  elements.confidenceThresholdLabel.textContent = confidenceThreshold.toFixed(2);
});
elements.confidenceThreshold.addEventListener("change", () => {
  confidenceThreshold = Math.max(0, Math.min(1, Number(elements.confidenceThreshold.value)));
  elements.confidenceThresholdLabel.textContent = confidenceThreshold.toFixed(2);
  scheduleSelectionSave();
  renderPlans();
});
elements.selectByConfidence.addEventListener("click", () => {
  for (const plan of getFilteredPlans()) {
    if (isSelectable(plan)) {
      plan.selected = plan.confidence >= confidenceThreshold;
    }
  }
  elements.consent.checked = false;
  scheduleSelectionSave();
  renderPlans();
});
elements.bulkMove.addEventListener("click", () => {
  const segments = elements.bulkMoveFolder.value
    .split("/")
    .map((segment) => sanitizeDisplayText(segment.trim(), 60))
    .filter(Boolean);
  if (segments.length === 0) {
    setStatus("Enter a folder path for bulk move.", "error");
    return;
  }
  for (const plan of getFilteredPlans()) {
    if (plan.action === "delete") {
      continue;
    }
    applyPlanEdit(plan, { folderPath: segments });
    plan.selected = plan.action !== "keep";
  }
  scheduleSelectionSave();
  renderPlans();
});
elements.bulkKeep.addEventListener("click", () => {
  for (const plan of getFilteredPlans()) {
    if (isSelectable(plan)) {
      plan.selected = false;
    }
  }
  elements.consent.checked = false;
  scheduleSelectionSave();
  renderPlans();
});

async function initialize() {
  document.body.dataset.jobStatus = "idle";
  const migrated = await migrateSettings();
  applyLoadedSettings(migrated.settings, migrated.rules);
  renderRulesList();
  await loadFolderTrees();
  const job = await loadJob();
  if (job) {
    await applyJobState(job);
  } else {
    renderActivityLog([]);
  }
  const canUndo = await hasUndoBackup();
  elements.undo.dataset.available = canUndo ? "true" : "";
  elements.undo.disabled = busy || !canUndo;
  await refreshUndoHistory();
  await refreshEmptyFolderButton();
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  const job = changes.organizerJob?.newValue;
  if (areaName === "local" && job && !selfWrites.has(job.updatedAt)) {
    applyJobState(job).catch((error) => setStatus(error.message, "error"));
  }
});

initialize().catch((error) => setStatus(error.message, "error"));
