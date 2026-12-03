// Plugin controller: owns the lazily created engine, share records, per-view bindings and presence state.
import { followRename, reconcileRoots, rootConflict } from "./share-roots";
import { COPY, copyFor } from "./shared/copy";
import { type App, MarkdownView, Notice, Platform, TFile, type TAbstractFile, TFolder, editorLivePreviewField } from "obsidian";
import { type Compartment, StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Alert, OpEvent, PolicyView, ProposalInfo } from "@obsidian-mp/core";
import type { Engine, EngineEvent, PresencePeer, ShareHandle, ShareState } from "./api";
import { createEngine } from "./engine-worker";
import { RemoteBinding, bindingExtensions } from "./shared/binding";
import { type PeerView, settleAgentShapes, trustPresence, vaultPathFor } from "./shared/presence";
import { parseInvite } from "./shared/invite";
import { wsBase } from "./shared/net";
import { shareOrigin } from "./links";
import { SHARE_ORIGIN } from "@obsidian-mp/core/origin";
import { browserClock, cryptoRandom, idbStorePort, obsidianKeyPort, obsidianTransport, vaultDiskPort } from "./ports";
import { guessVolume, probeVolume } from "./volume-probe";
import { BacklinkRewriter } from "./backlinks";
import { syncCovers, syncScope, type SyncPlugin } from "./sync-detect";

export interface ShareRecord { room_id_b64u: string; root_path: string }
/** syncNoticeShown: the Sync notice (6.10) already showed once in this vault; it never shows again */
export interface Settings { relayUrl: string; shareOrigin: string; displayName: string; initials: string; shares: ShareRecord[]; syncNoticeShown?: boolean }
export const DEFAULT_SETTINGS: Settings = { relayUrl: "https://mp-relay.abhaymettu.com", shareOrigin: SHARE_ORIGIN, displayName: "", initials: "", shares: [] };
const B64U_ROOM = /^[A-Za-z0-9_-]{43}$/;
/** data.json to Settings: anything malformed falls back to the default */
export function settingsFromData(data: unknown): Settings {
  const d = (data ?? {}) as Partial<Settings>;
  return {
    relayUrl: typeof d.relayUrl === "string" && d.relayUrl ? d.relayUrl : DEFAULT_SETTINGS.relayUrl,
    shareOrigin: shareOrigin(typeof d.shareOrigin === "string" ? d.shareOrigin : ""),
    displayName: typeof d.displayName === "string" ? d.displayName : "",
    initials: typeof d.initials === "string" ? d.initials : "",
    shares: Array.isArray(d.shares) ? d.shares.filter((r) => r && B64U_ROOM.test(String(r.room_id_b64u)) && typeof r.root_path === "string").map((r) => ({ room_id_b64u: r.room_id_b64u, root_path: r.root_path })) : [],
    syncNoticeShown: d.syncNoticeShown === true,
  };
}
/** Settings to data.json. shareOrigin and syncNoticeShown are written only when they differ from the default, so a
 *  default data.json keeps its four keys (KILL-07) */
export function dataOf(s: Settings): Record<string, unknown> {
  return {
    relayUrl: s.relayUrl, ...(s.shareOrigin === DEFAULT_SETTINGS.shareOrigin ? {} : { shareOrigin: s.shareOrigin }), displayName: s.displayName, initials: s.initials,
    shares: s.shares.map((r) => ({ room_id_b64u: r.room_id_b64u, root_path: r.root_path })), ...(s.syncNoticeShown ? { syncNoticeShown: true } : {}),
  };
}
const SYNC_NOTICE_MS = 8_000;
export const SYNC_ADVICE = "Obsidian Sync also syncs a shared folder. Exclude it in Sync settings for the cleanest result.";
export interface Host { app: App; settings: Settings; save(): Promise<void> }
interface ViewBinding { binding: RemoteBinding; vaultPath: string; room: string; compartment: Compartment }
export interface RoomStatus { state: ShareState; epoch: number; headSeq: number }

