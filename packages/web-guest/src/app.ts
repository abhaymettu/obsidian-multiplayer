// Web Guest UI (SPEC 9): CM6 Markdown editor, file list for folder shares, presence bar with the
// plugin's badges, READ = EditorState.readOnly and no OP frames, WRITE edits after "Your name".
import { Compartment, EditorState, Prec, type Extension, type StateCommand } from "@codemirror/state";
import { EditorView, drawSelection, keymap, placeholder } from "@codemirror/view";
import { defaultKeymap, indentWithTab } from "@codemirror/commands";
import { markdownKeymap, pasteURLAsLink } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import type { Engine, EngineEvent, ShareHandle } from "../../plugin/src/api";
import { createEngine } from "../../plugin/src/engine-factory";
import { RemoteBinding, bindingExtensions } from "../../plugin/src/shared/binding";
import { type InviteInfo, parseInvite } from "../../plugin/src/shared/invite";
import { roleLabel } from "../../plugin/src/shared/roles";
import { browserClock, cryptoRandom, memoryKeyPort, memoryStorePort, wsBase } from "../../plugin/src/shared/net";
import { fetchTransport } from "./http";
import { type PeerView, badgeEl, initialsOf, peerIndex, hashIndex, settleAgentShapes, shapeSvg, trustPresence } from "../../plugin/src/shared/presence";
import { bidiPills } from "../../plugin/src/shared/bidi-cm";
import { spellBidi } from "../../plugin/src/shared/shield";
import { COPY, copyFor, copyKey } from "../../plugin/src/shared/copy";
import { b64uDecode, b64uEncode } from "../../plugin/src/shared/b64u";
import type { PolicyView } from "@obsidian-mp/core";
import { guestMarkdown, livePreview } from "./editor/live-preview";
import { insertLink, taskSpec, toggleLinePrefix, toggleWrap } from "./editor/commands";
import { type Action, runAction, toolbar } from "./editor/toolbar";
import { selectionBar } from "./editor/selection-bar";
import { linkClicks, readingMode } from "./editor/reading";
import { clearSession, loadSession, saveSession } from "./session";

const STATUS: Record<ShareHandle["state"], string> = { live: "Live", "catching-up": "Connecting", offline: "Offline", detached: "Paused" };
const DEAD_PILL: Record<string, string> = { REVOKED: "Removed", KEY_REJECTED: "Expired", ROOM_NOT_FOUND: "Gone", UNSUPPORTED_VERSION: "Update" };
const THEME_KEY = "obmp-theme";
type ThemeMode = "auto" | "light" | "dark";

function relayUrl(): string {
  return activeDocument.querySelector<HTMLMetaElement>('meta[name="obmp-relay"]')?.content || "https://mp-relay.abhaymettu.com";
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  return createEl(tag, { cls, text });
}

function themeMode(): ThemeMode {
  try {
    const v = window.localStorage.getItem(THEME_KEY);
    return v === "light" || v === "dark" ? v : "auto";
  } catch {
    return "auto";
  }
}
/** System scheme by default; a chosen light or dark is remembered for this browser when storage allows. */
function applyTheme(mode: ThemeMode = themeMode()): void {
  const dark = mode === "dark" || (mode === "auto" && matchMedia("(prefers-color-scheme: dark)").matches);
  activeDocument.body.classList.toggle("theme-dark", dark);
  activeDocument.body.classList.toggle("theme-light", !dark);
}
function watchTheme(): void {
  applyTheme();
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => applyTheme());
}
function setTheme(mode: ThemeMode): void {
  try {
    if (mode === "auto") window.localStorage.removeItem(THEME_KEY);
    else window.localStorage.setItem(THEME_KEY, mode);
  } catch { /* storage off: this page keeps the choice until it closes */ }
  applyTheme(mode);
}

