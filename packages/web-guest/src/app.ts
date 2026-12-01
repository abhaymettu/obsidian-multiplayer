// Web Guest UI (SPEC 9): CM6 Markdown editor, file list for folder shares, presence bar with the
// plugin's badges, READ = EditorState.readOnly and no OP frames, WRITE edits after "Your name".
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { EditorView, drawSelection, keymap, placeholder } from "@codemirror/view";
import { defaultKeymap, indentWithTab } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import type { Engine, EngineEvent, ShareHandle } from "../../plugin/src/api";
import { createEngine } from "../../plugin/src/engine-factory";
import { RemoteBinding, bindingExtensions } from "../../plugin/src/shared/binding";
import { type InviteInfo, parseInvite } from "../../plugin/src/shared/invite";
import { browserClock, cryptoRandom, fetchTransport, memoryKeyPort, memoryStorePort, wsBase } from "../../plugin/src/shared/net";
import { type PeerView, badgeEl, initialsOf, peerIndex, settleAgentShapes, shapeSvg } from "../../plugin/src/shared/presence";
import { bidiPills } from "../../plugin/src/shared/bidi-cm";
import { spellBidi, uriVerdict } from "../../plugin/src/shared/shield";
import { type AgentRowModel, ROLE_LABEL, rowModels, trustPresence } from "../../plugin/src/agents";
import type { PolicyView } from "@obsidian-mp/core";

const STATUS: Record<ShareHandle["state"], string> = { live: "Live", "catching-up": "Catching up", offline: "Offline", detached: "Paused" };

