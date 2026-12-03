import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Buttons drawn without Obsidian's fill or shadow. 0.2.3 dropped `background: transparent !important` and
// `box-shadow: none !important` (community directory CSS check): each one now clears the variables Obsidian's
// button rules read, in one rule of plugin.css.
const BARE = ["obmp-seg-opt", "obmp-revoke", "obmp-rotate", "obmp-proposal-mark"];

test("bare buttons clear Obsidian's button variables", () => {
  const css = readFileSync(new URL("../src/plugin.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const rule = /([^{}]+)\{([^{}]*--interactive-normal:\s*transparent[^{}]*)\}/.exec(css);
  assert.ok(rule, "no rule clears --interactive-normal");
  for (const v of ["--interactive-hover: transparent", "--input-shadow: none", "--input-shadow-hover: none"]) assert.ok(rule[2].includes(v), v);
  const sels = rule[1].split(",").map((s) => s.trim());
  for (const c of BARE) assert.ok(sels.includes(`.${c}`), `.${c} keeps Obsidian's button fill and shadow`);
  assert.ok(!css.includes("!important"));
});
