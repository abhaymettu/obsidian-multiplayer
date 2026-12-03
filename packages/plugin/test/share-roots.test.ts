// P0-1, P0-2: a share record follows a rename or move of its root (or a folder above it) in the vault.
// P0-3: a new root never overlaps a recorded one; the Join dialog offers the first free "Shared" folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { followRename, freeFolder, rootConflict } from "../src/share-roots.ts";

const R = (room: string, root_path: string) => ({ room_id_b64u: room, root_path });

test("followRename: the root folder itself renamed", () => {
  assert.deepEqual(followRename([R("a", "Projects"), R("b", "Other")], "Projects", "Projects 2026"), [R("a", "Projects 2026"), R("b", "Other")]);
});

test("followRename: an ancestor folder moved takes every root below it", () => {
  assert.deepEqual(followRename([R("a", "Work/Projects"), R("b", "Work/Plan.md"), R("c", "Workshop")], "Work", "Archive/Work"),
    [R("a", "Archive/Work/Projects"), R("b", "Archive/Work/Plan.md"), R("c", "Workshop")]);
});

test("followRename: a shared note renamed", () => {
  assert.deepEqual(followRename([R("a", "Notes/Plan.md")], "Notes/Plan.md", "Notes/Plan v2.md"), [R("a", "Notes/Plan v2.md")]);
});

test("followRename: an unrelated path, a file inside a root, or a sibling prefix change nothing", () => {
  const recs = [R("a", "Projects"), R("b", "Notes/Plan.md")];
  assert.equal(followRename(recs, "Elsewhere", "Elsewhere 2"), null);
  assert.equal(followRename(recs, "Projects/a.md", "Projects/b.md"), null);
  assert.equal(followRename(recs, "Proj", "Proj 2"), null);
  assert.equal(followRename(recs, "Notes/Plan.md.bak", "x"), null);
});

test("rootConflict: equal, inside or above a recorded root conflicts; a sibling prefix does not", () => {
  const recs = [R("a", "Shared"), R("b", "Notes/Plan.md")];
  assert.equal(rootConflict(recs, "Shared"), "Shared");
  assert.equal(rootConflict(recs, "Shared/inner"), "Shared");
  assert.equal(rootConflict(recs, "Shared/"), "Shared");
  assert.equal(rootConflict(recs, "Notes"), "Notes/Plan.md");
  assert.equal(rootConflict(recs, "Notes/Plan.md"), "Notes/Plan.md");
  assert.equal(rootConflict(recs, "Shared 2"), null);
  assert.equal(rootConflict(recs, "Notes/Plan.md.bak"), null);
  assert.equal(rootConflict(recs, "Other"), null);
});

test("freeFolder: the first of Shared, Shared 2, Shared 3 that no share root overlaps and the vault does not hold", () => {
  assert.equal(freeFolder([], () => false), "Shared");
  assert.equal(freeFolder([R("a", "Shared")], () => false), "Shared 2");
  assert.equal(freeFolder([R("a", "Shared"), R("b", "Shared 2/Plan.md")], () => false), "Shared 3");
  assert.equal(freeFolder([], (p) => p === "Shared"), "Shared 2");
});