/** A refusal the controller already showed as a Notice: callers show nothing more */
export class Refused extends Error { readonly code: string; constructor(code: keyof typeof COPY) { super(COPY[code]); this.code = code; this.name = "Refused"; } }

export class Controller {
  engine: Engine | null = null;
  private readonly mounting = new Set<string>();
  readonly views = new Map<EditorView, ViewBinding>();
  readonly peers = new Map<string, PresencePeer[]>();
  readonly status = new Map<string, RoomStatus>();
  readonly alerts: Alert[] = [];
  readonly policies = new Map<string, PolicyView>();
  private opListeners = new Set<(op: OpEvent) => void>();
  private listeners = new Set<() => void>();
  private propListeners = new Set<() => void>();
  private store: ReturnType<typeof idbStorePort> | null = null;
  private engineReady: Promise<Engine> | null = null;
  readonly backlinks: BacklinkRewriter;

  readonly host: Host;
  constructor(host: Host) { this.host = host; this.backlinks = new BacklinkRewriter(host.app, () => this.host.settings.shares.map((s) => s.root_path)); }
  get app(): App { return this.host.app; }
  onChange(cb: () => void): () => void { this.listeners.add(cb); return () => this.listeners.delete(cb); }
  private changed(): void { for (const cb of this.listeners) cb(); }
  vaultId(): string { return ((this.app as unknown as { appId?: string }).appId ?? this.app.vault.getName()).replace(/[^A-Za-z0-9_-]/g, "_"); }

  /** Engine Worker starts on first share use, never in onload. */
  async ensureEngine(): Promise<Engine> {
    if (this.engine) return this.engine;
    this.engineReady ??= (async () => {
      this.store = idbStorePort(`obmp-${this.vaultId()}`);
      const s = this.host.settings;
      const tag = [...crypto.getRandomValues(new Uint8Array(4))].map((b) => b.toString(16).padStart(2, "0")).join("");
      const volume = (await probeVolume(this.app.vault.adapter, this.app.vault.configDir, tag)) ?? guessVolume(Platform);
      const e = createEngine({
        disk: vaultDiskPort(this.app, this.backlinks, (path) => [...this.views.values()].some((v) => v.vaultPath === path), () => [...this.host.settings.shares.map((r) => r.root_path), ...this.mounting], volume),
        transport: obsidianTransport(), keys: obsidianKeyPort(this.app), store: this.store, clock: browserClock, random: cryptoRandom,
        platform: Platform.isMobile ? "mobile" : "desktop", relayUrl: wsBase(s.relayUrl || DEFAULT_SETTINGS.relayUrl), deviceName: s.displayName || "Obsidian", initials: s.initials || undefined,
        syncScope: this.readSyncScope(),   // P0-5: dual mode applies before each share's first scan
      });
      // Sync has no settings-change event: re-read its scope every 30 s and hand a change to the engine (C29)
      this.syncPoll = window.setInterval(() => this.pollSyncScope(), 30_000);
      e.on("status", (ev) => this.onEvent(ev)); e.on("presence", (ev) => this.onEvent(ev)); e.on("alert", (ev) => this.onEvent(ev)); e.on("policy", (ev) => this.onEvent(ev)); e.on("op", (ev) => this.onEvent(ev));
      this.engine = e;
      if (s.shares.length) { await e.resume(); this.syncNotices(); }
      return e;
    })();
    return this.engineReady;
  }

