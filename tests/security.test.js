import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { sanitizeAnalysisConfig } from "../lib/config.js";
import { detectDuplicateActions, normalizeModelActions } from "../lib/bookmark-core.js";
import { classifyBookmarkBatch, validateLocalEndpoint } from "../lib/llm-client.js";
import { isOpenableUrl, sanitizeDisplayText } from "../lib/text-safety.js";

const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

test("manifest requests only the permissions the extension needs", () => {
  assert.deepEqual([...manifest.permissions].sort(), ["bookmarks", "storage"]);
  assert.deepEqual(manifest.host_permissions, ["http://localhost/*", "http://127.0.0.1/*"]);
  assert.equal(manifest.content_scripts, undefined);
  assert.equal(manifest.externally_connectable, undefined);
  assert.equal(manifest.web_accessible_resources, undefined);
  assert.equal(manifest.version, packageJson.version);
});

test("manifest ships a strict content security policy limited to local endpoints", () => {
  const policy = manifest.content_security_policy?.extension_pages ?? "";
  const directives = Object.fromEntries(
    policy.split(";").map((part) => part.trim()).filter(Boolean).map((part) => {
      const [name, ...values] = part.split(/\s+/);
      return [name, values];
    })
  );

  assert.deepEqual(directives["script-src"], ["'self'"]);
  assert.deepEqual(directives["object-src"], ["'none'"]);
  assert.deepEqual(directives["base-uri"], ["'none'"]);
  assert.deepEqual(directives["connect-src"], ["http://localhost:*", "http://127.0.0.1:*"]);
  assert.doesNotMatch(policy, /unsafe-inline|unsafe-eval|https?:\/\/(?!localhost|127\.0\.0\.1)/);
});

test("validateLocalEndpoint accepts only plain http on loopback hosts", () => {
  assert.equal(validateLocalEndpoint("http://127.0.0.1:8080/v1/"), "http://127.0.0.1:8080/v1");
  assert.equal(validateLocalEndpoint("http://localhost:1234/v1"), "http://localhost:1234/v1");

  for (const rejected of [
    "https://localhost:1234/v1",
    "http://example.com/v1",
    "http://localhost.evil.com/v1",
    "http://localhost@evil.com/v1",
    "http://user:pass@localhost:1234/v1",
    "http://localhost:1234/v1?key=secret",
    "http://localhost:1234/v1#frag",
    "ftp://localhost/v1"
  ]) {
    assert.throws(() => validateLocalEndpoint(rejected), undefined, rejected);
  }
});

test("sanitizeAnalysisConfig keeps only known, well-typed fields", () => {
  assert.deepEqual(sanitizeAnalysisConfig(null), {
    endpoint: "",
    model: "",
    allowDeletion: false,
    batchSize: 10
  });

  const config = sanitizeAnalysisConfig({
    endpoint: "  http://localhost:1234/v1  ",
    model: "qwen\u202E-test\u0000",
    allowDeletion: "true",
    batchSize: 9999,
    extra: "ignored",
    __proto__: { polluted: true }
  });
  assert.deepEqual(config, {
    endpoint: "http://localhost:1234/v1",
    model: "qwen-test",
    allowDeletion: false,
    batchSize: 10
  });
  assert.equal(sanitizeAnalysisConfig({ allowDeletion: true, batchSize: "15" }).allowDeletion, true);
  assert.equal(sanitizeAnalysisConfig({ batchSize: "15" }).batchSize, 15);
});

test("sanitizeDisplayText removes spoofing characters but keeps real-world scripts", () => {
  assert.equal(sanitizeDisplayText("safe\u202Egnp.exe\u202C title"), "safegnp.exe title");
  assert.equal(sanitizeDisplayText("a\u0000b\u0007c\u200Bd\uFEFFe"), "abcde");
  assert.equal(sanitizeDisplayText("  many\n\n  spaces\t here "), "many spaces here");
  assert.equal(sanitizeDisplayText("x".repeat(500), 20).length, 20);
  assert.equal(sanitizeDisplayText(undefined), "");
  // Arabic text and joiners (needed for shaping and emoji sequences) survive.
  assert.equal(sanitizeDisplayText("مرحبا بالعالم"), "مرحبا بالعالم");
  assert.equal(sanitizeDisplayText("می\u200Cخواهم"), "می\u200Cخواهم");
  assert.equal(sanitizeDisplayText("👩\u200D💻"), "👩\u200D💻");
});

