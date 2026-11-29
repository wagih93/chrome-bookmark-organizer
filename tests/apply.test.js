import test from "node:test";
import assert from "node:assert/strict";

import {
  applyBookmarkPlan,
  hasUndoBackup,
  undoLastBookmarkPlan
} from "../lib/chrome-bookmarks.js";
import { createFakeChrome } from "./helpers/fake-chrome.js";

function planFor(bookmark, overrides = {}) {
  return {
    id: bookmark.id,
    action: "move",
    title: bookmark.title,
    folderPath: ["Dev"],
    reason: "test",
    confidence: 0.9,
    source: "llm",
    bookmark: { ...bookmark, path: [] },
    selected: true,
    ...overrides
  };
}

async function withFakeChrome(options, run) {
  const fake = createFakeChrome(options);
  const original = globalThis.chrome;
  globalThis.chrome = fake.chromeApi;
  try {
    return await run(fake);
  } finally {
    globalThis.chrome = original;
  }
}

test("deletions are refused at the apply layer unless both gates are passed", async () => {
  await withFakeChrome({}, async (fake) => {
    const keep = fake.addBookmark("2", "Keep", "https://example.com/a");
    const doomed = fake.addBookmark("2", "Doomed", "https://example.com/b");
    const plans = [
      planFor(keep, { action: "rename", title: "Renamed" }),
      planFor(doomed, { action: "delete" })
    ];

    for (const options of [undefined, {}, { allowDeletion: true }, { deleteConsent: true }]) {
      await assert.rejects(applyBookmarkPlan(plans, options), /Removals require/);
    }
    // Nothing was touched and no undo snapshot was written.
    assert.equal(fake.nodes.get(doomed.id).title, "Doomed");
    assert.equal(fake.nodes.get(keep.id).title, "Keep");
    assert.equal(await hasUndoBackup(), false);

    const results = await applyBookmarkPlan(plans, { allowDeletion: true, deleteConsent: true });
    assert.equal(results.deleted, 1);
    assert.equal(results.renamed, 1);
    assert.equal(fake.nodes.has(doomed.id), false);
  });
});

test("undo restores deleted, renamed and moved bookmarks to their original place", async () => {
  await withFakeChrome({}, async (fake) => {
    const folder = fake.addFolder("2", "Inbox");
    const first = fake.addBookmark(folder.id, "First", "https://example.com/1");
    const second = fake.addBookmark(folder.id, "Second", "https://example.com/2");
    const third = fake.addBookmark(folder.id, "Third", "https://example.com/3");

    const results = await applyBookmarkPlan([
      planFor(first, { action: "move", folderPath: ["Dev", "Web"], title: "First (moved)" }),
      planFor(second, { action: "delete" }),
      planFor(third, { action: "rename", title: "Third (renamed)" })
    ], { allowDeletion: true, deleteConsent: true });

    assert.deepEqual([results.moved, results.renamed, results.deleted, results.skipped, results.failed], [1, 2, 1, 0, 0]);
    assert.equal(fake.nodes.get(third.id).parentId, folder.id, "rename must not move the bookmark");

    assert.equal(await undoLastBookmarkPlan(), 3);
    assert.equal(await hasUndoBackup(), false);

    const restored = fake.siblings(folder.id).map((node) => [node.title, node.url]);
    assert.deepEqual(restored, [
      ["First", "https://example.com/1"],
      ["Second", "https://example.com/2"],
      ["Third", "https://example.com/3"]
    ]);
  });
});

test("bookmarks changed after the analysis are skipped and never overwritten", async () => {
  await withFakeChrome({}, async (fake) => {
    const edited = fake.addBookmark("2", "Original title", "https://example.com/e");
    const moved = fake.addBookmark("2", "Moved by user", "https://example.com/m");
    const missing = fake.addBookmark("2", "Gone", "https://example.com/g");
    const fine = fake.addBookmark("2", "Fine", "https://example.com/f");
    const plans = [edited, moved, missing, fine].map((bookmark) => (
      planFor(bookmark, { action: "rename", title: `${bookmark.title} (new)` })
    ));

    // The user keeps working in Chrome while the plan is open in the popup.
    await chrome.bookmarks.update(edited.id, { title: "User edit" });
    const other = fake.addFolder("2", "Elsewhere");
    await chrome.bookmarks.move(moved.id, { parentId: other.id });
    await chrome.bookmarks.remove(missing.id);

    const results = await applyBookmarkPlan(plans);
    assert.equal(results.skipped, 3);
    assert.equal(results.renamed, 1);
    assert.equal(fake.nodes.get(edited.id).title, "User edit");
    assert.equal(fake.nodes.get(moved.id).title, "Moved by user");
    assert.equal(fake.nodes.get(fine.id).title, "Fine (new)");
    assert.equal(results.failures.length, 3);

    // The undo snapshot only covers what was really modified.
    assert.equal(fake.storage.lastBookmarkBackup.originals.length, 1);
    assert.equal(fake.storage.lastBookmarkBackup.originals[0].id, fine.id);
  });
});

test("a duplicate is not deleted when the bookmark it duplicates has disappeared", async () => {
  await withFakeChrome({}, async (fake) => {
    const keeper = fake.addBookmark("2", "Original", "https://example.com/d");
    const duplicate = fake.addBookmark("2", "Copy", "https://example.com/d");
    const plan = planFor(duplicate, { action: "delete", source: "duplicate", keeperId: keeper.id });

    await chrome.bookmarks.remove(keeper.id);
    const results = await applyBookmarkPlan([plan], { allowDeletion: true, deleteConsent: true });

    assert.equal(results.deleted, 0);
    assert.equal(results.skipped, 1);
    assert.equal(fake.nodes.has(duplicate.id), true);
  });
});

