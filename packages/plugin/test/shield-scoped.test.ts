import { test } from "node:test";
import assert from "node:assert/strict";
import { installShield } from "../src/shield-obsidian.ts";

class FakeEl {
  children: FakeEl[] = [];
  parentElement: FakeEl | null = null;
  attrs = new Map<string, string>();
  readonly tagName: string;
  readonly ownerDocument: unknown;
  constructor(tagName = "DIV", ownerDocument: unknown = null) { this.tagName = tagName; this.ownerDocument = ownerDocument; }
  closest(sel: string): FakeEl | null {
    if (sel === ".obmp-shared") return this.hasClass("obmp-shared") ? this : this.parentElement?.closest(sel) ?? null;
    if (sel === "a[href], [data-href]") return this.getAttribute("href") != null || this.getAttribute("data-href") != null ? this : null;
    return null;
  }
  hasClass(c: string) { return (this.attrs.get("class") ?? "").split(/\s+/).includes(c); }
  addClass(c: string) { if (!this.hasClass(c)) this.attrs.set("class", `${this.attrs.get("class") ?? ""} ${c}`.trim()); }
  getAttribute(n: string) { return this.attrs.get(n) ?? null; }
  setAttribute(n: string, v: string) { this.attrs.set(n, v); }
  removeAttribute(n: string) { this.attrs.delete(n); }
  matches(sel: string) { return sel === "[data-obmp-held]" && this.attrs.has("data-obmp-held"); }
  querySelectorAll() { return [] as never[]; }
}

function rig() {
  const listeners: Array<(...a: unknown[]) => unknown> = [];
  const doc = { listeners };
  (globalThis as { document?: unknown }).document = doc;
  (globalThis as { window?: unknown }).window = globalThis;
  const plugin = {
    registerEditorExtension() {}, registerMarkdownPostProcessor() {}, register() {}, registerEvent() {},
    registerDomEvent(_el: unknown, type: string, cb: (...a: unknown[]) => unknown, o?: { capture?: boolean }) { if ((type === "click" || type === "auxclick") && o?.capture) listeners.push(cb); },
  };
  const app = { workspace: { on: () => ({}), iterateAllLeaves() {}, getLeavesOfType: () => [], getActiveFile: () => null }, vault: { on: () => ({}) } };
  const ctrl = { recordFor: () => null, shieldForPath: () => false, host: { settings: { shares: [] } }, shieldOn: () => true, onOp: () => () => {} };
  return { plugin, app, ctrl, listeners, doc };
}

test("scoped shield never patches globals and blocks only unsafe clicks inside shared content", () => {
  const before = {
    setAttribute: (globalThis as { Element?: unknown }).Element && (globalThis as never as { Element: { prototype: { setAttribute: unknown } } }).Element.prototype.setAttribute,
    open: (globalThis as { open?: unknown }).open,
  };
  const r = rig();
  installShield(r.plugin as never, r.app as never, r.ctrl as never);
  assert.equal((globalThis as { open?: unknown }).open, before.open);
  assert.ok(r.listeners.length >= 1);

  const shared = new FakeEl();
  shared.addClass("obmp-shared");
  const bad = new FakeEl("A");
  bad.setAttribute("href", "javascript:alert(1)");
  bad.parentElement = shared;
  const outside = new FakeEl("A");
  outside.setAttribute("href", "javascript:alert(1)");
  const ev = (target: FakeEl) => ({ target, defaultPrevented: false, stopped: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; }, stopImmediatePropagation() { this.stopped = true; } });
  const inner = ev(bad);
  r.listeners[0]!(inner);
  assert.equal(inner.defaultPrevented, true);
  const outer = ev(outside);
  r.listeners[0]!(outer);
  assert.equal(outer.defaultPrevented, false);
});

test("Live Preview link text resolves to its target under the click", async () => {
  const { linkAt } = await import("../src/shield-obsidian.ts");
  const line = 'see [doc](file:///etc/passwd "t") and <obsidian://new?x> or https://ok.example/a';
  assert.equal(linkAt(line, line.indexOf("doc")), "file:///etc/passwd");
  assert.equal(linkAt(line, line.indexOf("obsidian")), "obsidian://new?x");
  assert.equal(linkAt(line, line.indexOf("ok.example")), "https://ok.example/a");
  assert.equal(linkAt(line, 1), null);
});