  private onEvent(ev: EngineEvent): void {
    if (ev.type === "status") {
      this.status.set(ev.roomIdB64u, { state: ev.state, epoch: ev.epoch, headSeq: ev.headSeq }); this.followNoteRoots();
    } else if (ev.type === "presence") {
      this.peers.set(ev.roomIdB64u, trustPresence(ev.peers, this.policy(ev.roomIdB64u)));
      this.policy(ev.roomIdB64u); this.routePresence(ev.roomIdB64u);
    } else if (ev.type === "policy") {
      this.policies.set(ev.roomIdB64u, ev.policy);
      const peers = this.peers.get(ev.roomIdB64u);
      if (peers) { this.peers.set(ev.roomIdB64u, trustPresence(peers, ev.policy)); this.routePresence(ev.roomIdB64u); }
    } else if (ev.type === "op") {
      const op = ev.op, vp = this.vaultPathOf(op.roomIdB64u, op.path);
      if (vp) for (const vb of this.views.values()) if (vb.room === op.roomIdB64u && vb.vaultPath === vp) vb.binding.noteOp(op.agent);
      for (const cb of this.opListeners) cb(op);
      return;
    } else {
      this.alerts.push(ev.alert); if (this.alerts.length > 50) this.alerts.shift();
      if (ev.alert.code === "DUAL_CHANNEL") this.showSyncNotice(ev.alert.roomIdB64u, true);
      if (ev.alert.code === "MASS_DELETE_HELD") this.showHeldNotice(ev.alert.roomIdB64u);
      this.alertNotice(ev.alert);
    }
    this.changed();
  }

  private readonly noticeAt = new Map<string, number>();
  private noticeOnce(key: string, text: string): void { if (this.noticeAt.has(key)) return; this.noticeAt.set(key, Date.now()); new Notice(text); }
  private alertNotice(a: Alert): void {
    const text = a.code === "ERR_PROTECTED_PATH" ? "Agent tried a protected file" : a.code === "ERR_MASS_WIPE_REMOTE" ? "Mass delete stopped. Review." : a.code === "AGENT_PAUSE_REVOKED" ? a.detail : a.code === "ENGINE_FAILED" ? COPY.ENGINE_FAILED : a.code === "QUOTA_EXCEEDED" ? COPY.QUOTA_EXCEEDED : null;
    if (!text) return;
    const k = `${a.code}:${a.capIdB64u ?? ""}`, t = Date.now();
    if (a.code === "ENGINE_FAILED" ? this.noticeAt.has(k) : t - (this.noticeAt.get(k) ?? 0) < 10_000) return;   // P1-10: once per session
    this.noticeAt.set(k, t); new Notice(text);
  }

  policy(room: string): PolicyView {
    const p = this.policies.get(room) ?? this.handle(room)?.policy?.() ?? { agents: [], all_agents: "live", protected_extra: [], settings: {} };
    const own = this.handle(room)?.ownCapIdB64u?.();
    const people = (this.peers.get(room) ?? []).filter((x) => !x.agent).map((x) => x.capIdB64u);
    settleAgentShapes(p.agents.map((a) => a.capIdB64u), own ? [own, ...people] : people);
    return p;
  }
  agentCount(room: string): number { return this.policy(room).agents.filter((a) => a.effective.state !== "removed").length; }
  onOp(cb: (op: OpEvent) => void): () => void { this.opListeners.add(cb); return () => this.opListeners.delete(cb); }
  vaultPathOf(room: string, path: string | undefined): string | null { const rec = this.rec(room); return rec ? vaultPathFor(rec.root_path, path) : null; }
  private rec(room: string): ShareRecord | undefined { return this.host.settings.shares.find((r) => r.room_id_b64u === room); }

  proposalsFor(room: string, rel: string): ProposalInfo[] {
    const h = this.handle(room), rec = this.rec(room);
    if (!h) return [];
    const full = !rec ? rel : /\.(md|canvas|base)$/i.test(rec.root_path) ? rec.root_path : `${rec.root_path}/${rel}`;
    const v = h.proposals(full);
    return v.length || full === rel ? v : h.proposals(rel);
  }
  onProposals(cb: () => void): () => void { this.propListeners.add(cb); return () => this.propListeners.delete(cb); }
  notifyProposals(): void { for (const cb of this.propListeners) cb(); }

