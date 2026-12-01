// AINV-08 exfiltration shield inside Obsidian (UNIFIED-SPEC 6.1, D16): Live Preview, reading view, canvas,
// hover previews; URI allowlist on every link path; bidi pills; formula-cell notice. Per share, default ON when
// the share holds an agent or a link cap (Controller.shieldOn).
import { type App, Notice, type Plugin, TFile, editorInfoField } from "obsidian";
import { type Extension, Prec } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, MatchDecorator, ViewPlugin, type ViewUpdate, WidgetType } from "@codemirror/view";
import { around } from "monkey-around";
import type { Controller } from "./controller";
import { BidiWidget } from "./shared/bidi-cm";
import { CsvFormulaWatch } from "./shared/csv-watch";
import { BIDI_RE, isExternalUrl, neutralize, neutralizeTree, pillifyBidi, restoreHeld, shieldChip, spellBidi, uriVerdict } from "./shared/shield";

/** Test-only null arms (6.2): production never sets window.__obmpMutant. */
function mutant(name: "noLivePreviewMediaShield" | "allowAllUriSchemes"): boolean {
  return !!(window as unknown as { __obmpMutant?: Record<string, boolean> }).__obmpMutant?.[name];
}

/** URLs the user chose to `Load` this session. */
const loaded = new Set<string>();

function viewPath(view: EditorView): string | null {
  return view.state.field(editorInfoField, false)?.file?.path ?? null;
}

class MediaWidget extends WidgetType {
  constructor(readonly url: string, readonly tag: "img" | "iframe") {
    super();
  }
  override eq(o: MediaWidget): boolean {
    return o.url === this.url && o.tag === this.tag;
  }
  toDOM(view: EditorView): HTMLElement {
    const doc = view.dom.ownerDocument;
    const wrap = doc.createElement("span");
    wrap.className = "obmp-shield-slot";
    if (loaded.has(this.url)) {
      wrap.appendChild(loadedEl(doc, this.url, this.tag));
      return wrap;
    }
    wrap.appendChild(
      shieldChip(doc, () => {
        loaded.add(this.url);
        wrap.replaceChildren(loadedEl(doc, this.url, this.tag));
      }),
    );
    return wrap;
  }
  override ignoreEvent(): boolean {
    return true;
  }
}

function loadedEl(doc: Document, url: string, tag: "img" | "iframe"): HTMLElement {
  const e = doc.createElement(tag);
  e.setAttribute("referrerpolicy", "no-referrer");
  if (tag === "iframe") {
    e.setAttribute("sandbox", "");
    e.setAttribute("credentialless", "");
  } else (e as HTMLImageElement).alt = "";
  e.className = "obmp-shield-loaded";
  e.setAttribute("src", url);
  return e;
}

