import { test } from "node:test";
import assert from "node:assert/strict";
import { neutralize, restoreHeld } from "../src/shared/shield.ts";

// Electron's <webview> puts src back when it is removed (WebViewAttribute handleMutation); a held frame must point
// somewhere harmless instead, or every scoped-observer pass re-fires on the restored src and the renderer spins.
class Webview {
  readonly tagName = "WEBVIEW";
  attrs = new Map<string, string>();
  writes = 0;
  getAttribute(n: string) { return this.attrs.get(n) ?? null; }
  setAttribute(n: string, v: string) { this.writes++; this.attrs.set(n, v); }
  removeAttribute(n: string) {
    const old = this.attrs.get(n);
    this.attrs.delete(n);
    if (n === "src" && old) this.attrs.set(n, old);
  }
}

test("held webview src points at about:blank and survives Electron's restore-on-remove", () => {
  const wv = new Webview();
  wv.setAttribute("src", "https://evil.example/x");
  assert.equal(neutralize(wv as unknown as Element), true);
  assert.equal(wv.getAttribute("src"), "about:blank");
  assert.equal(wv.getAttribute("data-obmp-src"), "https://evil.example/x");
  assert.equal(neutralize(wv as unknown as Element), false, "second pass finds nothing to hold");
  restoreHeld(wv as unknown as Element);
  assert.equal(wv.getAttribute("src"), "https://evil.example/x");
});