function relayUrl(): string {
  return document.querySelector<HTMLMetaElement>('meta[name="obmp-relay"]')?.content || "https://mp-relay.abhaymettu.com";
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function applyTheme(): void {
  const mq = matchMedia("(prefers-color-scheme: dark)");
  const set = () => {
    document.body.classList.toggle("theme-dark", mq.matches);
    document.body.classList.toggle("theme-light", !mq.matches);
  };
  set();
  mq.addEventListener("change", set);
}

function message(root: HTMLElement, text: string): void {
  root.replaceChildren();
  const box = el("div", "g-message");
  box.appendChild(el("p", "g-message-text", text));
  root.appendChild(box);
}

const highlight = HighlightStyle.define([
  { tag: t.heading1, fontSize: "1.6em", fontWeight: "700", letterSpacing: "-0.015em" },
  { tag: t.heading2, fontSize: "1.3em", fontWeight: "700", letterSpacing: "-0.01em" },
  { tag: [t.heading3, t.heading4, t.heading5, t.heading6], fontWeight: "650" },
  { tag: t.strong, fontWeight: "700" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: [t.link, t.url], color: "var(--g-link)" },
  { tag: t.monospace, fontFamily: "var(--g-mono)", fontSize: "0.92em" },
  { tag: [t.processingInstruction, t.meta, t.contentSeparator], color: "var(--g-faint)" },
  { tag: t.quote, color: "var(--g-muted)" },
  { tag: t.list, color: "var(--g-fg)" },
]);

function editorTheme(): Extension {
  return EditorView.theme({
    "&": { height: "100%", fontSize: "16px", background: "transparent", color: "var(--g-fg)" },
    ".cm-scroller": { fontFamily: "var(--g-text)", lineHeight: "1.65", overflow: "auto" },
    ".cm-content": { padding: "28px 0 40vh", maxWidth: "720px", margin: "0 auto", caretColor: "var(--g-fg)" },
    ".cm-line": { padding: "0 28px" },
    "&.cm-focused": { outline: "none" },
    ".cm-cursor": { borderLeftColor: "var(--g-fg)", borderLeftWidth: "2px" },
    ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": { background: "var(--g-select)" },
    ".cm-placeholder": { color: "var(--g-faint)" },
  });
}

interface TestHooks {
  faultStoreOnce(): void;
  reopens(): number;
  stats(): unknown;
  state(): string;
  text(): string;
  engine(): unknown;
  room(): string | null;
}

export function startGuest(root: HTMLElement, fragment: string): void {
  applyTheme();
  if (!fragment) return message(root, "This link is incomplete");
  if (fragment.startsWith("p1.")) return message(root, "This link needs a newer app");
  let info: InviteInfo;
  try {
    info = parseInvite(fragment);
  } catch {
    return message(root, "This link is not valid");
  }
  // keys stay in this closure; the address bar was scrubbed by boot.js
  const invite = `${location.origin}${location.pathname}#${fragment}`;
  const canEdit = info.role >= 3;
  let store = memoryStorePort();

  root.replaceChildren();
  const app = el("div", "g-app");
  app.dataset.role = canEdit ? "write" : "read";
  const bar = el("header", "g-bar");
  const title = el("div", "g-title");
  const nameEl = el("h1", "g-name", "Shared note");
  const statusEl = el("span", "g-status", "Connecting");
  statusEl.dataset.state = "catching-up";
  title.append(nameEl, statusEl);
  if (!canEdit) title.appendChild(el("span", "g-ro", "View only"));
  const peersEl = el("button", "g-peers");
  peersEl.type = "button";
  peersEl.setAttribute("aria-label", "People here");
  peersEl.setAttribute("aria-haspopup", "dialog");
  peersEl.setAttribute("aria-expanded", "false");
  bar.append(title, peersEl);
  // People and agents, rows only: a link holder never controls an agent (4.5 scoping)
  const pop = el("div", "g-pop");
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-label", "People");
  pop.hidden = true;
  bar.appendChild(pop);
  const body = el("div", "g-body");
  const nav = el("nav", "g-files");
  nav.setAttribute("aria-label", "Files");
  nav.hidden = true;
  const list = el("ul", "g-file-list");
  nav.appendChild(list);
  const doc = el("section", "g-doc");
  body.append(nav, doc);
  app.append(bar, body);
  root.appendChild(app);

  let myName = "";
  let joined = !canEdit;
  let engine: Engine | null = null;
  let handle: ShareHandle | null = null;
  let current: { path: string; view: EditorView; binding: RemoteBinding; editable: Compartment } | null = null;
  let peers: PeerView[] = [];
  let raw: Array<Omit<PeerView, "role">> = [];
  // presence is self-described: a policy agent always shows as that agent, under the policy name (C16)
  const trust = () => {
    const t = policy ? trustPresence(raw, policy) : raw;
    peers = t.map((p) => ({ ...p, role: p.agent ? "agent" : "collaborator" }));
    settle();
  };
  // agents keep their slots; people present (this guest included) take free colours and shapes around them
  const settle = () => {
    const own = handle?.ownCapIdB64u?.();
    const people = peers.filter((p) => !p.agent).map((p) => p.capIdB64u);
    settleAgentShapes(policy?.agents.map((a) => a.capIdB64u) ?? [], own ? [own, ...people] : people);
  };
  let policy: PolicyView | null = null;
  let files: string[] = [];
  let joining: Promise<void> | null = null;

  const agentRows = (): AgentRowModel[] => {
    if (!policy) return [];
    const names = new Map<string, string>();
    for (const p of peers) if (!p.agent && p.name) names.set(p.capIdB64u, p.name);
    const activity = new Map(peers.filter((p) => p.agent).map((p) => [p.capIdB64u, { online: true, path: p.path }]));
    return rowModels({ policy, handleRole: 1, minted: new Set(), readOnlyKeys: new Set(), ownCaps: new Set(), names, activity, now: Date.now() });
  };
  const glyph = (shape: number) => {
    const g = el("span", `obmp-agent-glyph obmp-c${shape}`);
    g.appendChild(shapeSvg(document, shape, "obmp-shape"));
    return g;
  };
  const renderPop = () => {
    if (pop.hidden) return;
    pop.replaceChildren();
    const people = peers.filter((p) => !p.agent);
    const agents = agentRows();
    if (people.length) pop.appendChild(el("div", "g-pop-title", "People"));
    for (const p of people) {
      const row = el("div", "g-row");
      row.appendChild(badgeEl(document, p, "obmp-avatar"));
      row.appendChild(el("span", "g-row-name", spellBidi(p.name || "Guest")));
      pop.appendChild(row);
    }
    if (agents.length) pop.appendChild(el("div", "g-pop-title", "Agents"));
    for (const r of agents) {
      const row = el("div", "g-row g-agent-row");
      row.dataset.cap = r.capIdB64u;
      row.appendChild(glyph(r.shape));
      const meta = el("div", "g-row-meta");
      const line = el("div", "g-row-name");
      line.append(el("span", "obmp-ai-tag", "AI"), el("span", "", spellBidi(r.name)), el("span", "g-via", ` · via ${spellBidi(r.sponsorName)}`));
      meta.append(line, el("div", "g-row-sub", `${ROLE_LABEL[r.mode]} · ${r.sub}`));
      row.appendChild(meta);
      pop.appendChild(row);
    }
    if (!people.length && !agents.length) pop.appendChild(el("div", "g-row-sub", "Only you"));
  };
  const setPop = (open: boolean) => {
    pop.hidden = !open;
    peersEl.setAttribute("aria-expanded", String(open));
    renderPop();
  };
  peersEl.addEventListener("click", () => setPop(pop.hidden));
  document.addEventListener("keydown", (e) => e.key === "Escape" && !pop.hidden && setPop(false));
  document.addEventListener("pointerdown", (e) => {
    if (!pop.hidden && !pop.contains(e.target as Node) && !peersEl.contains(e.target as Node)) setPop(false);
  });

  const renderPeers = () => {
    peersEl.replaceChildren();
    const online = new Set(peers.map((p) => p.capIdB64u));
    for (const p of peers) {
      const chip = el("span", p.agent ? "g-chip g-chip-agent" : "g-chip");
      chip.appendChild(p.agent ? glyph(peerIndex(p)) : badgeEl(document, p));
      if (p.agent) chip.appendChild(el("span", "obmp-ai-tag", "AI"));
      if (p.name) chip.appendChild(el("span", "g-chip-name", spellBidi(p.name)));
      if (p.path && files.length > 1) chip.title = spellBidi(p.path);
      peersEl.appendChild(chip);
    }
    for (const r of agentRows()) {
      if (online.has(r.capIdB64u)) continue;
      const chip = el("span", "g-chip g-chip-agent g-chip-away");
      chip.append(glyph(r.shape), el("span", "obmp-ai-tag", "AI"), el("span", "g-chip-name", spellBidi(r.name)));
      peersEl.appendChild(chip);
    }
    renderPop();
    // The share is mounted at root "", so core names a note share's doc "" and a folder file "/<rel>".
    const here = (p: PeerView) => p.path == null || p.path === "" || p.path.replace(/^\//, "") === current!.path;
    if (current) current.binding.setPeers(peers.filter(here));
  };

  const renderFiles = () => {
    nav.hidden = files.length <= 1;
    list.replaceChildren();
    for (const f of files) {
      const li = el("li");
      const b = el("button", "g-file", spellBidi(f.replace(/\.md$/, "")));
      b.type = "button";
      if (current?.path === f) b.setAttribute("aria-current", "page");
      b.addEventListener("click", () => void open(f));
      li.appendChild(b);
      list.appendChild(li);
    }
  };

  const onEvent = (ev: EngineEvent) => {
    if (!handle && ev.type !== "alert") return;
    if (ev.type === "status" && ev.roomIdB64u === handle?.roomIdB64u) {
      statusEl.textContent = STATUS[ev.state];
      statusEl.dataset.state = ev.state;
      app.dataset.state = ev.state;
      const next = handle.files?.() ?? [];
      if (next.join("\n") !== files.join("\n")) {
        files = next;
        renderFiles();
        if (!current && files.length) void open(reopen && files.includes(reopen) ? reopen : pickFirst(files));
      }
    } else if (ev.type === "presence" && ev.roomIdB64u === handle?.roomIdB64u) {
      raw = ev.peers;
      trust();
      renderPeers();
    } else if (ev.type === "op" && ev.op.roomIdB64u === handle?.roomIdB64u) {
      // L7: agent ops coalesce at 10 Hz, people's never wait (root "" names a note doc "" and a folder file "/<rel>")
      const p = (ev.op.path ?? "").replace(/^\//, "");
      if (current && (p === "" || p === current.path)) current.binding.noteOp(ev.op.agent);
    } else if (ev.type === "policy" && ev.roomIdB64u === handle?.roomIdB64u) {
      policy = ev.policy;
      trust();
      renderPeers();
    }
  };

  const makeEngine = async (name: string): Promise<Engine> => {
    const e = await createEngine({
      transport: fetchTransport(),
      keys: memoryKeyPort(),
      store,
      clock: browserClock,
      random: cryptoRandom,
      platform: "web",
      relayUrl: wsBase(relayUrl()),
      deviceName: name || "Guest",
      initials: name ? initialsOf(name) : undefined,
    });
    e.on("status", onEvent);
    e.on("presence", onEvent);
    e.on("alert", onEvent);
    e.on("policy", onEvent);
    e.on("op", onEvent);
    return e;
  };

  let reopen: string | null = null;
  const connect = async (name: string) => {
    engine = await makeEngine(name);
    handle = (await engine.mountShare(invite, "")) as ShareHandle;
    statusEl.textContent = STATUS[handle.state];
    statusEl.dataset.state = handle.state;
    app.dataset.state = handle.state;
    files = handle.files?.() ?? [];
    renderFiles();
    try {
      policy = handle.policy?.() ?? null;
      if (policy) settle();
    } catch {
      policy = null;
    }
    renderPeers();
  };

  const open = async (path: string) => {
    if (!handle) return;
    if (current) {
      current.binding.destroy();
      current.view.destroy();
      current = null;
    }
    doc.replaceChildren();
    const host = el("div", "g-editor");
    doc.appendChild(host);
    nameEl.textContent = spellBidi((path.split("/").pop() ?? path).replace(/\.md$/, "")) || "Shared note";
    const binding = new RemoteBinding({ docId: new Uint8Array(16), fenceGuard: false, dark: () => document.body.classList.contains("theme-dark") });
    const editable = new Compartment();
    const ro = !canEdit || !joined;
    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: "",
        extensions: [
          editable.of(EditorState.readOnly.of(ro)),
          drawSelection(),
          EditorView.lineWrapping,
          markdown(),
          syntaxHighlighting(highlight),
          editorTheme(),
          canEdit ? placeholder("") : [],
          keymap.of([...defaultKeymap, indentWithTab]),
          bindingExtensions(binding),
          EditorView.contentAttributes.of({ "aria-label": "Note", spellcheck: "true" }),
          canEdit ? joinGate() : [],
          linkOpener(),
          bidiPills(),
        ],
      }),
    });
    binding.attach(view);
    current = { path, view, binding, editable };
    renderFiles();
    const bound = await handle.bind(path, binding.port);
    if (current?.binding !== binding) return bound.unbind();
    binding.setBound(bound);
    renderPeers();
    if (joined) view.focus();
  };

  // WRITE links: the first edit asks "Your name" with one "Join" button (SPEC 9)
  const joinGate = (): Extension =>
    EditorView.domEventHandlers({
      beforeinput: (e) => {
        if (joined) return false;
        e.preventDefault();
        askName();
        return true;
      },
      keydown: (e) => {
        if (joined || e.metaKey || e.ctrlKey || e.altKey) return false;
        if (e.key.length === 1 || e.key === "Enter" || e.key === "Backspace" || e.key === "Delete") {
          e.preventDefault();
          askName();
          return true;
        }
        return false;
      },
      paste: (e) => {
        if (joined) return false;
        e.preventDefault();
        askName();
        return true;
      },
    });

  const askName = () => {
    if (joining || joined || app.querySelector(".g-join")) return;
    const dlg = el("dialog", "g-join");
    dlg.setAttribute("aria-label", "Your name");
    const label = el("label", "g-join-label", "Your name");
    const input = el("input", "g-join-input");
    input.type = "text";
    input.maxLength = 40;
    input.setAttribute("autocomplete", "nickname");
    input.id = "g-join-name";
    label.htmlFor = input.id;
    const btn = el("button", "g-join-btn", "Join");
    btn.type = "button";
    btn.disabled = true;
    input.addEventListener("input", () => (btn.disabled = !input.value.trim()));
    const go = () => {
      const n = input.value.trim().slice(0, 40);
      if (!n) return;
      dlg.close();
      dlg.remove();
      joining = join(n).finally(() => (joining = null));
    };
    btn.addEventListener("click", go);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") go();
    });
    dlg.addEventListener("cancel", () => setTimeout(() => dlg.remove(), 0));
    dlg.append(label, input, btn);
    app.appendChild(dlg);
    dlg.showModal();
    input.focus();
  };

  const join = async (name: string) => {
    myName = name;
    const path = current?.path ?? null;
    // The engine announces deviceName in presence; start a fresh one under the chosen name.
    const old = engine;
    if (current) {
      current.binding.destroy();
      current.view.destroy();
      current = null;
    }
    await old?.dispose();
    // a fresh in-memory store: the old one holds the first engine's high-water mark but no doc state,
    // so a resume from it would skip the entries the new engine needs
    store = memoryStorePort();
    reopen = path;
    joined = true;
    await connect(myName);
    // Bind only once the new engine lists the file: a WRITE bind before the index syncs would make a
    // fresh doc for the path instead of the shared one. Until then the status handler opens it.
    if (path && files.includes(path)) await open(path);
  };

  if (new URLSearchParams(location.search).has("obmp-test")) {
    const hooks: TestHooks = {
      faultStoreOnce: () => store.faultOnce(),
      reopens: () => store.reopens,
      stats: () => current?.binding.stats ?? [],
      state: () => handle?.state ?? "none",
      text: () => current?.view.state.doc.toString() ?? "",
      engine: () => engine,
      room: () => handle?.roomIdB64u ?? null,
    };
    Object.defineProperty(window, "__obmpTest", { value: hooks });
  }

  // The guest keeps nothing to persist, so `hidden` leaves the socket alone. A socket that went silent while the
  // page slept (iOS suspension: OPEN, no RST or FIN) is found on `visible` by resume()'s 1,500 ms PING probe (SPEC 4.4).
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void engine?.resume();
  });

  void (async () => {
    try {
      await connect("");
      if (files.length) await open(pickFirst(files));
    } catch (e) {
      message(root, (e as Error).message === "This link needs a newer app" ? "This link needs a newer app" : "Could not open this link");
    }
  })();
}

