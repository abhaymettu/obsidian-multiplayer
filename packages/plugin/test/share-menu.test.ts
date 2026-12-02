import { test } from "node:test";
import assert from "node:assert/strict";
import { TFile, TFolder } from "obsidian";
import { shareMenuEligible } from "../src/share-menu.ts";

const file = (path: string, extension: string) => Object.assign(new TFile(path), { extension });

test("Share live is offered for markdown, canvas, base and folders, never images", () => {
  assert.equal(shareMenuEligible(file("Note.md", "md")), true);
  assert.equal(shareMenuEligible(file("Board.canvas", "canvas")), true);
  assert.equal(shareMenuEligible(file("Data.base", "base")), true);
  assert.equal(shareMenuEligible(new TFolder("Folder")), true);
  assert.equal(shareMenuEligible(file("Image.png", "png")), false);
});
