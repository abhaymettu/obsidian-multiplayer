// The Web Guest runs the plugin's shared UI code (plugin/src/shared) in a plain page. That code calls Obsidian's DOM
// helpers and activeDocument, which exist only inside the app; this installs the subset it uses, with Obsidian's names
// and options. A plain page has one window, so activeDocument is its document.
export interface DomInfo { cls?: string | string[]; text?: string; type?: string; attr?: Record<string, string | number | boolean | null> }

declare global {
  var activeDocument: Document;
  function createEl<K extends keyof HTMLElementTagNameMap>(tag: K, o?: DomInfo): HTMLElementTagNameMap[K];
  function createDiv(o?: DomInfo): HTMLDivElement;
  function createSpan(o?: DomInfo): HTMLSpanElement;
  function createFragment(): DocumentFragment;
}

function createEl<K extends keyof HTMLElementTagNameMap>(tag: K, o: DomInfo = {}): HTMLElementTagNameMap[K] {
  const el = activeDocument.createElement(tag);
  if (o.cls) el.className = Array.isArray(o.cls) ? o.cls.join(" ") : o.cls;
  if (o.text != null) el.textContent = o.text;
  if (o.type) el.setAttribute("type", o.type);
  for (const [k, v] of Object.entries(o.attr ?? {})) if (v !== null) el.setAttribute(k, String(v));
  return el;
}
function createDiv(o?: DomInfo): HTMLDivElement { return createEl("div", o); }
function createSpan(o?: DomInfo): HTMLSpanElement { return createEl("span", o); }
function createFragment(): DocumentFragment { return new DocumentFragment(); }

const w = window as unknown as Record<string, unknown>;
w.activeDocument = window.document;
w.createEl = createEl; w.createDiv = createDiv; w.createSpan = createSpan; w.createFragment = createFragment;
