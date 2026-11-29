import test from "node:test";
import assert from "node:assert/strict";

import { readJob, updateJob } from "../lib/job-store.js";

function withStorage(run) {
  const original = globalThis.chrome;
  const storage = {};
  globalThis.chrome = {
    storage: {
      local: {
        async get(key) {
          // Yield so interleaved callers would corrupt each other without the queue.
          await new Promise((resolve) => setTimeout(resolve, 1));
          return { [key]: storage[key] };
        },
        async set(values) { Object.assign(storage, structuredClone(values)); }
      }
    }
  };
  return run(storage).finally(() => { globalThis.chrome = original; });
}

test("concurrent job updates are serialized and none is lost", () => withStorage(async () => {
  await Promise.all(Array.from({ length: 10 }, (_, index) => (
    updateJob({ log: { level: "info", message: `entry ${index}` }, [`field${index}`]: index })
  )));
  const job = await readJob();
  assert.equal(job.logs.length, 10);
  for (let index = 0; index < 10; index += 1) {
    assert.equal(job[`field${index}`], index);
  }
}));

test("a logs reset clears the log and log accepts several entries", () => withStorage(async () => {
  await updateJob({ log: { level: "info", message: "old" } });
  await updateJob({ logs: [], log: [{ level: "warning", message: "a" }, { level: "success", message: "b" }] });
  const job = await readJob();
  assert.deepEqual(job.logs.map((entry) => entry.message), ["a", "b"]);

  await updateJob({ logs: [] });
  assert.deepEqual((await readJob()).logs, []);
}));