  markLinkRoom(room: string): void { if (this.hasLink(room)) return; this.app.saveLocalStorage(`obmp-haslink-${room}`, "1"); this.changed(); }
  private hasLink(room: string): boolean { return this.app.loadLocalStorage(`obmp-haslink-${room}`) === "1"; }
  shieldOn(room: string): boolean {
    const v = this.app.loadLocalStorage(`obmp-shield-${room}`) as unknown;
    if (v === "on" || v === "off") return v === "on";
    const h = this.handle(room);
    return this.agentCount(room) > 0 || this.hasLink(room) || (h != null && h.role !== 4);
  }
  setShield(room: string, on: boolean): void { this.app.saveLocalStorage(`obmp-shield-${room}`, on ? "on" : "off"); this.changed(); }
  shieldForPath(vaultPath: string): boolean { const rec = this.recordFor(vaultPath); return rec ? this.shieldOn(rec.room_id_b64u) : false; }

  recordFor(vaultPath: string): ShareRecord | null { return this.host.settings.shares.find((r) => vaultPath === r.root_path || vaultPath.startsWith(r.root_path + "/")) ?? null; }
  handle(room: string): ShareHandle | undefined { return this.engine?.shares().find((h) => h.roomIdB64u === room); }
  relPath(rec: ShareRecord, vaultPath: string): string { return vaultPath === rec.root_path ? vaultPath.split("/").pop() ?? vaultPath : vaultPath.slice(rec.root_path.length + 1); }
  roomState(room: string): ShareState { return this.status.get(room)?.state ?? this.handle(room)?.state ?? "catching-up"; }

  async shareFile(file: TAbstractFile): Promise<{ rec: ShareRecord; handle: ShareHandle }> {
    const e = await this.ensureEngine();
    const existing = this.recordFor(file.path);
    if (existing) { const h = this.handle(existing.room_id_b64u); if (h) return { rec: existing, handle: h }; }
    const kind = file instanceof TFolder ? "folder" : "note";
    this.refuseOverlap(file.path);
    this.pollSyncScope();   // the engine reads the latest Sync scope before this share's first scan
    this.mounting.add(file.path);
    const h = (await e.createShare(file.path, kind).finally(() => this.mounting.delete(file.path))) as ShareHandle;
    const rec = { room_id_b64u: h.roomIdB64u, root_path: file.path };
    await this.added(this.host.settings.shares.filter((r) => r.root_path !== file.path), rec);
    return { rec, handle: h };
  }

  async join(link: string, folder: string): Promise<ShareHandle> {
    const info = parseInvite(link);
    if (info.kind === "pin") throw new Error("This link needs a newer app");
    const e = await this.ensureEngine();
    const root = folder.replace(/\/+$/, "") || "Shared";
    this.refuseOverlap(root);
    this.pollSyncScope();
    this.mounting.add(root);
    const h = (await e.mountShare(link.trim(), root).finally(() => this.mounting.delete(root))) as ShareHandle;
    await this.added(this.host.settings.shares.filter((r) => r.room_id_b64u !== h.roomIdB64u), { room_id_b64u: h.roomIdB64u, root_path: root });
    return h;
  }
  private async added(rest: ShareRecord[], rec: ShareRecord): Promise<void> {
    this.host.settings.shares = [...rest, rec];
    await this.host.save();
    this.showSyncNotice(rec.room_id_b64u, false);
    this.rebindAll(); this.changed();
  }

  /** P0-1, P0-2: a vault rename of a share root, or of a folder above one, moves the record with it (the engine
   *  re-roots its disk peer from the same event) */
  onVaultRename(newPath: string, oldPath: string): void {
    const next = followRename(this.host.settings.shares, oldPath, newPath);
    if (next) { this.setShares(next); this.changed(); }
  }
  private setShares(next: ShareRecord[]): void { this.host.settings.shares = next; void this.host.save(); this.rebindAll(); }

