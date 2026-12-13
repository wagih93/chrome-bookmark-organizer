import { runAnalysis } from "./lib/analysis-engine.js";
import { migrateSettings, sanitizeAnalysisConfig } from "./lib/config.js";
import { readJob, updateJob } from "./lib/job-store.js";
import { validateLocalEndpoint } from "./lib/llm-client.js";

let activeController = null;
let activeRun = null;

// Only this extension's own pages (the popup) may talk to the worker. The
// manifest declares no externally_connectable origins and no content scripts,
// so this is defense in depth against a future manifest change.
function isTrustedSender(sender) {
  return sender?.id === chrome.runtime?.id;
}

async function waitForJobStart(jobId, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = await readJob();
    if (job?.id === jobId) {
      if (job.status === "running" || job.status === "completed") {
        return job;
      }
      throw new Error(job.error || job.message || "Analysis stopped during startup.");
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("The background worker did not acknowledge startup.");
}

async function startAnalysis(rawConfig) {
  if (activeRun) {
    return { ok: false, error: "A background analysis is already running." };
  }

  const migrated = await migrateSettings();
  const config = sanitizeAnalysisConfig(rawConfig);
  config.scope = config.scope ?? migrated.settings.scope;
  config.protectedFolderIds = config.protectedFolderIds ?? migrated.rules.protectedFolderIds;
  config.rules = config.rules ?? migrated.rules.rules;
  config.taxonomy = config.taxonomy ?? migrated.rules.taxonomy;
  config.outputLanguage = config.outputLanguage ?? migrated.rules.outputLanguage;
  config.maxDepth = config.maxDepth ?? migrated.rules.maxDepth;
  config.maxFolders = config.maxFolders ?? migrated.rules.maxFolders;
  config.folderNameStyle = config.folderNameStyle ?? migrated.rules.folderNameStyle;
  try {
    config.endpoint = validateLocalEndpoint(config.endpoint);
  } catch (error) {
    return { ok: false, error: error.message };
  }

  const existingJob = await readJob();
  if (existingJob?.status === "running") {
    await updateJob({
      status: "failed",
      stage: "interrupted",
      message: "The previous background worker was interrupted. Starting a fresh analysis.",
      error: "Previous background worker no longer active."
    });
  }

  const jobId = crypto.randomUUID();
  activeController = new AbortController();
  activeRun = runAnalysis(config, {
    jobId,
    signal: activeController.signal
  }).finally(() => {
    activeController = null;
    activeRun = null;
  });

  try {
    await waitForJobStart(jobId);
    return { ok: true, jobId };
  } catch (error) {
    activeController?.abort();
    await activeRun;
    return { ok: false, error: error.message };
  }
}

async function cancelAnalysis() {
  const job = await readJob();
  // Never turn a finished review (or an idle state) into "cancelled".
  if (job?.status !== "running") {
    return { ok: true };
  }
  activeController?.abort();
  await updateJob({
    status: "cancelled",
    stage: "stopping",
    message: "Stopping the local model request… no bookmarks will be changed."
  });
  return { ok: true };
}

// A job stored as "running" without a live run belongs to a worker that was
// killed (browser restart, extension reload, service-worker eviction). Report
// it as interrupted instead of leaving the popup stuck on "running".
async function readReconciledJob() {
  const job = await readJob();
  if (job?.status === "running" && !activeRun) {
    return updateJob({
      status: "failed",
      stage: "interrupted",
      message: "The background worker stopped before the analysis finished. Start again; no bookmarks were changed.",
      error: "Background worker no longer active.",
      log: {
        level: "warning",
        message: "The analysis was interrupted because the background worker stopped. No bookmarks were modified."
      }
    });
  }
  return job;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!isTrustedSender(sender)) {
    return false;
  }

  if (message?.type === "START_ANALYSIS") {
    startAnalysis(message.config)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message?.type === "CANCEL_ANALYSIS") {
    cancelAnalysis()
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (message?.type === "GET_ANALYSIS_STATUS") {
    readReconciledJob()
      .then((job) => sendResponse({ ok: true, job }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  return false;
});

chrome.runtime.onStartup.addListener(async () => {
  await migrateSettings();
  const job = await readJob();
  if (job?.status === "running") {
    await updateJob({
      status: "failed",
      stage: "interrupted",
      message: "The browser restarted before analysis completed. Start again; no bookmarks were changed.",
      error: "Analysis interrupted by browser restart."
    });
  }
});