// ![alt](http...), ![[http...]], <img|iframe|video|audio|source|embed ... src="http...">, any HTML line with css url(http...)
const MEDIA_RE = /!\[[^\]\n]*\]\(\s*<?((?:[a-zA-Z][a-zA-Z0-9+.-]*:)?\/\/[^\s)>]+)>?(?:\s+"[^"\n]*")?\s*\)|!\[\[((?:https?:)?\/\/[^\]|\n]+)(?:\|[^\]\n]*)?\]\]|<(img|iframe|video|audio|source|embed|object)\b[^>\n]*?\b(?:src|data|poster)\s*=\s*["']?((?:[a-zA-Z][a-zA-Z0-9+.-]*:)?\/\/[^"'\s>]+)[^>\n]*>|<(?:[a-zA-Z][\w-]*)\b[^\n]*?\burl\(\s*["']?((?:[a-zA-Z][a-zA-Z0-9+.-]*:)?\/\/[^"'()\s>]+)[^\n]*/gi;

function shieldPlugin(ctrl: Controller): Extension {
  const bidi = new MatchDecorator({ regexp: BIDI_RE, decoration: (m) => Decoration.replace({ widget: new BidiWidget(m[0]) }) });
  const media = new MatchDecorator({
    regexp: MEDIA_RE,
    decoration: (m) => Decoration.replace({ widget: new MediaWidget(m[1] ?? m[2] ?? m[4] ?? m[5], m[3]?.toLowerCase() === "iframe" ? "iframe" : "img") }),
  });
  const plugin = ViewPlugin.fromClass(
    class {
      bidi: DecorationSet;
      media: DecorationSet;
      on: boolean;
      shared: boolean;
      constructor(readonly view: EditorView) {
        const p = viewPath(view);
        this.shared = !!(p && ctrl.recordFor(p));
        this.on = !!(p && ctrl.shieldForPath(p)) && !mutant("noLivePreviewMediaShield");
        this.bidi = this.shared ? bidi.createDeco(view) : Decoration.none;
        this.media = this.on ? media.createDeco(view) : Decoration.none;
      }
      update(u: ViewUpdate): void {
        const p = viewPath(u.view);
        const shared = !!(p && ctrl.recordFor(p));
        const on = !!(p && ctrl.shieldForPath(p)) && !mutant("noLivePreviewMediaShield");
        if (shared !== this.shared || on !== this.on) {
          this.shared = shared;
          this.on = on;
          this.bidi = shared ? bidi.createDeco(u.view) : Decoration.none;
          this.media = on ? media.createDeco(u.view) : Decoration.none;
          return;
        }
        if (shared) this.bidi = bidi.updateDeco(u, this.bidi);
        if (on) this.media = media.updateDeco(u, this.media);
      }
    },
    {
      provide: (pl) => [
        EditorView.decorations.of((v) => v.plugin(pl)?.bidi ?? Decoration.none),
        // media stays replaced while the cursor is elsewhere; on the line being edited Obsidian shows source anyway
        EditorView.decorations.of((v) => {
          const d = v.plugin(pl)?.media ?? Decoration.none;
          if (d === Decoration.none) return d;
          const sel = v.state.selection.main;
          const line = v.state.doc.lineAt(sel.head);
          return d.update({ filter: (from, to) => to < line.from || from > line.to });
        }),
      ],
    },
  );
  return Prec.highest(plugin);
}

/** Links: one gate for clicks, middle clicks, window.open and obsidian:// dispatch. */
function blocked(href: string | null | undefined): boolean {
  if (!href || mutant("allowAllUriSchemes")) return false;
  return uriVerdict(href) === "block";
}

export function installShield(plugin: Plugin, app: App, ctrl: Controller): void {
  plugin.registerEditorExtension(shieldPlugin(ctrl));

  // which open views sit in a shielded share
  const shieldedRoot = (el: Element): boolean => {
    if (el.closest(".hover-popover")) return ctrl.host.settings.shares.some((s) => ctrl.shieldOn(s.room_id_b64u));
    const leafEl = el.closest(".workspace-leaf-content");
    if (!leafEl) return false;
    let hit = false;
    app.workspace.iterateAllLeaves((leaf) => {
      if (hit || leaf.view.containerEl !== leafEl) return;
      const f = (leaf.view as unknown as { file?: TFile | null }).file;
      hit = !!(f && ctrl.shieldForPath(f.path));
    });
    return hit;
  };
  const sharedRoot = (el: Element): boolean => {
    const leafEl = el.closest(".workspace-leaf-content");
    let hit = false;
    app.workspace.iterateAllLeaves((leaf) => {
      if (hit || leaf.view.containerEl !== leafEl) return;
      const f = (leaf.view as unknown as { file?: TFile | null }).file;
      hit = !!(f && ctrl.recordFor(f.path));
    });
    return hit;
  };

  const released = new WeakSet<Element>();
  const chipFor = (held: Element) => {
    if (held.previousElementSibling?.classList.contains("obmp-shield-chip")) return;
    const chip = shieldChip(document, () => {
      released.add(held);
      restoreHeld(held);
      chip.remove();
    });
    held.parentElement?.insertBefore(chip, held);
  };
  const guard = (root: Element) => {
    if (mutant("noLivePreviewMediaShield")) return;
    // C38: an element the user released with Load keeps its media when the observer sees it again
    const held = new Set(neutralizeTree(root, (e) => released.has(e)));
    // elements the sanitizer hook already held arrive without a chip
    if (root.matches("[data-obmp-held]")) held.add(root);
    for (const e of Array.from(root.querySelectorAll("[data-obmp-held]"))) held.add(e);
    for (const e of held) if (!e.closest(".obmp-shield-slot")) chipFor(e);
  };

  // Obsidian's HTML blocks (Live Preview cm-html-embed, reading view) go through window.DOMPurify on an
  // inert document, then get attached and measured in the same task: hold media there, before any fetch.
  // armed while any open leaf shows a shielded file; read at sanitize time so a note being opened counts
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
    const hook = (n: Node) => {
      if (n.nodeType === 1 && !mutant("noLivePreviewMediaShield") && armed()) neutralize(n as Element);
    };
    purify.addHook("afterSanitizeAttributes", hook);
    plugin.register(() => purify.removeHook("afterSanitizeAttributes", hook));
  }

  // Canvas link nodes: Obsidian sets src (and calls loadURL) on a <webview> (desktop) or <iframe> (mobile)
  // itself, often before the node is attached, so hold the URL at the setter.
  const holdFrame = (el: Element, url: string): boolean => {
    if (released.has(el) || !el.classList.contains("canvas-link") || mutant("noLivePreviewMediaShield") || !isExternalUrl(url) || !armed()) return false;
    el.setAttribute("data-obmp-src", url);
    el.setAttribute("data-obmp-held", "1");
    const box = el.parentElement;
    if (box?.isConnected && shieldedRoot(box)) chipFor(el);
    return true;
  };
  // <iframe> src is a native accessor; Electron's <webview> keeps src on the instance and writes it with setAttribute
  const frameProtos: object[] = [HTMLIFrameElement.prototype];
  plugin.register(
    around(Element.prototype as { setAttribute: (n: string, v: string) => void }, {
      setAttribute: (next) =>
        function (this: Element, n: string, v: string) {
          if (n === "src" && (this.tagName === "WEBVIEW" || this.tagName === "IFRAME") && holdFrame(this, String(v))) return;
          return next.call(this, n, v);
        },
    }),
  );
  try {
    const wv = Object.getPrototypeOf(document.createElement("webview")) as object;
    if (typeof (wv as { loadURL?: unknown }).loadURL === "function") frameProtos.push(wv);
  } catch {
    /* no webview tag outside Electron */
  }
  for (const proto of frameProtos) {
    let owner: object | null = proto;
    let desc: PropertyDescriptor | undefined;
    while (owner && !(desc = Object.getOwnPropertyDescriptor(owner, "src"))) owner = Object.getPrototypeOf(owner);
    if (desc?.set && desc.get) {
      const { get, set } = desc;
      const own = owner === proto;
      Object.defineProperty(proto, "src", {
        configurable: true,
        enumerable: desc.enumerable,
        get,
        set(this: Element, v: string) {
          if (holdFrame(this, String(v))) return;
          set.call(this, v);
        },
      });
      plugin.register(() => {
        if (own) Object.defineProperty(proto, "src", desc as PropertyDescriptor);
        else delete (proto as Record<string, unknown>).src;
      });
    }
    if (typeof (proto as { loadURL?: unknown }).loadURL === "function") {
      plugin.register(
        around(proto as { loadURL: (u: string, ...r: unknown[]) => unknown }, {
          loadURL: (next) =>
            function (this: Element, u: string, ...rest: unknown[]) {
              if (holdFrame(this, String(u))) return Promise.resolve();
              return next.call(this, u, ...rest);
            },
        }),
      );
    }
  }

  // reading view and embeds: neutralize before the section is attached, pill bidi controls
  plugin.registerMarkdownPostProcessor((el, ctx) => {
    if (!ctrl.recordFor(ctx.sourcePath)) return;
    if (ctrl.shieldForPath(ctx.sourcePath)) guard(el);
    pillifyBidi(el);
  }, -1000);

  // backstop for every other renderer (canvas link and file nodes, Live Preview embeds, hover previews)
  const mo = new MutationObserver((recs) => {
    for (const r of recs) {
      if (r.type === "attributes") {
        const t = r.target as Element;
        if (t.getAttribute("data-obmp-held") == null && !released.has(t) && shieldedRoot(t)) guard(t);
        continue;
      }
      for (const n of Array.from(r.addedNodes)) {
        if (n.nodeType !== 1) continue;
        const e = n as Element;
        if (e.closest(".obmp-shield-slot, .obmp-shield-loaded")) continue;
        // C43: live canvas edits re-render card text; pills on every new node in a shared canvas (U4: shield on or
        // off, as the layout-change pass), never inside CodeMirror's own DOM
        if (e.closest('.workspace-leaf-content[data-type="canvas"]') && !e.closest(".cm-editor") && sharedRoot(e)) pillifyBidi(e);
        if (shieldedRoot(e)) guard(e);
        // the sanitizer hook holds media for every open view; give it back outside shielded shares
        else if (e.closest(".workspace-leaf-content"))
          for (const h of [e, ...Array.from(e.querySelectorAll("[data-obmp-held]"))]) if (h.getAttribute("data-obmp-held") != null) restoreHeld(h);
      }
    }
  });
  mo.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["src", "srcset", "style", "data", "poster"] });
  plugin.register(() => mo.disconnect());

  // canvas card text and file previews: bidi pills too (they bypass the editor extension)
  plugin.registerEvent(
    app.workspace.on("layout-change", () => {
      for (const leaf of app.workspace.getLeavesOfType("canvas")) {
        const f = (leaf.view as unknown as { file?: TFile | null }).file;
        if (f && ctrl.recordFor(f.path)) pillifyBidi(leaf.view.containerEl);
      }
    }),
  );

  // clicks on anchors anywhere in a shared view (reading view, canvas, hover); capture phase runs before Obsidian
  const onClick = (e: MouseEvent) => {
    const a = (e.target as Element | null)?.closest?.("a[href], [data-href]");
    if (!a) return;
    const href = a.getAttribute("href") ?? a.getAttribute("data-href");
    if (blocked(href) && (sharedRoot(a) || a.closest(".hover-popover"))) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  };
  for (const t of ["click", "auxclick", "mousedown"] as const) plugin.registerDomEvent(document, t, onClick, { capture: true });

  // Live Preview link text and Obsidian's own openers go through window.open and the URI dispatcher
  const activeShared = () => {
    const f = app.workspace.getActiveFile();
    return !!(f && ctrl.recordFor(f.path));
  };
  plugin.register(
    around(window as unknown as { open: (...a: unknown[]) => unknown }, {
      open: (next) =>
        function (this: unknown, url?: unknown, ...rest: unknown[]) {
          if (url != null && blocked(String(url)) && activeShared()) return null;
          return next.call(this, url, ...rest);
        },
    }),
  );
  const ws = app.workspace as unknown as { handleExternalUrl?: (u: string) => unknown };
  if (typeof ws.handleExternalUrl === "function") {
    plugin.register(
      around(ws as Required<typeof ws>, {
        handleExternalUrl: (next) =>
          function (this: unknown, u: string) {
            if (blocked(u) && activeShared()) return;
            return next.call(this, u);
          },
      }),
    );
  }
  const shell = (window as unknown as { require?: (m: string) => { shell?: { openExternal?: (u: string) => unknown } } }).require?.("electron")?.shell;
  if (shell?.openExternal) {
    plugin.register(
      around(shell as { openExternal: (u: string) => unknown }, {
        openExternal: (next) =>
          function (this: unknown, u: string) {
            if (blocked(u) && activeShared()) return Promise.resolve();
            return next.call(this, u);
          },
      }),
    );
  }

  // CSV formula cells written by an agent (3.3): read on the vault create or modify that follows the agent's op (the disk peer
  // flushes 1 to 5 s after it, up to 15 s under load), and count only formula cells the edit added, so a person's own formulas are never blamed
  const watch = new CsvFormulaWatch();
  plugin.register(
    ctrl.onOp((op) => {
      if (!op.agent || !op.path || !CsvFormulaWatch.isCsv(op.path)) return;
      const vp = ctrl.vaultPathOf(op.roomIdB64u, op.path);
      if (!vp) return;
      const f = app.vault.getAbstractFileByPath(vp);
      if (watch.onAgentOp(vp, { at: Date.now(), room: op.roomIdB64u, cap: op.capIdB64u }, f instanceof TFile) && f instanceof TFile)
        void app.vault.read(f).then((t) => watch.setBase(vp, t));
    }),
  );
  // C45: a mounted-folder agent that creates a CSV fires create, not modify
  const onCsv = (f: unknown) => {
    if (!(f instanceof TFile) || !CsvFormulaWatch.isCsv(f.path)) return;
    void app.vault.read(f).then((text) => {
        const a = watch.onText(f.path, text, Date.now());
        if (!a) return;
        const name = ctrl.policy(a.room).agents.find((x) => x.capIdB64u === a.cap)?.name ?? "agent";
        const frag = document.createDocumentFragment();
        const wrap = frag.createDiv({ cls: "obmp-toast" });
        wrap.createSpan({ text: `Formula cells from ${spellBidi(name)}` });
        const review = wrap.createDiv({ cls: "obmp-toast-row" }).createEl("button", { text: "Review" });
        const n = new Notice(frag, 10_000);
        review.addEventListener("click", () => {
          n.hide();
          void app.workspace.getLeaf(false).openFile(f);
        });
    });
  };
  plugin.registerEvent(app.vault.on("create", onCsv));
  plugin.registerEvent(app.vault.on("modify", onCsv));
}