  /** P0-3: a new root inside, above or equal to a recorded or mounting root is refused with one Notice */
  private refuseOverlap(root: string): void {
    const recs = [...this.host.settings.shares, ...[...this.mounting].map((m) => ({ room_id_b64u: "", root_path: m }))];
    if (rootConflict(recs, root)) { new Notice(COPY.ROOT_OVERLAP); throw new Refused("ROOT_OVERLAP"); }
  }

  /** P1-8: the Join dialog's flow. Errors show the copy table's words (a refusal already showed its own); "Joined"
   *  waits for the share's first sync, and after `waitMs` says "Joined. Syncing." instead. False when it failed. */
  async joinWithNotice(link: string, folder: string, waitMs = 20_000): Promise<boolean> {
    let h: ShareHandle;
    try { h = await this.join(link, folder); }
    catch (e) { if (!(e instanceof Refused)) new Notice(copyFor(e)); return false; }
    new Notice((await this.waitLive(h.roomIdB64u, waitMs)) ? "Joined" : "Joined. Syncing.");
    return true;
  }
  private waitLive(room: string, ms: number): Promise<boolean> {
    if (this.status.get(room)?.state === "live") return Promise.resolve(true);
    return new Promise((res) => {
      const t = window.setTimeout(() => { off(); res(false); }, ms);
      const off = this.onChange(() => { if (this.status.get(room)?.state === "live") { window.clearTimeout(t); off(); res(true); } });
    });
  }

  private followNoteRoots(): void { const next = reconcileRoots(this.host.settings.shares, (room) => this.handle(room)?.rootPath); if (next) this.setShares(next); }

  /** P0-4: a folder delete past the guard is held on this device, unsent. One sticky notice per share until a choice. */
  private heldNotice = new Map<string, Notice>();
  showHeldNotice(room: string): void {
    if (this.heldNotice.has(room)) return;
    const frag = createFragment();
    frag.createDiv({ text: "Files deleted here. Not shared yet.", cls: "obmp-notice-text" });
    const row = frag.createDiv({ cls: "obmp-notice-row" });
    const share = row.createEl("button", { text: "Share delete" });
    const undo = row.createEl("button", { text: "Undo", cls: "mod-cta" });
    const n = new Notice(frag, 0); this.heldNotice.set(room, n);
    const pick = (f: "shareDeletes" | "undoDeletes") => { n.hide(); this.heldNotice.delete(room); void this.handle(room)?.[f]?.(); };
    share.addEventListener("click", () => pick("shareDeletes"));
    undo.addEventListener("click", () => pick("undoDeletes"));
  }

  /** 6.10 notice, once per vault, ever: from the DUAL_CHANNEL alert or our own Sync check, for whichever share comes
   *  first. The flag is saved before it shows, so a relaunch, a second share or the alert never shows another; the
   *  advice stays in the plugin's settings (syncOverlaps). Dual-channel mode does not depend on it. */
  showSyncNotice(room: string, fromAlert: boolean): void {
    if (this.host.settings.syncNoticeShown) return;
    const rec = this.rec(room);
    if (!fromAlert && !(rec && this.syncCovers(rec.root_path))) return;
    this.host.settings.syncNoticeShown = true; void this.host.save();
    const frag = createFragment();
    frag.createDiv({ text: SYNC_ADVICE, cls: "obmp-notice-text" });
    const row = frag.createDiv({ cls: "obmp-notice-row" });
    const open = row.createEl("button", { text: "Open Sync settings", cls: "mod-cta" });
    const dismiss = row.createEl("button", { text: "Dismiss" });
    const n = new Notice(frag, SYNC_NOTICE_MS);
    open.addEventListener("click", () => { n.hide(); this.openSyncSettings(); });
    dismiss.addEventListener("click", () => n.hide());
  }
  openSyncSettings(): void { const setting = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting; setting?.open(); setting?.openTabById("sync"); }
  /** Sync also carries a share (its own check or a DUAL_CHANNEL alert): the settings tab shows the advice */
  syncOverlaps(): boolean { return this.host.settings.shares.some((r) => this.syncCovers(r.root_path)) || this.alerts.some((a) => a.code === "DUAL_CHANNEL"); }

