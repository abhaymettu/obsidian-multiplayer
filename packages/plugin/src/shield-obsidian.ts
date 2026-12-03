// Scoped exfiltration shield: shared views carry .obmp-shared, media is neutralized inside those containers,
// and one capture listener gates only clicks that start there. No global openers or prototypes are patched.
import { type App, type Plugin, TFile, editorInfoField } from "obsidian";
import { type Extension, Prec } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, MatchDecorator, ViewPlugin, type ViewUpdate, WidgetType } from "@codemirror/view";
import type { Controller } from "./controller";
import { BidiWidget } from "./shared/bidi-cm";
import { BIDI_RE, isExternalUrl, neutralize, neutralizeTree, pillifyBidi, restoreHeld, shieldChip, uriVerdict } from "./shared/shield";

function mutant(name: "noLivePreviewMediaShield" | "allowAllUriSchemes"): boolean {
  return !!(window as { __obmpMutant?: Record<string, boolean> }).__obmpMutant?.[name];
}
const loaded = new Set<string>();
const viewPath = (view: EditorView): string | null => view.state.field(editorInfoField, false)?.file?.path ?? null;

class MediaWidget extends WidgetType {
  readonly url: string;
  constructor(url: string) { super(); this.url = url; }
  override eq(o: MediaWidget): boolean { return o.url === this.url; }
  toDOM(view: EditorView): HTMLElement {
    const wrap = createSpan({ cls: "obmp-shield-slot" });
    if (loaded.has(this.url)) wrap.appendChild(img(this.url));
    else wrap.appendChild(shieldChip(view.dom.ownerDocument, () => { loaded.add(this.url); wrap.replaceChildren(img(this.url)); }));
    return wrap;
  }
  override ignoreEvent(): boolean { return true; }
}
function img(url: string): HTMLElement {
  return createEl("img", { cls: "obmp-shield-loaded", attr: { referrerpolicy: "no-referrer", alt: "", src: url } });
}
const MEDIA_RE = /!\[[^\]\n]*\]\(\s*<?((?:[a-zA-Z][a-zA-Z0-9+.-]*:)?\/\/[^\s)>]+)>?(?:\s+"[^"\n]*")?\s*\)|!\[\[((?:https?:)?\/\/[^\]|\n]+)(?:\|[^\]\n]*)?\]\]/gi;

function editorShield(ctrl: Controller): Extension {
  const bidi = new MatchDecorator({ regexp: BIDI_RE, decoration: (m) => Decoration.replace({ widget: new BidiWidget(m[0]) }) });
  const media = new MatchDecorator({ regexp: MEDIA_RE, decoration: (m) => Decoration.replace({ widget: new MediaWidget(m[1] ?? m[2]) }) });
  const plugin = ViewPlugin.fromClass(class {
    bidi: DecorationSet; media: DecorationSet; shared: boolean; on: boolean;
    readonly view: EditorView;
    constructor(view: EditorView) {
      this.view = view;
      const p = viewPath(view);
      this.shared = !!(p && ctrl.recordFor(p));
      this.on = !!(p && ctrl.shieldForPath(p)) && !mutant("noLivePreviewMediaShield");
      this.bidi = this.shared ? bidi.createDeco(view) : Decoration.none;
      this.media = this.on ? media.createDeco(view) : Decoration.none;
    }
    update(u: ViewUpdate): void {
      const p = viewPath(u.view), shared = !!(p && ctrl.recordFor(p)), on = !!(p && ctrl.shieldForPath(p)) && !mutant("noLivePreviewMediaShield");
      if (shared !== this.shared || on !== this.on) {
        this.shared = shared; this.on = on;
        this.bidi = shared ? bidi.createDeco(u.view) : Decoration.none;
        this.media = on ? media.createDeco(u.view) : Decoration.none;
        return;
      }
      if (shared) this.bidi = bidi.updateDeco(u, this.bidi);
      if (on) this.media = media.updateDeco(u, this.media);
    }
  }, {
    provide: (pl) => [
      EditorView.decorations.of((v) => v.plugin(pl)?.bidi ?? Decoration.none),
      EditorView.decorations.of((v) => v.plugin(pl)?.media ?? Decoration.none),
    ],
  });
  const sharedClass = EditorView.editorAttributes.compute(["doc", editorInfoField], (state): Record<string, string> => {
    const p = state.field(editorInfoField, false)?.file?.path;
    return p && ctrl.recordFor(p) ? { class: "obmp-shared" } : {};
  });
  return [Prec.highest(plugin), sharedClass];
}

