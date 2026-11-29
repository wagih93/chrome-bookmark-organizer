// Single, serialized writer for the persisted analysis job.
//
// Every update in the service worker goes through the same promise queue so
// concurrent writers (analysis heartbeats, cancel requests, startup recovery)
// can never clobber each other's read-modify-write cycles.
import { appendLogEntry, createLogEntry } from "./job-log.js";

export const JOB_KEY = "organizerJob";

let updateQueue = Promise.resolve();

export function idleJob() {
  return {
    status: "idle",
    progress: 0,
    progressMax: 100,
    message: "Ready to analyze bookmarks.",
    plans: [],
    logs: [],
    updatedAt: Date.now()
  };
}

export async function readJob() {
  const stored = await chrome.storage.local.get(JOB_KEY);
  return stored[JOB_KEY] ?? null;
}

export function updateJob(patch) {
  const applyUpdate = async () => {
    const stored = await chrome.storage.local.get(JOB_KEY);
    const current = stored[JOB_KEY] ?? idleJob();
    const { log, ...safePatch } = patch;
    // `logs` in the patch resets the log (a new run starts clean, "Clear"
    // empties it); `log` appends one entry or a list of entries.
    let logs = Array.isArray(patch.logs) ? patch.logs : current.logs ?? [];
    for (const entry of log ? [].concat(log) : []) {
      logs = appendLogEntry(logs, createLogEntry(entry.level ?? "info", entry.message));
    }
    const job = {
      ...current,
      ...safePatch,
      logs,
      updatedAt: patch.updatedAt ?? Date.now()
    };
    await chrome.storage.local.set({ [JOB_KEY]: job });
    return job;
  };

  const queued = updateQueue.then(applyUpdate, applyUpdate);
  updateQueue = queued.catch(() => {});
  return queued;
}
