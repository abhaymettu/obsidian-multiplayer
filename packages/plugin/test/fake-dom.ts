// A small element tree with Obsidian's HTMLElement helpers (createEl, createDiv, setText, toggleClass, ...), enough to
// render a Modal in node tests and read back what a person would see.
type Opts = { text?: string; cls?: string; attr?: Record<string, string>; type?: string };

export class FakeEl {
  readonly tagName: string;
  children: FakeEl[] = [];
  parent: FakeEl | null = null;
  classes = new Set<string>();
  attrs = new Map<string, string>();
  dataset: Record<string, string> = {};
  listeners = new Map<string, Array<(e: unknown) => unknown>>();
  ownText = "";
  value = "";
  checked = false;
  disabled = false;
  type = "";
  hidden = false;
  constructor(tag = "div") { this.tagName = tag.toUpperCase(); }
  get doc(): unknown { return null; }
  createEl(tag: string, o: Opts | string = {}): FakeEl {
    const opts = typeof o === "string" ? { cls: o } : o;
    const e = new FakeEl(tag);
    if (opts.text) e.ownText = opts.text;
    for (const c of (opts.cls ?? "").split(/\s+/).filter(Boolean)) e.classes.add(c);
    for (const [k, v] of Object.entries(opts.attr ?? {})) e.setAttribute(k, v);
    if (opts.type) e.type = opts.type;
    return this.appendChild(e);
  }
  createDiv(o: Opts | string = {}): FakeEl { return this.createEl("div", o); }
  createSpan(o: Opts | string = {}): FakeEl { return this.createEl("span", o); }
  appendChild(e: FakeEl): FakeEl { e.parent = this; this.children.push(e); return e; }
  empty(): void { this.children = []; this.ownText = ""; }
  setText(t: string): void { this.children = []; this.ownText = t; }
  addClass(c: string): void { this.classes.add(c); }
  removeClass(c: string): void { this.classes.delete(c); }
  hasClass(c: string): boolean { return this.classes.has(c); }
  toggleClass(c: string, on: boolean): void { if (on) this.classes.add(c); else this.classes.delete(c); }
  setAttribute(k: string, v: string): void { this.attrs.set(k, v); if (k.startsWith("data-")) this.dataset[k.slice(5).replace(/-(\w)/g, (_, x: string) => x.toUpperCase())] = v; }
  getAttribute(k: string): string | null { return this.attrs.get(k) ?? null; }
  addEventListener(t: string, f: (e: unknown) => unknown): void { this.listeners.set(t, [...(this.listeners.get(t) ?? []), f]); }
  click(): void { for (const f of this.listeners.get("click") ?? []) f({}); }
  focus(): void {}
  show(): void { this.hidden = false; }
  hide(): void { this.hidden = true; }
  get textContent(): string { return this.ownText + this.children.map((c) => c.textContent).join(""); }
  /** every descendant, depth first */
  all(): FakeEl[] { return this.children.flatMap((c) => [c, ...c.all()]); }
  /** ".a.b" class selectors only */
  querySelectorAll(sel: string): FakeEl[] {
    const want = sel.split(".").filter(Boolean);
    return this.all().filter((e) => want.every((c) => e.classes.has(c)));
  }
  find(sel: string): FakeEl | undefined { return this.querySelectorAll(sel)[0]; }
  byText(t: string): FakeEl | undefined { return this.all().find((e) => e.ownText === t); }
}