function chipFor(held: Element, released: WeakSet<Element>): void {
  if (held.previousElementSibling?.classList.contains("obmp-shield-chip")) return;
  const chip = shieldChip(held.ownerDocument, () => { released.add(held); restoreHeld(held); chip.remove(); });
  held.parentElement?.insertBefore(chip, held);
}

function guard(root: Element, released: WeakSet<Element>): void {
  if (mutant("noLivePreviewMediaShield")) return;
  const held = new Set(neutralizeTree(root, (e) => released.has(e)));
  if (root.matches("[data-obmp-held]")) held.add(root);
  for (const e of Array.from(root.querySelectorAll("[data-obmp-held]"))) held.add(e);
  for (const e of held) if (!e.closest(".obmp-shield-slot")) chipFor(e, released);
}

// Bidi pills on every new node of a shared view (C43, U4: shield on or off); media held only while shielded.
function observeShared(el: Element, plugin: Plugin, shielded: () => boolean, released: WeakSet<Element>): void {
  if (shielded()) guard(el, released);
  const mo = new MutationObserver((recs) => {
    for (const r of recs) {
      const t = r.target as Element;
      if (t.closest?.(".obmp-shield-chip, .obmp-bidi")) continue;
      for (const n of Array.from(r.addedNodes)) {
        if (n.nodeType !== 1) continue;
        const e = n as Element;
        if (e.closest(".obmp-shield-chip, .obmp-bidi")) continue;
        if (!e.closest(".cm-editor")) pillifyBidi(e);
        if (shielded()) guard(e, released);
      }
      if (r.type === "attributes" && !released.has(t) && shielded()) guard(t, released);
    }
  });
  mo.observe(el, { subtree: true, childList: true, attributes: true, attributeFilter: ["src", "srcset", "style", "data", "poster"] });
  plugin.register(() => mo.disconnect());
}