test("the previous undo snapshot survives an apply that changes nothing", async () => {
  await withFakeChrome({}, async (fake) => {
    const bookmark = fake.addBookmark("2", "Stale", "https://example.com/s");
    fake.storage.lastBookmarkBackup = { createdAt: "earlier", originals: [{ id: "x", action: "rename", title: "Old" }] };
    const plan = planFor(bookmark, { action: "rename", title: "New" });
    await chrome.bookmarks.update(bookmark.id, { title: "Changed" });

    const results = await applyBookmarkPlan([plan]);
    assert.equal(results.skipped, 1);
    assert.equal(fake.storage.lastBookmarkBackup.createdAt, "earlier");
  });
});

test("one failing bookmark does not abort the rest and is reported", async () => {
  await withFakeChrome({}, async (fake) => {
    const bad = fake.addBookmark("2", "Bad", "https://example.com/bad");
    const good = fake.addBookmark("2", "Good", "https://example.com/good");
    fake.failOn.move.add(bad.id);

    const results = await applyBookmarkPlan([planFor(bad), planFor(good)]);
    assert.equal(results.failed, 1);
    assert.equal(results.moved, 1);
    assert.match(results.failures[0], /Move rejected/);
    assert.deepEqual(fake.storage.lastBookmarkBackup.originals.map((entry) => entry.id), [good.id]);
  });
});

test("organized folders are created under the Other bookmarks root in any UI language", async () => {
  await withFakeChrome({ otherBookmarksTitle: "Autres favoris" }, async (fake) => {
    const bookmark = fake.addBookmark("1", "Page", "https://example.com/p");
    await applyBookmarkPlan([planFor(bookmark, { folderPath: ["Dev", "Web"] })]);

    const organized = fake.siblings("2").find((node) => node.title === "AI Organized");
    assert.ok(organized, "AI Organized must live under id 2, not under the bookmarks bar");
    assert.equal(fake.siblings("1").some((node) => node.title === "AI Organized"), false);
    const dev = fake.siblings(organized.id)[0];
    const web = fake.siblings(dev.id)[0];
    assert.deepEqual([dev.title, web.title], ["Dev", "Web"]);
    assert.equal(fake.nodes.get(bookmark.id).parentId, web.id);
  });
});

test("apply refuses to guess a destination when Other bookmarks cannot be found", async () => {
  await withFakeChrome({ includeOtherRoot: false }, async (fake) => {
    const bookmark = fake.addBookmark("1", "Page", "https://example.com/p");
    const results = await applyBookmarkPlan([planFor(bookmark)]);
    assert.equal(results.failed, 1);
    assert.match(results.failures[0], /Other bookmarks/);
    assert.equal(fake.nodes.get(bookmark.id).parentId, "1");
    assert.equal(await hasUndoBackup(), false, "no snapshot for an apply that changed nothing");
  });
});

test("a failed apply puts the previous undo snapshot back", async () => {
  await withFakeChrome({ includeOtherRoot: false }, async (fake) => {
    const bookmark = fake.addBookmark("1", "Page", "https://example.com/p");
    const previous = { createdAt: "earlier", originals: [{ id: "x", action: "rename", title: "Old" }] };
    fake.storage.lastBookmarkBackup = previous;

    const results = await applyBookmarkPlan([planFor(bookmark)]);
    assert.equal(results.failed, 1);
    assert.deepEqual(fake.storage.lastBookmarkBackup, previous);
  });
});

test("undo keeps only unrestored items after a partial failure and retries safely", async () => {
  await withFakeChrome({}, async (fake) => {
    const folder = fake.addFolder("2", "Inbox");
    const a = fake.addBookmark(folder.id, "A", "https://example.com/a");
    const b = fake.addBookmark(folder.id, "B", "https://example.com/b");
    await applyBookmarkPlan([
      planFor(a, { action: "delete" }),
      planFor(b, { action: "rename", title: "B2" })
    ], { allowDeletion: true, deleteConsent: true });

    // Restoring "B" fails because the user deleted it meanwhile.
    await chrome.bookmarks.remove(b.id);
    await assert.rejects(undoLastBookmarkPlan(), /1 bookmark\(s\) could not be restored/);

    // "A" is back exactly once and only the failed item is kept for a retry.
    assert.equal(fake.siblings(folder.id).filter((node) => node.url === "https://example.com/a").length, 1);
    assert.deepEqual(fake.storage.lastBookmarkBackup.originals.map((entry) => entry.id), [b.id]);

    await assert.rejects(undoLastBookmarkPlan(), /1 bookmark\(s\) could not be restored/);
    assert.equal(fake.siblings(folder.id).filter((node) => node.url === "https://example.com/a").length, 1);
  });
});

test("undo falls back to appending when the original index no longer exists", async () => {
  await withFakeChrome({}, async (fake) => {
    const folder = fake.addFolder("2", "Inbox");
    const a = fake.addBookmark(folder.id, "A", "https://example.com/a");
    const b = fake.addBookmark(folder.id, "B", "https://example.com/b");
    const c = fake.addBookmark(folder.id, "C", "https://example.com/c");
    await applyBookmarkPlan([planFor(c, { action: "delete" })], { allowDeletion: true, deleteConsent: true });
    await chrome.bookmarks.remove(b.id);
    await chrome.bookmarks.remove(a.id);

    // The saved index (2) is now out of bounds for the emptied folder.
    assert.equal(await undoLastBookmarkPlan(), 1);
    assert.deepEqual(fake.siblings(folder.id).map((node) => node.title), ["C"]);
  });
});