  private syncPlugin(): SyncPlugin { return (this.app as unknown as { internalPlugins?: { getPluginById?(id: string): SyncPlugin } }).internalPlugins?.getPluginById?.("sync"); }
  private syncCovers(root: string): boolean { return syncCovers(this.syncPlugin(), root); }
  private lastSyncScope = "";
  private syncPoll: number | null = null;
  private readSyncScope() { const s = syncScope(this.syncPlugin()); this.lastSyncScope = JSON.stringify(s); return s; }
  /** P0-5: Sync turned on or off, or a folder excluded since the last read: every share re-applies dual mode */
  pollSyncScope(): void {
    const s = syncScope(this.syncPlugin()), k = JSON.stringify(s);
    if (k !== this.lastSyncScope) { this.lastSyncScope = k; void this.engine?.setSyncScope?.(s); this.syncNotices(); }
  }
  /** Your name or initials changed in settings: carets carry them from the next presence frame (design-gate U3) */
  rename(): void { const s = this.host.settings; this.engine?.setName?.(s.displayName || "Obsidian", s.initials || undefined); }
  /** design-gate U4: Sync turned on over a share, or a share reopened under Sync, says so once (not only at share or join) */
  private syncNotices(): void { for (const r of this.host.settings.shares) this.showSyncNotice(r.room_id_b64u, false); }