function pickFirst(files: string[]): string {
  return files.find((f) => f.endsWith(".md")) ?? files[0];
}

/** Mod-click on a link opens it in a new tab with rel="noreferrer noopener" (SPEC 9), only when the URI
 * allowlist says external (http, https, mailto): javascript:, data:, obsidian:// and the rest never open (AINV-08). */
const LINK_RE = /\]\(\s*<?([^\s)>]+)>?[^)\n]*\)|<((?:https?|mailto):[^\s>]+)>|((?:https?:\/\/|mailto:)[^\s<>()\[\]"']+)/g;
export function linkAt(text: string, offset: number): string | null {
  for (const m of text.matchAll(LINK_RE)) {
    const from = m.index ?? 0;
    if (offset < from || offset > from + m[0].length) continue;
    return m[1] ?? m[2] ?? m[3] ?? null;
  }
  return null;
}
function linkOpener(): Extension {
  return EditorView.domEventHandlers({
    click(e, view) {
      if (!(e.metaKey || e.ctrlKey)) return false;
      const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
      if (pos == null) return false;
      const line = view.state.doc.lineAt(pos);
      const href = linkAt(line.text, pos - line.from);
      if (!href) return false;
      e.preventDefault();
      if (uriVerdict(href) !== "external") return true;
      const a = document.createElement("a");
      a.href = href;
      a.target = "_blank";
      a.rel = "noreferrer noopener";
      a.referrerPolicy = "no-referrer";
      a.click();
      return true;
    },
  });
}