export function installShield(plugin: Plugin, app: App, ctrl: Controller): void {
  plugin.registerEditorExtension(editorShield(ctrl));
  const released = new WeakSet<Element>();

  plugin.registerMarkdownPostProcessor((el, ctx) => {
    if (!ctrl.recordFor(ctx.sourcePath)) return;
    el.addClass("obmp-shared");
    pillifyBidi(el);
    if (ctrl.shieldForPath(ctx.sourcePath)) observeShared(el, plugin, () => ctrl.shieldForPath(ctx.sourcePath), released);
  }, -1000);

  // Canvas link nodes point their <webview>/<iframe> at the URL inside Obsidian's render frame, before any observer
  // runs. Each canvas instance gets an own-property addNode that gives its link nodes an own setFrameUrl: in a shielded
  // share the URL is held on the frame (data-obmp-src + chip) instead. Nothing outside that canvas object changes.
  type LinkNode = { url: string; frameEl?: HTMLElement | null; setFrameUrl?: () => void; obmpHeld?: true };
  type CanvasLike = { addNode: (n: LinkNode) => void; nodes?: Map<string, LinkNode>; obmpHooked?: true };
  const holdLinks = (view: { file?: TFile | null; canvas?: CanvasLike; containerEl?: HTMLElement }) => {
    const canvas = view.canvas;
    if (!canvas || canvas.obmpHooked) return;
    canvas.obmpHooked = true;
    const shielded = () => { const p = view.file?.path; return !!(p && ctrl.recordFor(p) && ctrl.shieldForPath(p)); };
    const wrapNode = (n: LinkNode) => {
      const own = n.setFrameUrl;
      if (typeof own !== "function" || n.obmpHeld) return;
      n.obmpHeld = true;
      n.setFrameUrl = function (this: LinkNode) {
        const fr = this.frameEl;
        if (fr && !released.has(fr) && !mutant("noLivePreviewMediaShield") && isExternalUrl(this.url) && shielded()) {
          fr.setAttribute("data-obmp-src", this.url);
          fr.setAttribute("data-obmp-held", "1");
          view.containerEl?.classList.add("obmp-shared");
          if (fr.parentElement?.isConnected) chipFor(fr, released);
          return;
        }
        own.call(this);
      };
    };
    const add = canvas.addNode;
    canvas.addNode = function (this: CanvasLike, n: LinkNode) { wrapNode(n); return add.call(this, n); };
    canvas.nodes?.forEach(wrapNode);
    plugin.register(() => { canvas.addNode = add; delete canvas.obmpHooked; });
  };
  type ViewRegistry = { viewByType?: Record<string, (leaf: unknown) => { file?: TFile | null; canvas?: CanvasLike; containerEl?: HTMLElement }> };
  const reg = (app as unknown as { viewRegistry?: ViewRegistry }).viewRegistry?.viewByType;
  const makeCanvas = reg?.canvas;
  if (reg && typeof makeCanvas === "function") {
    reg.canvas = (leaf) => { const v = makeCanvas(leaf); holdLinks(v); return v; };
    plugin.register(() => { reg.canvas = makeCanvas; });
  }

  const observed = new WeakSet<Element>();
  const markCanvas = () => {
    for (const leaf of app.workspace.getLeavesOfType("canvas")) {
      const f = (leaf.view as unknown as { file?: TFile | null }).file;
      const el = leaf.view.containerEl;
      holdLinks(leaf.view);
      if (!f || !ctrl.recordFor(f.path) || observed.has(el)) continue;
      observed.add(el);
      el.classList.add("obmp-shared");
      pillifyBidi(el);
      observeShared(el, plugin, () => !!(f && ctrl.shieldForPath(f.path)), released);
    }
  };
  plugin.registerEvent(app.workspace.on("layout-change", markCanvas));
  markCanvas();
  // the main window now, each popout window as it opens
  const eachWindow = (f: (doc: Document) => void) => { f(window.document); plugin.registerEvent(app.workspace.on("window-open", (w) => f(w.doc))); };

  // Obsidian's HTML blocks (Live Preview cm-html-embed, reading view) go through window.DOMPurify on an inert document,
  // then get attached and measured in the same task: hold media there, before any fetch. DOMPurify's own hook API,
  // armed only while an open leaf shows a shielded file.
  const armed = (): boolean => {
    let hit = false;
    app.workspace.iterateAllLeaves((leaf) => {
      const f = (leaf.view as unknown as { file?: TFile | null }).file;
      if (!hit && f && ctrl.shieldForPath(f.path)) hit = true;
    });
    return hit;
  };
  const purify = (window as unknown as { DOMPurify?: { addHook(h: string, f: (n: Node) => void): void; removeHook(h: string, f?: (n: Node) => void): void } }).DOMPurify;
  if (purify) {
    const hook = (n: Node) => { if (n.nodeType === 1 && !mutant("noLivePreviewMediaShield") && armed()) neutralize(n as Element); };
    purify.addHook("afterSanitizeAttributes", hook);
    plugin.register(() => purify.removeHook("afterSanitizeAttributes", hook));
    // the hook cannot tell which view a fragment is for: media it held outside a shared view goes back on attach
    const giveBack = new MutationObserver((recs) => {
      for (const r of recs) for (const n of Array.from(r.addedNodes)) {
        if (n.nodeType !== 1) continue;
        const e = n as Element;
        if (e.closest(".obmp-shared")) continue;
        const held = e.matches("[data-obmp-held]") ? [e] : [];
        for (const h of Array.from(e.querySelectorAll("[data-obmp-held]"))) if (!h.closest(".obmp-shared")) held.push(h);
        for (const h of held) restoreHeld(h);
      }
    });
    eachWindow((doc) => giveBack.observe(doc.body, { childList: true, subtree: true }));
    plugin.register(() => giveBack.disconnect());
  }

  const onClick = (e: MouseEvent) => {
    const t = e.target as Element | null;
    if (!t?.closest?.(".obmp-shared") || mutant("allowAllUriSchemes")) return;
    const a = t.closest("a[href], [data-href]");
    const href = a ? a.getAttribute("href") ?? a.getAttribute("data-href") : livePreviewHref(t);
    if (!href || uriVerdict(href) !== "block") return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation?.();
  };
  eachWindow((doc) => { for (const t of ["click", "auxclick", "mousedown"] as const) plugin.registerDomEvent(doc, t, onClick, { capture: true }); });
}

// Live Preview draws link text as CM6 spans (no <a>), and Obsidian opens it with window.open: read the link target
// from the document text under the click, so the capture listener gates it before Obsidian's own handler runs.
const LINK_RE = /\[[^\]\n]*\]\(\s*<?([^\s)>]+)>?(?:\s+"[^"\n]*")?\s*\)|<([a-zA-Z][a-zA-Z0-9+.-]*:[^\s>]+)>|\b([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s)\]>]+)/g;
export function linkAt(line: string, col: number): string | null {
  for (const m of line.matchAll(LINK_RE)) if (col >= m.index && col <= m.index + m[0].length) return m[1] ?? m[2] ?? m[3] ?? null;
  return null;
}
function livePreviewHref(t: Element): string | null {
  const cm = t.closest(".cm-editor");
  if (!cm || !t.closest(".cm-link, .cm-url, .cm-hmd-internal-link, .cm-underline, .external-link")) return null;
  const view = EditorView.findFromDOM(cm as HTMLElement);
  if (!view) return null;
  try {
    const pos = view.posAtDOM(t);
    const line = view.state.doc.lineAt(pos);
    return linkAt(line.text, pos - line.from);
  } catch {
    return null;
  }
}