/** The plugin's protocol handler (packages/plugin/src/main.ts) opens its Join dialog on this link. */
export function obsidianOpenUri(link: string): string {
  return `obsidian://multiplayer?open=${encodeURIComponent(link)}`;
}
function openInObsidian(link: string, cls: string): HTMLAnchorElement {
  // trusted chrome, never note text: the body's link shield (AINV-08) still refuses obsidian:// in a note
  return createEl("a", { cls, text: "Open in Obsidian", attr: { href: obsidianOpenUri(link), rel: "noreferrer" } });
}

function message(root: HTMLElement, text: string): void {
  root.replaceChildren();
  const box = el("div", "g-message");
  box.appendChild(el("p", "g-message-text", text));
  root.appendChild(box);
}

function downloadText(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/markdown;charset=utf-8" }));
  const a = createEl("a", { attr: { href: url, download: `${name || "note"}.md` } });
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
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
  views(): number;
  scrollTop(): number;
  claims(): number;
  alert(code: string): void;
}

let viewsMade = 0;

export function startGuest(root: HTMLElement, fragment: string): void {
  watchTheme();
  // Reload, Back, Forward or an iOS tab discard bring the page back with no fragment: this tab's session has it
  const saved = loadSession();
  if (!fragment && saved) fragment = saved.invite;
  if (!fragment) return message(root, COPY.ERR_LINK_INCOMPLETE);
  if (fragment.startsWith("p1.")) return message(root, "This link needs a newer app");
  let info: InviteInfo;
  try {
    info = parseInvite(fragment);
  } catch {
    return message(root, "This link is not valid");
  }
  // keys stay in this closure and this tab's session; the address bar was scrubbed by boot.js
  let invite = fragment;
  const shareLink = () => `${location.origin}${location.pathname}#${invite}`;
  const canEdit = info.role >= 3;
  const store = memoryStorePort();
  const resumed = saved?.invite === fragment;
  let claims = 0;

  root.replaceChildren();
  const app = el("div", "g-app");
  app.dataset.role = canEdit ? "write" : "read";
  const bar = el("header", "g-bar");
  const title = el("div", "g-title");
  const nameEl = el("h1", "g-name", "Shared note");
  const statusEl = el("span", "g-status", STATUS["catching-up"]);
  statusEl.dataset.state = "catching-up";
  title.append(nameEl, statusEl);
  if (!canEdit) title.appendChild(el("span", "g-ro", roleLabel(info.role)));
  const side = el("div", "g-side");
  const peersEl = el("button", "g-peers");
  peersEl.type = "button";
  peersEl.setAttribute("aria-label", "People here");
  peersEl.setAttribute("aria-haspopup", "dialog");
  peersEl.setAttribute("aria-expanded", "false");
  const menuBtn = el("button", "g-menu-btn");
  menuBtn.type = "button";
  menuBtn.setAttribute("aria-label", "More");
  menuBtn.setAttribute("aria-haspopup", "menu");
  menuBtn.setAttribute("aria-expanded", "false");
  for (let i = 0; i < 3; i++) menuBtn.appendChild(el("span", "g-dot"));
  side.append(peersEl, menuBtn);
  // a reusable link (view, or an already opened edit link) can go to the app at any time; a single-use one only
  // from the gate below, before this page claims it
  if (!info.singleUse) bar.append(title, openInObsidian(shareLink(), "g-open g-open-bar"), side);
  else bar.append(title, side);
  // People and agents, rows only: a link holder never controls an agent (4.5 scoping)
  const pop = el("div", "g-pop");
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-label", "People");
  pop.hidden = true;
  const menu = el("div", "g-menu");
  menu.setAttribute("role", "menu");
  menu.hidden = true;
  bar.append(pop, menu);
  const tools = toolbar((a) => act(a));
  tools.hidden = true;
  const banner = el("div", "g-banner");
  banner.setAttribute("role", "status");
  banner.hidden = true;
  const body = el("div", "g-body");
  const nav = el("nav", "g-files");
  nav.setAttribute("aria-label", "Files");
  nav.hidden = true;
  const list = el("ul", "g-file-list");
  nav.appendChild(list);
  const doc = el("section", "g-doc");
  body.append(nav, doc);
  app.append(bar, tools, banner, body);
  root.appendChild(app);

  let joined = !canEdit || (resumed && !!saved?.name);
  let myName = saved?.name ?? "";
  let engine: Engine | null = null;
  let handle: ShareHandle | null = null;
  let current: { path: string; view: EditorView; binding: RemoteBinding } | null = null;
  // set when the open note can no longer take edits: access ended, or the file was deleted
  let dead: string | null = null;
  let lastAlert: string | null = null;
  let pending: (() => void) | null = null;
  let wasLive = false;
  const access = new Compartment();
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

  const agentRows = () => {
    const pol = policy;
    if (!pol) return [];
    const names = new Map<string, string>();
    for (const p of peers) if (!p.agent && p.name) names.set(p.capIdB64u, p.name);
    return pol.agents.filter((a) => a.effective.state !== "removed").map((a) => ({
      capIdB64u: a.capIdB64u,
      name: a.name,
      shape: hashIndex(a.capIdB64u),
      sponsorName: names.get(a.sponsorCapB64u) ?? "member",
      mode: a.effective.mode,
      sub: a.effective.state === "paused" || pol.all_agents === "paused" ? "Paused" : peers.some((p) => p.capIdB64u === a.capIdB64u) ? "Here now" : "Offline",
    }));
  };
  const glyph = (shape: number) => {
    const g = el("span", `obmp-agent-glyph obmp-c${shape}`);
    g.appendChild(shapeSvg(activeDocument, shape, "obmp-shape"));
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
      row.appendChild(badgeEl(activeDocument, p, "obmp-avatar"));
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
      meta.append(line, el("div", "g-row-sub", `${r.mode} · ${r.sub}`));
      row.appendChild(meta);
      pop.appendChild(row);
    }
    if (!people.length && !agents.length) pop.appendChild(el("div", "g-row-sub", "Only you"));
  };
  const setPop = (open: boolean) => {
    pop.hidden = !open;
    peersEl.setAttribute("aria-expanded", String(open));
    if (open) setMenu(false);
    renderPop();
  };
  peersEl.addEventListener("click", () => setPop(pop.hidden));

  // More: copy, download, theme, leave. Rows act on click; the menu closes on any choice.
  const menuItem = (label: string, run: () => void, cls = "") => {
    const b = el("button", `g-menu-item ${cls}`.trim(), label);
    b.type = "button";
    b.setAttribute("role", "menuitem");
    b.addEventListener("click", run);
    return b;
  };
  const themeLabel = () => ({ auto: "Theme: Auto", light: "Theme: Light", dark: "Theme: Dark" })[themeMode()];
  const renderMenu = () => {
    menu.replaceChildren(
      menuItem("Copy text", () => {
        const text = current?.view.state.doc.toString() ?? "";
        void navigator.clipboard?.writeText(text).then(() => flash("Copied"), () => flash("Copy failed"));
        setMenu(false);
      }),
      menuItem("Download .md", () => {
        downloadText(nameEl.textContent ?? "note", current?.view.state.doc.toString() ?? "");
        setMenu(false);
      }),
      menuItem(themeLabel(), () => {
        const next: ThemeMode = ({ auto: "light", light: "dark", dark: "auto" } as const)[themeMode()];
        setTheme(next);
        renderMenu();
      }, "g-menu-theme"),
      menuItem("Leave", () => leave(), "g-menu-leave"),
    );
  };
  const setMenu = (open: boolean) => {
    menu.hidden = !open;
    menuBtn.setAttribute("aria-expanded", String(open));
    if (open) {
      setPop(false);
      renderMenu();
    }
  };
  menuBtn.addEventListener("click", () => setMenu(menu.hidden));
  activeDocument.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (!pop.hidden) setPop(false);
    if (!menu.hidden) setMenu(false);
  });
  activeDocument.addEventListener("pointerdown", (e) => {
    const t = e.target as Node;
    if (!pop.hidden && !pop.contains(t) && !peersEl.contains(t)) setPop(false);
    if (!menu.hidden && !menu.contains(t) && !menuBtn.contains(t)) setMenu(false);
  });
  let flashTimer = 0;
  const flash = (text: string) => {
    const t = el("div", "g-toast", text);
    t.setAttribute("role", "status");
    app.querySelector(".g-toast")?.remove();
    app.appendChild(t);
    window.clearTimeout(flashTimer);
    flashTimer = window.setTimeout(() => t.remove(), 1600);
  };

  const renderPeers = () => {
    peersEl.replaceChildren();
    const online = new Set(peers.map((p) => p.capIdB64u));
    for (const p of peers) {
      const chip = el("span", p.agent ? "g-chip g-chip-agent" : "g-chip");
      chip.appendChild(p.agent ? glyph(peerIndex(p)) : badgeEl(activeDocument, p));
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

  // What the open editor allows: Reading (view links, ended access, a deleted file), read-until-named (an edit link
  // before Join: keys open the name dialog), or writing.
  const reading = () => !canEdit || dead !== null;
  const accessExt = (): Extension => [EditorState.readOnly.of(reading() || !joined), readingMode(reading())];
  const applyAccess = () => {
    current?.view.dispatch({ effects: access.reconfigure(accessExt()) });
    tools.hidden = reading();
    app.dataset.mode = reading() ? "reading" : joined ? "edit" : "unjoined";
  };
  const showBanner = (text: string | null, action?: { label: string; run: () => void }) => {
    banner.replaceChildren();
    banner.hidden = text === null;
    if (text === null) return;
    banner.appendChild(el("span", "g-banner-text", text));
    if (action) {
      const b = el("button", "g-banner-btn", action.label);
      b.type = "button";
      b.addEventListener("click", action.run);
      banner.appendChild(b);
    }
  };
  const copyMine = { label: "Copy my text", run: () => void navigator.clipboard?.writeText(current?.view.state.doc.toString() ?? "").then(() => flash("Copied"), () => flash("Copy failed")) };

  const onEvent = (ev: EngineEvent) => {
    if (ev.type === "alert") {
      if (!handle || ev.alert.roomIdB64u === handle.roomIdB64u) lastAlert = ev.alert.code;
      if (ev.alert.code === "QUOTA_EXCEEDED") showBanner(COPY.QUOTA_EXCEEDED);
      return;
    }
    if (!handle) return;
    if (ev.type === "status" && ev.roomIdB64u === handle.roomIdB64u) {
      setState(ev.state);
      // P0-5: a renewed Edit link is kept in the tab, so a reload past the first cert's end still opens
      const renewed = handle.renewedLink?.(invite);
      if (renewed && renewed !== invite) { invite = renewed; info = parseInvite(invite); saveSession({ ...loadSession(), invite }); }
      const next = handle.files?.() ?? [];
      if (next.join("\n") !== files.join("\n")) {
        const prev = files;
        files = next;
        if (current && !files.includes(current.path) && !dead) fileGone(prev);
        renderFiles();
        if (!current && files.length) void open(pickFirst(files));
      }
    } else if (ev.type === "presence" && ev.roomIdB64u === handle.roomIdB64u) {
      raw = ev.peers;
      trust();
      renderPeers();
    } else if (ev.type === "op" && ev.op.roomIdB64u === handle.roomIdB64u) {
      // L7: agent ops coalesce at 10 Hz, people's never wait (root "" names a note doc "" and a folder file "/<rel>")
      const p = (ev.op.path ?? "").replace(/^\//, "");
      if (current && (p === "" || p === current.path)) current.binding.noteOp(ev.op.agent);
    } else if (ev.type === "policy" && ev.roomIdB64u === handle.roomIdB64u) {
      policy = ev.policy;
      trust();
      renderPeers();
    }
  };

  const setState = (state: ShareHandle["state"]) => {
    if (state === "live") wasLive = true;
    statusEl.textContent = state === "detached" ? DEAD_PILL[lastAlert ?? ""] ?? STATUS.detached
      : state === "catching-up" && wasLive ? "Reconnecting" : STATUS[state];
    statusEl.dataset.state = state;
    app.dataset.state = state;
    if (state === "detached" && dead === null) accessEnded();
  };

  // P0-4: removed or expired. The editor stops taking edits at once and says why; what was typed can still be copied.
  const accessEnded = () => {
    const code = lastAlert ?? "";
    dead = code || "detached";
    if (code === "REVOKED" || code === "KEY_REJECTED") clearSession();
    applyAccess();
    const words = code === "REVOKED" || code === "KEY_REJECTED" || code === "ROOM_NOT_FOUND" || code === "UNSUPPORTED_VERSION" ? COPY[code] : "Paused.";
    showBanner(words, canEdit ? copyMine : undefined);
  };

  // P1-13: the open file left the share. One path in and one out in the same change is a rename: retitle and keep
  // editing. Anything else is a delete: Reading mode, "Deleted.", and a way to another file.
  const fileGone = (prev: string[]) => {
    if (!current) return;
    const added = files.filter((f) => !prev.includes(f));
    const removed = prev.filter((f) => !files.includes(f));
    if (added.length === 1 && removed.length === 1 && removed[0] === current.path) {
      current.path = added[0];
      nameEl.textContent = titleOf(added[0]);
      return;
    }
    dead = "deleted";
    applyAccess();
    const next = files.length ? pickFirst(files) : null;
    showBanner(COPY.FILE_DELETED, next ? { label: titleOf(next), run: () => void open(next) } : undefined);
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
    for (const t of ["status", "presence", "alert", "policy", "op"] as const) e.on(t, onEvent);
    return e;
  };

  /** A single-use edit link is claimed once; the opened link it returns is this person's key, kept in the tab. */
  const claim = async () => {
    if (!info.singleUse) return;
    const { claimLink } = await import("@obsidian-mp/core");
    // the claim nonce is kept with the unopened link before the claim: a reload or a lost reply claims again with it
    // inside the relay's 10 min, so a failed join never burns the link (P1-7)
    const nonce = saved?.invite === invite && saved.nonce ? b64uDecode(saved.nonce) : crypto.getRandomValues(new Uint8Array(16));
    saveSession({ invite, nonce: b64uEncode(nonce) });
    claims++;
    invite = await claimLink(fetchTransport(), wsBase(relayUrl()), invite, nonce);
    info = parseInvite(invite);
  };

  const connect = async () => {
    await claim();
    saveSession({ invite, name: joined && canEdit ? myName : undefined });
    engine = await makeEngine(canEdit && joined ? myName : "");
    handle = await engine.mountShare(invite, "");
    setState(handle.state);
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

  const titleOf = (path: string) => spellBidi((path.split("/").pop() ?? path).replace(/\.md$/, "")) || "Shared note";

  const open = async (path: string) => {
    if (!handle) return;
    if (current) {
      current.binding.destroy();
      current.view.destroy();
      current = null;
    }
    if (dead === "deleted") { dead = null; showBanner(null); }
    doc.replaceChildren();
    const host = el("div", "g-editor");
    doc.appendChild(host);
    nameEl.textContent = titleOf(path);
    const binding = new RemoteBinding({ docId: new Uint8Array(16), fenceGuard: false, livePreview: () => true, dark: () => activeDocument.body.classList.contains("theme-dark") });
    viewsMade++;
    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: "",
        extensions: [
          access.of(accessExt()),
          drawSelection(),
          EditorView.lineWrapping,
          guestMarkdown(),
          syntaxHighlighting(highlight),
          livePreview({ reading }),
          editorTheme(),
          canEdit ? placeholder("") : [],
          canEdit ? Prec.highest(joinGate()) : [],
          keymap.of([...formatKeys(), ...markdownKeymap, ...defaultKeymap, indentWithTab]),
          bindingExtensions(binding),
          EditorView.contentAttributes.of({ "aria-label": "Note", spellcheck: "true" }),
          canEdit ? pasteURLAsLink : [],
          canEdit ? selectionBar((a) => act(a), () => !reading()) : [],
          linkClicks({ openWiki, toggleTask }),
          bidiPills(),
        ],
      }),
    });
    binding.attach(view);
    current = { path, view, binding };
    applyAccess();
    renderFiles();
    try {
      const bound = await handle.bind(path, binding.port);
      if (current?.binding !== binding) return bound.unbind();
      binding.setBound(bound);
    } catch {
      // P2-3: a file that cannot be bound says so instead of a blank editor
      if (current?.binding === binding) showBanner(COPY.OPEN_FAILED);
      return;
    }
    renderPeers();
    if (joined && !reading()) view.focus();
  };

  const openWiki = (target: string) => {
    const name = target.split("#")[0].trim().toLowerCase();
    const hit = files.find((f) => f.toLowerCase() === name || f.toLowerCase() === `${name}.md` || f.toLowerCase().endsWith(`/${name}.md`));
    if (hit && hit !== current?.path) void open(hit);
  };

  /** Every edit funnels here: an unnamed writer is asked for a name first and the edit runs after Join. */
  const guarded = (run: () => void): boolean => {
    if (reading()) return false;
    if (!joined) {
      pending = run;
      askName();
      return true;
    }
    run();
    return true;
  };
  const act = (a: Action) => {
    const v = current?.view;
    if (v) guarded(() => runAction(v, a, () => current?.binding.undo(), () => current?.binding.redo()));
  };
  const toggleTask = (pos: number) => {
    const v = current?.view;
    if (v) guarded(() => { const spec = taskSpec(v.state, pos); if (spec) v.dispatch({ ...spec, userEvent: "input.format" }); });
  };
  const cmdKey = (key: string, cmd: StateCommand) => ({ key, preventDefault: true, run: (v: EditorView) => guarded(() => void cmd(v)) });
  const taskAtCaret: StateCommand = (v) => {
    const spec = taskSpec(v.state, v.state.selection.main.head);
    if (spec) { v.dispatch(v.state.update({ ...spec, userEvent: "input.format" })); return true; }
    return toggleLinePrefix("- [ ] ")(v);
  };
  const formatKeys = () => [
    cmdKey("Mod-b", toggleWrap("**")),
    cmdKey("Mod-i", toggleWrap("*")),
    cmdKey("Mod-Shift-x", toggleWrap("~~")),
    cmdKey("Mod-e", toggleWrap("`")),
    cmdKey("Mod-k", insertLink),
    cmdKey("Mod-Enter", taskAtCaret),
  ];

  // WRITE links: the first edit asks "Your name" with one "Join" button (SPEC 9). The keystroke, paste or button that
  // asked is kept and runs after Join, at the caret it was aimed at.
  const insertText = (text: string) => () => {
    const v = current?.view;
    if (v) v.dispatch({ ...v.state.replaceSelection(text), userEvent: "input.type", scrollIntoView: true });
  };
  const joinGate = (): Extension =>
    EditorView.domEventHandlers({
      beforeinput: (e) => {
        if (joined || reading()) return false;
        e.preventDefault();
        if (!pending && e.data && e.inputType.startsWith("insert")) pending = insertText(e.data);
        askName();
        return true;
      },
      keydown: (e) => {
        if (joined || reading() || e.metaKey || e.ctrlKey || e.altKey) return false;
        if (e.key.length === 1 || e.key === "Enter" || e.key === "Backspace" || e.key === "Delete") {
          e.preventDefault();
          if (!pending && e.key.length === 1) pending = insertText(e.key);
          askName();
          return true;
        }
        return false;
      },
      paste: (e) => {
        if (joined || reading()) return false;
        e.preventDefault();
        const text = e.clipboardData?.getData("text/plain");
        if (!pending && text) pending = insertText(text);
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
    input.setAttribute("enterkeyhint", "go");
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
    dlg.addEventListener("cancel", () => {
      pending = null;
      window.setTimeout(() => dlg.remove(), 0);
    });
    dlg.append(label, input, btn);
    app.appendChild(dlg);
    dlg.showModal();
    input.focus();
  };

  // P1-11: Join keeps the editor, its scroll and its caret. Same engine with the new presence name: an edit link is
  // single-use (B5), so a fresh engine could not mount it again.
  const join = async (name: string) => {
    myName = name;
    engine?.setName?.(name, initialsOf(name));
    joined = true;
    saveSession({ invite, name });
    applyAccess();
    current?.binding.sendPresence();
    current?.view.focus();
    const run = pending;
    pending = null;
    run?.();
  };

  const leave = () => {
    clearSession();
    engine?.leave?.();
    void engine?.dispose?.();
    engine = null;
    handle = null;
    message(root, "You left.");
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
      views: () => viewsMade,
      scrollTop: () => current?.view.scrollDOM.scrollTop ?? 0,
      claims: () => claims,
      alert: (code) => onEvent({ type: "alert", alert: { code, roomIdB64u: handle?.roomIdB64u ?? "" } } as EngineEvent),
    };
    Object.defineProperty(window, "__obmpTest", { value: hooks });
  }

  // The guest keeps nothing to flush, so `hidden` leaves the socket alone. A socket that went silent while the
  // page slept (iOS suspension: OPEN, no RST or FIN) is found on `visible` by resume()'s 1,500 ms PING probe (SPEC 4.4).
  // A tab that closes, leaves for the bfcache or goes hidden takes its caret with it: a presence leave (ttl 0) goes out
  // at once, and resume() announces the caret again on the way back. beforeunload too: on a WebKit tab close it is the
  // event that reliably runs before teardown (live 2026-12-02: pagehide alone lost the frame in some closes).
  activeDocument.addEventListener("visibilitychange", () => {
    if (activeDocument.visibilityState === "visible") void engine?.resume();
    else engine?.leave?.();
  });
  for (const t of ["pagehide", "beforeunload"] as const) window.addEventListener(t, () => engine?.leave?.());
  // A phone keyboard that opens shrinks the viewport over the caret; CM6 does not scroll for a resize, so the caret
  // stayed hidden until the first keystroke (live check 2026-12-02, iPhone 13 viewport in WebKit).
  window.visualViewport?.addEventListener("resize", () => {
    const v = current?.view;
    if (v?.hasFocus) v.dispatch({ effects: EditorView.scrollIntoView(v.state.selection.main.head, { y: "nearest", yMargin: 64 }) });
  });
  window.addEventListener("pageshow", (e) => { if (e.persisted) void engine?.resume(); });

  const start = async () => {
    statusEl.hidden = false;
    try {
      await connect();
      if (files.length) await open(pickFirst(files));
    } catch (e) {
      // offline: the tab keeps its link (and claim nonce) and tries again once the network is back
      if (copyKey(e) === "NETWORK") {
        message(root, copyFor(e));
        const retry = () => location.reload();
        if (navigator.onLine) window.setTimeout(retry, 5000);
        else window.addEventListener("online", retry, { once: true });
        return;
      }
      // a link that fails before it mounts keeps nothing: the next open starts clean
      if (!resumed || info.singleUse) clearSession();
      message(root, (e as Error).message === "This link needs a newer app" ? "This link needs a newer app" : copyFor(e));
    }
  };
  if (!info.singleUse || resumed) {
    void start();
    return;
  }
  // B5: the first claim burns a single-use edit link's relay box. Nothing is claimed until the person picks where
  // to open it, so Open in Obsidian hands the app an unspent link. No status pill here: nothing is connecting yet.
  statusEl.hidden = true;
  const gate = el("div", "g-gate");
  const browser = el("button", "g-gate-browser", "Continue in browser");
  browser.type = "button";
  browser.addEventListener("click", () => {
    gate.remove();
    void start();
  }, { once: true });
  gate.append(el("p", "g-gate-note", "This link opens once."), openInObsidian(shareLink(), "g-open g-gate-app"), browser);
  doc.appendChild(gate);
}

function pickFirst(files: string[]): string {
  return files.find((f) => f.endsWith(".md")) ?? files[0];
}

export { linkAt } from "./editor/reading";
