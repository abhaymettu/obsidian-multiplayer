import { test } from "node:test";
import assert from "node:assert/strict";
import { bidiLabel, uriVerdict, isExternalUrl, cssHasExternalUrl, spellBidi } from "../src/shared/shield.ts";

test("URI allowlist (AINV-08)", () => {
  for (const u of ["https://a.b/x", "http://a", "mailto:x@y.z", "MAILTO:x@y"]) assert.equal(uriVerdict(u), "external", u);
  for (const u of ["Note.md", "#h", "./x", "app://local/x"]) assert.equal(uriVerdict(u), "internal", u);
  assert.equal(uriVerdict("obsidian://open?vault=v&file=n"), "open-note");
  for (const u of ["javascript:alert(1)", " JaVaScRiPt:alert(1)", "java\tscript:alert(1)", "data:text/html,<script>", "obsidian://advanced-uri?vault=v&commandid=x", "obsidian://new?x", "vbscript:x", "file:///etc/passwd", "//evil.example/x", "\u0001javascript:x"])
    assert.equal(uriVerdict(u), "block", JSON.stringify(u));
});

test("bidi pills and external media detection", () => {
  assert.equal(bidiLabel("\u202E"), "[RLO U+202E]");
  assert.equal(bidiLabel("\u2066"), "[LRI U+2066]");
  assert.equal(spellBidi("a\u202Eb"), "a[RLO U+202E]b");
  assert.ok(isExternalUrl("http://x/y.png") && isExternalUrl("//x/y") && !isExternalUrl("data:image/png;base64,AA") && !isExternalUrl("app://x") && !isExternalUrl("img.png"));
  assert.ok(cssHasExternalUrl("background:url( 'https://x/y' )") && cssHasExternalUrl("@import 'http://x'") && !cssHasExternalUrl("background:url(data:x)"));
});
