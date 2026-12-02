// Plugin controller: owns the lazily created engine, share records, per-view bindings and presence state.
import { reconcileRoots } from "./share-roots";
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
import { browserClock, cryptoRandom, idbStorePort, obsidianKeyPort, obsidianTransport, vaultDiskPort } from "./ports";
import { guessVolume, probeVolume, type ProbeAdapter } from "./volume-probe";
import { BacklinkRewriter } from "./backlinks";
import { syncCovers, syncScope, type SyncPlugin } from "./sync-detect";

export interface ShareRecord { room_id_b64u: string; root_path: string }
export interface Settings { relayUrl: string; displayName: string; initials: string; shares: ShareRecord[] }
export const DEFAULT_SETTINGS: Settings = { relayUrl: "https://mp-relay.abhaymettu.com", displayName: "", initials: "", shares: [] };
export interface Host { app: App; settings: Settings; save(): Promise<void> }
interface ViewBinding { binding: RemoteBinding; vaultPath: string; room: string; compartment: Compartment }
export interface RoomStatus { state: ShareState; epoch: number; headSeq: number }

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
  private syncNoticeShown = new Set<string>();
  private store: ReturnType<typeof idbStorePort> | null = null;
  private engineReady: Promise<Engine> | null = null;
  readonly backlinks: BacklinkRewriter;

  constructor(readonly host: Host) {
    this.backlinks = new BacklinkRewriter(host.app, () => this.host.settings.shares.map((s) => s.root_path));
  }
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
      const volume = (await probeVolume(this.app.vault.adapter as unknown as ProbeAdapter, this.app.vault.configDir, tag)) ?? guessVolume(Platform);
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
      if (s.shares.length) await e.resume();
      return e;
    })();
    return this.engineReady;
  }

  private onEvent(ev: EngineEvent): void {
    if (ev.type === "status") {
      this.status.set(ev.roomIdB64u, { state: ev.state, epoch: ev.epoch, headSeq: ev.headSeq });
      this.followNoteRoots();
    } else if (ev.type === "presence") {
      const peers = trustPresence(ev.peers, this.policy(ev.roomIdB64u));
      this.peers.set(ev.roomIdB64u, peers);
      this.policy(ev.roomIdB64u);
      this.routePresence(ev.roomIdB64u);
    } else if (ev.type === "policy") {
      this.policies.set(ev.roomIdB64u, ev.policy);
      const peers = this.peers.get(ev.roomIdB64u);
      if (peers) { this.peers.set(ev.roomIdB64u, trustPresence(peers, ev.policy)); this.routePresence(ev.roomIdB64u); }
    } else if (ev.type === "op") {
      const op = ev.op;
      const vp = this.vaultPathOf(op.roomIdB64u, op.path);
      if (vp) for (const vb of this.views.values()) if (vb.room === op.roomIdB64u && vb.vaultPath === vp) vb.binding.noteOp(op.agent);
      for (const cb of this.opListeners) cb(op);
      return;
    } else {
      this.alerts.push(ev.alert);
      if (this.alerts.length > 50) this.alerts.shift();
      if (ev.alert.code === "DUAL_CHANNEL") this.showSyncNotice(ev.alert.roomIdB64u, true);
      if (ev.alert.code === "MASS_DELETE_HELD") this.showHeldNotice(ev.alert.roomIdB64u);
      this.alertNotice(ev.alert);
    }
    this.changed();
  }

  private readonly noticeAt = new Map<string, number>();
  private alertNotice(a: Alert): void {
    const text = a.code === "ERR_PROTECTED_PATH" ? "Agent tried a protected file" : a.code === "ERR_MASS_WIPE_REMOTE" ? "Mass delete stopped. Review." : a.code === "AGENT_PAUSE_REVOKED" ? a.detail : null;
    if (!text) return;
    const k = `${a.code}:${a.capIdB64u ?? ""}`, t = Date.now();
    if (t - (this.noticeAt.get(k) ?? 0) < 10_000) return;
    this.noticeAt.set(k, t);
    new Notice(text);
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
  vaultPathOf(room: string, path: string | undefined): string | null {
    const rec = this.host.settings.shares.find((r) => r.room_id_b64u === room);
    return rec ? vaultPathFor(rec.root_path, path) : null;
  }

  proposalsFor(room: string, rel: string): ProposalInfo[] {
    const h = this.handle(room), rec = this.host.settings.shares.find((r) => r.room_id_b64u === room);
    if (!h) return [];
    const full = !rec ? rel : /\.(md|canvas|base)$/i.test(rec.root_path) ? rec.root_path : `${rec.root_path}/${rel}`;
    const v = h.proposals(full);
    return v.length || full === rel ? v : h.proposals(rel);
  }
  onProposals(cb: () => void): () => void { this.propListeners.add(cb); return () => this.propListeners.delete(cb); }
  notifyProposals(): void { for (const cb of this.propListeners) cb(); }

  markLinkRoom(room: string): void {
    if (this.app.loadLocalStorage(`obmp-haslink-${room}`) === "1") return;
    this.app.saveLocalStorage(`obmp-haslink-${room}`, "1");
    this.changed();
  }
  private hasLink(room: string): boolean { return this.app.loadLocalStorage(`obmp-haslink-${room}`) === "1"; }
  shieldOn(room: string): boolean {
    const v = this.app.loadLocalStorage(`obmp-shield-${room}`) as unknown;
    if (v === "on") return true;
    if (v === "off") return false;
    const h = this.handle(room);
    return this.agentCount(room) > 0 || this.hasLink(room) || (h != null && h.role !== 4);
  }
  setShield(room: string, on: boolean): void { this.app.saveLocalStorage(`obmp-shield-${room}`, on ? "on" : "off"); this.changed(); }
  shieldForPath(vaultPath: string): boolean { const rec = this.recordFor(vaultPath); return rec ? this.shieldOn(rec.room_id_b64u) : false; }

  recordFor(vaultPath: string): ShareRecord | null { return this.host.settings.shares.find((r) => vaultPath === r.root_path || vaultPath.startsWith(r.root_path + "/")) ?? null; }
  handle(room: string): ShareHandle | undefined { return this.engine?.shares().find((h) => h.roomIdB64u === room) as ShareHandle | undefined; }
  relPath(rec: ShareRecord, vaultPath: string): string { return vaultPath === rec.root_path ? vaultPath.split("/").pop() ?? vaultPath : vaultPath.slice(rec.root_path.length + 1); }
  roomState(room: string): ShareState { return this.status.get(room)?.state ?? this.handle(room)?.state ?? "catching-up"; }

  async shareFile(file: TAbstractFile): Promise<{ rec: ShareRecord; handle: ShareHandle }> {
    const e = await this.ensureEngine();
    const existing = this.recordFor(file.path);
    if (existing) { const h = this.handle(existing.room_id_b64u); if (h) return { rec: existing, handle: h }; }
    const kind = file instanceof TFolder ? "folder" : "note";
    this.pollSyncScope();   // the engine reads the latest Sync scope before this share's first scan
    this.mounting.add(file.path);
    const h = (await e.createShare(file.path, kind).finally(() => this.mounting.delete(file.path))) as ShareHandle;
    const rec = { room_id_b64u: h.roomIdB64u, root_path: file.path };
    this.host.settings.shares = [...this.host.settings.shares.filter((r) => r.root_path !== file.path), rec];
    await this.host.save();
    this.showSyncNotice(h.roomIdB64u, false);
    this.rebindAll(); this.changed();
    return { rec, handle: h };
  }

  async join(link: string, folder: string): Promise<ShareHandle> {
    const info = parseInvite(link);
    if (info.kind === "pin") throw new Error("This link needs a newer app");
    const e = await this.ensureEngine();
    const root = folder.replace(/\/+$/, "") || "Shared";
    this.pollSyncScope();
    this.mounting.add(root);
    const h = (await e.mountShare(link.trim(), root).finally(() => this.mounting.delete(root))) as ShareHandle;
    const rec = { room_id_b64u: h.roomIdB64u, root_path: root };
    this.host.settings.shares = [...this.host.settings.shares.filter((r) => r.room_id_b64u !== h.roomIdB64u), rec];
    await this.host.save();
    this.showSyncNotice(h.roomIdB64u, false);
    this.rebindAll(); this.changed();
    return h;
  }

  private followNoteRoots(): void {
    const next = reconcileRoots(this.host.settings.shares, (room) => this.handle(room)?.rootPath);
    if (!next) return;
    this.host.settings.shares = next;
    void this.host.save();
    this.rebindAll();
  }

  /** P0-4: a folder delete past the guard is held on this device, unsent. One sticky notice per share until a choice. */
  private heldNotice = new Map<string, Notice>();
  showHeldNotice(room: string): void {
    if (this.heldNotice.has(room)) return;
    const frag = document.createDocumentFragment();
    frag.createEl("div", { text: "Files deleted here. Not shared yet.", cls: "obmp-notice-text" });
    const share = frag.createEl("button", { text: "Share delete", cls: "obmp-notice-btn" });
    const undo = frag.createEl("button", { text: "Undo", cls: "mod-cta obmp-notice-btn" });
    const n = new Notice(frag, 0);
    this.heldNotice.set(room, n);
    const pick = (f: "shareDeletes" | "undoDeletes") => { n.hide(); this.heldNotice.delete(room); void this.handle(room)?.[f]?.(); };
    share.addEventListener("click", () => pick("shareDeletes"));
    undo.addEventListener("click", () => pick("undoDeletes"));
  }

  /** 6.10 notice, once per share per session: from the DUAL_CHANNEL alert or our own Sync check. */
  showSyncNotice(room: string, fromAlert: boolean): void {
    if (this.syncNoticeShown.has(room)) return;
    const rec = this.host.settings.shares.find((r) => r.room_id_b64u === room);
    if (!fromAlert && !(rec && this.syncCovers(rec.root_path))) return;
    this.syncNoticeShown.add(room);
    const frag = document.createDocumentFragment();
    const p = frag.createEl("div", { text: "Obsidian Sync also syncs this folder. Exclude it in Sync settings for the cleanest result." });
    p.addClass("obmp-notice-text");
    const btn = frag.createEl("button", { text: "Open Sync settings", cls: "mod-cta obmp-notice-btn" });
    const n = new Notice(frag, 0);
    btn.addEventListener("click", () => { n.hide(); const setting = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting; setting?.open(); setting?.openTabById("sync"); });
  }

  private syncPlugin(): SyncPlugin {
    const ip = (this.app as unknown as { internalPlugins?: { getPluginById?(id: string): SyncPlugin } }).internalPlugins;
    return ip?.getPluginById?.("sync");
  }
  private syncCovers(root: string): boolean { return syncCovers(this.syncPlugin(), root); }
  private lastSyncScope = "";
  private syncPoll: number | null = null;
  private readSyncScope() { const s = syncScope(this.syncPlugin()); this.lastSyncScope = JSON.stringify(s); return s; }
  /** P0-5: Sync turned on or off, or a folder excluded since the last read: every share re-applies dual mode */
  pollSyncScope(): void {
    const s = syncScope(this.syncPlugin()), k = JSON.stringify(s);
    if (k === this.lastSyncScope) return;
    this.lastSyncScope = k;
    void this.engine?.setSyncScope?.(s);
  }

  async onViewFile(view: EditorView, vaultPath: string | null, compartment: Compartment): Promise<void> {
    const cur = this.views.get(view);
    if (cur && cur.vaultPath === vaultPath) return;
    if (cur) { this.views.delete(view); cur.binding.destroy(); if (view.dom.isConnected) view.dispatch({ effects: compartment.reconfigure([]) }); }
    if (!vaultPath) return;
    const rec = this.recordFor(vaultPath);
    if (!rec) return;
    const e = await this.ensureEngine();
    const h = this.handle(rec.room_id_b64u) ?? (e.shares().find((x) => x.roomIdB64u === rec.room_id_b64u) as ShareHandle | undefined);
    if (!h || !view.dom.isConnected || this.views.get(view)) return;
    const binding = new RemoteBinding({ docId: new Uint8Array(16), livePreview: (state) => state.field(editorLivePreviewField, false) ?? false, dark: () => document.body.classList.contains("theme-dark") });
    const vb = { binding, vaultPath, room: rec.room_id_b64u, compartment };
    this.views.set(view, vb);
    view.dispatch({ effects: compartment.reconfigure(bindingExtensions(binding)) });
    try {
      const bound = await h.bind(this.relPath(rec, vaultPath), binding.port);
      if (this.views.get(view) !== vb) { bound.unbind(); return; }
      binding.setBound(bound);
      this.routePresence(rec.room_id_b64u);
    } catch (err) {
      this.views.delete(view); binding.destroy();
      if (view.dom.isConnected) view.dispatch({ effects: compartment.reconfigure([]) });
      console.error("[obsidian-multiplayer] bind failed", err);
    }
    this.changed();
  }
  onViewGone(view: EditorView): void { const cur = this.views.get(view); if (!cur) return; this.views.delete(view); cur.binding.destroy(); }
  rebindAll(): void {
    this.app.workspace.iterateAllLeaves((leaf) => {
      const v = leaf.view;
      if (!(v instanceof MarkdownView) || !v.file) return;
      const cm = (v.editor as unknown as { cm?: EditorView }).cm;
      if (cm) cm.dispatch({ effects: rebindEffect.of(null) });
    });
  }
  bindingFor(cm: EditorView | undefined): RemoteBinding | null { return cm ? this.views.get(cm)?.binding ?? null : null; }
  peerViews(room: string): PeerView[] { return (this.peers.get(room) ?? []).map((p) => ({ ...p, role: p.agent ? "agent" : "collaborator" })); }
  private routePresence(room: string): void {
    const all = this.peerViews(room), rec = this.host.settings.shares.find((r) => r.room_id_b64u === room);
    for (const vb of this.views.values()) {
      if (vb.room !== room || !rec) continue;
      const rel = this.relPath(rec, vb.vaultPath);
      vb.binding.setPeers(all.filter((p) => p.path === vb.vaultPath || p.path === rel || (p.path == null && rec.root_path === vb.vaultPath)));
      if (vb.binding.following) this.followStep(vb);
    }
  }
  follow(room: string, capIdB64u: string | null): void {
    for (const vb of this.views.values()) if (vb.room === room) vb.binding.following = capIdB64u;
    const peer = (this.peers.get(room) ?? []).find((p) => p.capIdB64u === capIdB64u);
    const rec = this.host.settings.shares.find((r) => r.room_id_b64u === room);
    if (peer?.path && rec) {
      const target = this.app.vault.getAbstractFileByPath(rec.root_path) instanceof TFile ? rec.root_path : `${rec.root_path}/${peer.path}`;
      const active = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (active?.file?.path !== target) { const f = this.app.vault.getAbstractFileByPath(target); if (f instanceof TFile) void this.app.workspace.getLeaf(false).openFile(f); }
    }
    for (const vb of this.views.values()) if (vb.room === room) this.followStep(vb);
    this.changed();
  }
  private followStep(vb: ViewBinding): void {
    const cap = vb.binding.following, p = vb.binding.peers.find((x) => x.capIdB64u === cap), v = vb.binding.view;
    if (!p || p.head == null || !v) return;
    const pos = Math.min(v.state.doc.length, vb.binding.toEditor(p.head));
    requestAnimationFrame(() => v.dispatch({ effects: EditorView.scrollIntoView(pos, { y: "center" }) }));
  }

  async suspend(o?: { drainMs?: number }): Promise<void> { await this.engine?.suspend(o); }
  async resume(): Promise<void> { if (this.engine) await this.engine.resume(); else if (this.host.settings.shares.length) await this.ensureEngine(); }
  async dispose(): Promise<void> {
    if (this.syncPoll != null) { window.clearInterval(this.syncPoll); this.syncPoll = null; }
    for (const [view, vb] of this.views) { vb.binding.destroy(); if (view.dom.isConnected) view.dispatch({ effects: vb.compartment.reconfigure([]) }); }
    this.views.clear();
    await this.engine?.dispose();
    this.store?.close();
    this.engine = null; this.engineReady = null;
  }
}

export const rebindEffect = StateEffect.define<null>();