test("isOpenableUrl only allows http and https", () => {
  assert.equal(isOpenableUrl("https://example.com/a"), true);
  assert.equal(isOpenableUrl("http://localhost:3000"), true);
  for (const unsafe of [
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "file:///etc/passwd",
    "chrome://settings",
    "chrome-extension://abc/popup.html",
    "not a url",
    ""
  ]) {
    assert.equal(isOpenableUrl(unsafe), false, unsafe);
  }
});

test("model-proposed titles, folders and reasons cannot carry spoofing characters", () => {
  const bookmarks = [{ id: "1", title: "Original", url: "https://example.com", path: ["Inbox"] }];
  const [action] = normalizeModelActions({
    r: [{
      i: "1",
      a: "m",
      c: "Work\u202E / Dev\u0000ops",
      n: "Docs\u202Egnp\u202C",
      x: "Looks\u200B fine\u0007"
    }]
  }, bookmarks);

  assert.equal(action.title, "Docsgnp");
  assert.deepEqual(action.folderPath, ["Work", "Devops"]);
  assert.equal(action.reason, "Looks fine");
});

test("duplicate deletions record which bookmark is kept", () => {
  const actions = detectDuplicateActions([
    { id: "a", title: "A", url: "https://example.com/", path: ["X"], dateAdded: 1 },
    { id: "b", title: "B", url: "https://example.com", path: ["Y"], dateAdded: 2 }
  ]);
  assert.equal(actions[0].id, "b");
  assert.equal(actions[0].keeperId, "a");
});

function chatResponse(content) {
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
    status: 200,
    headers: { "Content-Type": "application/json" }
  });
}

const sampleBookmarks = [{ id: "1", title: "One", url: "https://example.com/1", path: ["Inbox"] }];

test("LLM requests never send credentials or referrers and flag bookmark text as untrusted", async () => {
  const originalFetch = globalThis.fetch;
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url, init };
    return chatResponse('{"r":[{"i":"1","a":"k"}]}');
  };
  try {
    await classifyBookmarkBatch({
      endpoint: "http://localhost:1234/v1",
      model: "m",
      bookmarks: sampleBookmarks,
      existingCategories: [],
      allowDeletion: false
    });
    assert.equal(captured.init.credentials, "omit");
    assert.equal(captured.init.cache, "no-store");
    assert.equal(captured.init.referrerPolicy, "no-referrer");
    assert.equal(captured.init.redirect, "error");
    assert.match(captured.init.body, /untrusted/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("oversized local LLM responses are rejected", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("x".repeat(3 * 1024 * 1024), {
    status: 200,
    headers: { "Content-Type": "application/json" }
  });
  try {
    await assert.rejects(
      classifyBookmarkBatch({
        endpoint: "http://localhost:1234/v1",
        model: "m",
        bookmarks: sampleBookmarks,
        existingCategories: [],
        allowDeletion: false
      }),
      /exceeded 2 MB/
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a shared request profile stops re-probing unsupported payload variants", async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async (url, init) => {
    requests += 1;
    const body = JSON.parse(init.body);
    if (body.response_format?.type === "json_schema") {
      return new Response("unsupported", { status: 400 });
    }
    return chatResponse('{"r":[{"i":"1","a":"k"}]}');
  };
  const call = (requestProfile) => classifyBookmarkBatch({
    endpoint: "http://localhost:8080/v1",
    model: "m",
    bookmarks: sampleBookmarks,
    existingCategories: [],
    allowDeletion: false,
    requestProfile
  });

  try {
    // Without a profile every batch pays for the three rejected variants.
    await call();
    await call();
    assert.equal(requests, 8);

    requests = 0;
    const requestProfile = { variantIndex: 0 };
    await call(requestProfile);
    assert.equal(requests, 4);
    assert.equal(requestProfile.variantIndex, 3);
    await call(requestProfile);
    assert.equal(requests, 5);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