  async onViewFile(view: EditorView, vaultPath: string | null, compartment: Compartment): Promise<void> {
    const cur = this.views.get(view);
    if (cur && cur.vaultPath === vaultPath) return;
    if (cur) { this.views.delete(view); cur.binding.destroy(); if (view.dom.isConnected) view.dispatch({ effects: compartment.reconfigure([]) }); }
    const rec = vaultPath ? this.recordFor(vaultPath) : null;
    if (!rec || !vaultPath) return;
    const e = await this.ensureEngine();
    const h = this.handle(rec.room_id_b64u) ?? e.shares().find((x) => x.roomIdB64u === rec.room_id_b64u);
    if (!h || !view.dom.isConnected || this.views.get(view)) return;
    const binding = new RemoteBinding({ docId: new Uint8Array(16), key: `${rec.room_id_b64u}\n${vaultPath}`, livePreview: (state) => state.field(editorLivePreviewField, false) ?? false, dark: () => activeDocument.body.classList.contains("theme-dark") });
    binding.following = this.followCap.get(rec.room_id_b64u) ?? null;
    const vb = { binding, vaultPath, room: rec.room_id_b64u, compartment }; this.views.set(view, vb);
    view.dispatch({ effects: compartment.reconfigure(bindingExtensions(binding)) });
    try {
      const bound = await h.bind(this.relPath(rec, vaultPath), binding.port);
      if (this.views.get(view) !== vb) { bound.unbind(); return; }
      binding.setBound(bound); this.routePresence(rec.room_id_b64u);
    } catch (err) {
      this.views.delete(view); binding.destroy();
      if (view.dom.isConnected) view.dispatch({ effects: compartment.reconfigure([]) });
      console.error("[obsidian-multiplayer] bind failed", err);
      this.noticeOnce(`bind:${vaultPath}`, COPY.OPEN_FAILED);   // P1-8: the person sees it, once per file and session
    }
    this.changed();
  }
  onViewGone(view: EditorView): void { const cur = this.views.get(view); if (!cur) return; this.views.delete(view); cur.binding.destroy(); }
  rebindAll(): void {
    this.app.workspace.iterateAllLeaves((leaf) => {
      const v = leaf.view, cm = v instanceof MarkdownView && v.file ? (v.editor as unknown as { cm?: EditorView }).cm : undefined;
      cm?.dispatch({ effects: rebindEffect.of(null) });
    });
  }
  bindingFor(cm: EditorView | undefined): RemoteBinding | null { return cm ? this.views.get(cm)?.binding ?? null : null; }
  peerViews(room: string): PeerView[] { return (this.peers.get(room) ?? []).map((p) => ({ ...p, role: p.agent ? "agent" : "collaborator" })); }
  private routePresence(room: string): void {
    const all = this.peerViews(room), rec = this.rec(room);
    // P1-12: the followed peer is looked up across the whole room: gone clears following, a new path opens that file
    const cap = this.followCap.get(room) ?? [...this.views.values()].find((v) => v.room === room && v.binding.following)?.binding.following ?? null;
    if (cap) {
      const peer = all.find((p) => p.capIdB64u === cap);
      if (!peer) { for (const vb of this.views.values()) if (vb.room === room) vb.binding.following = null; this.followCap.delete(room); this.followPath.delete(room); this.changed(); }
      else if (peer.path && peer.path !== this.followPath.get(room)) { this.followPath.set(room, peer.path); this.openPeerFile(room, peer.path); }
    }
    for (const vb of this.views.values()) {
      if (vb.room !== room || !rec) continue;
      const rel = this.relPath(rec, vb.vaultPath);
      vb.binding.setPeers(all.filter((p) => p.path === vb.vaultPath || p.path === rel || (p.path == null && rec.root_path === vb.vaultPath)));
      if (vb.binding.following) this.followStep(vb);
    }
  }
  /** the followed peer's last path per room: a file opens once per path change, so a reader can look elsewhere */
  private readonly followPath = new Map<string, string>();
  /** the followed cap per room: a binding made for the file the follow opened follows too */
  private readonly followCap = new Map<string, string>();
  private openPeerFile(room: string, path: string): void {
    const rec = this.rec(room);
    if (!rec) return;
    const target = this.app.vault.getAbstractFileByPath(rec.root_path) instanceof TFile ? rec.root_path : `${rec.root_path}/${path}`;
    if (this.app.workspace.getActiveViewOfType(MarkdownView)?.file?.path === target) return;
    const f = this.app.vault.getAbstractFileByPath(target);
    if (f instanceof TFile) void this.app.workspace.getLeaf(false).openFile(f);
  }
  follow(room: string, capIdB64u: string | null): void {
    for (const vb of this.views.values()) if (vb.room === room) vb.binding.following = capIdB64u;
    if (capIdB64u) this.followCap.set(room, capIdB64u); else this.followCap.delete(room);
    const peer = (this.peers.get(room) ?? []).find((p) => p.capIdB64u === capIdB64u);
    if (peer?.path) { this.followPath.set(room, peer.path); this.openPeerFile(room, peer.path); } else this.followPath.delete(room);
    for (const vb of this.views.values()) if (vb.room === room) this.followStep(vb);
    this.changed();
  }
  private followStep(vb: ViewBinding): void {
    const cap = vb.binding.following, p = vb.binding.peers.find((x) => x.capIdB64u === cap), v = vb.binding.view;
    if (!p || p.head == null || !v) return;
    const pos = Math.min(v.state.doc.length, vb.binding.toEditor(p.head));
    window.requestAnimationFrame(() => v.dispatch({ effects: EditorView.scrollIntoView(pos, { y: "center" }) }));
  }

  async suspend(o?: { drainMs?: number }): Promise<void> { await this.engine?.suspend(o); }
  async resume(): Promise<void> { if (this.engine) await this.engine.resume(); else if (this.host.settings.shares.length) await this.ensureEngine(); }
  async dispose(): Promise<void> {
    this.engine?.leave?.();   // P2-7: the presence leave goes out first, before anything here awaits
    if (this.syncPoll != null) { window.clearInterval(this.syncPoll); this.syncPoll = null; }
    for (const [view, vb] of this.views) { vb.binding.destroy(); if (view.dom.isConnected) view.dispatch({ effects: vb.compartment.reconfigure([]) }); }
    this.views.clear(); await this.engine?.dispose(); this.store?.close();
    this.engine = null; this.engineReady = null;
  }
}

export const rebindEffect = StateEffect.define<null>();
