// Plugin controller: owns the lazily created engine, the share records, the per-view bindings and the
// presence and status state the UI shows. No work happens until a share is used (SPEC 8 mobile rule).
import { reconcileRoots } from "./share-roots";
import { type App, MarkdownView, Notice, Platform, TFile, type TAbstractFile, TFolder, editorLivePreviewField } from "obsidian";
import { type Compartment, StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { AgentKey, AgentMode, Alert, OpEvent, PolicyView, ProposalInfo, RollbackResult } from "@obsidian-mp/core";
import { type Activity, type AgentRowModel, type Client, type ExpiryLabel, bulkDecidable, clientCommand, expirySeconds, opTime, rowModels, slugify, trustPresence, vaultPathFor, modeChange } from "./agents";
import { b64uDecode } from "./shared/b64u";
import type { Engine, EngineEvent, PresencePeer, ShareHandle, ShareState } from "./api";
import { createEngine } from "./engine-worker";
import { RemoteBinding, bindingExtensions } from "./shared/binding";
import { type PeerView, settleAgentShapes } from "./shared/presence";
import { parseInvite } from "./shared/invite";
import { wsBase } from "./shared/net";
import { browserClock, cryptoRandom, idbStorePort, obsidianKeyPort, obsidianTransport, vaultDiskPort } from "./ports";
import { BacklinkRewriter } from "./backlinks";

export interface ShareRecord {
  room_id_b64u: string;
  root_path: string;
}
export interface Settings {
  relayUrl: string;
  displayName: string;
  initials: string;
  shares: ShareRecord[];
}
export const DEFAULT_SETTINGS: Settings = { relayUrl: "https://mp-relay.abhaymettu.com", displayName: "", initials: "", shares: [] };

export interface Host {
  app: App;
  settings: Settings;
  save(): Promise<void>;
}

interface ViewBinding {
  binding: RemoteBinding;
  vaultPath: string;
  room: string;
  compartment: Compartment;
}

export interface RoomStatus {
  state: ShareState;
  epoch: number;
  headSeq: number;
}

export class Controller {
  engine: Engine | null = null;
  /** roots being created or mounted: DiskPort may write under them before their record is saved */
  private readonly mounting = new Set<string>();
  readonly views = new Map<EditorView, ViewBinding>();
  readonly peers = new Map<string, PresencePeer[]>();
  readonly status = new Map<string, RoomStatus>();
  readonly alerts: Alert[] = [];
  readonly policies = new Map<string, PolicyView>();
  /** capIdB64u -> last accepted op time (ms) and a bounded op log for the rollback picker */
  readonly lastOpAt = new Map<string, number>();
  /** agent op log (seq, time, path) for the rollback preview and time windows; kept in app localStorage across restarts */
  readonly opLog: Map<string, Array<{ seq: number; at: number; path?: string }>>;
  private opLogTimer: number | null = null;
  private saveOpLogSoon(): void {
    if (this.opLogTimer != null) return;
    this.opLogTimer = window.setTimeout(() => this.flushOpLog(), 5_000);
  }
  private flushOpLog(): void {
    if (this.opLogTimer != null) window.clearTimeout(this.opLogTimer);
    this.opLogTimer = null;
    const day = Date.now() - 86_400_000; // log pruning bounds rollback to 24 h after a checkpoint (3.7 limit 6)
    const out: Record<string, Array<{ seq: number; at: number; path?: string }>> = {};
    for (const [cap, log] of this.opLog) {
      const keep = log.filter((o) => o.at >= day).slice(-2000);
      if (keep.length) out[cap] = keep;
    }
    this.app.saveLocalStorage("obmp-oplog", out);
  }
  private opListeners = new Set<(op: OpEvent) => void>();
  private listeners = new Set<() => void>();
  private syncNoticeShown = new Set<string>();
  private store: ReturnType<typeof idbStorePort> | null = null;
  private engineReady: Promise<Engine> | null = null;
  readonly backlinks: BacklinkRewriter;

  constructor(readonly host: Host) {
    this.backlinks = new BacklinkRewriter(host.app, () => this.host.settings.shares.map((s) => s.root_path));
    // read after host is set: class fields initialise before this constructor body runs
    this.opLog = new Map(
      Object.entries((host.app.loadLocalStorage("obmp-oplog") as Record<string, Array<{ seq: number; at: number; path?: string }>> | null) ?? {}),
    );
  }

  get app(): App {
    return this.host.app;
  }

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  private changed(): void {
    for (const cb of this.listeners) cb();
  }

  vaultId(): string {
    return ((this.app as unknown as { appId?: string }).appId ?? this.app.vault.getName()).replace(/[^A-Za-z0-9_-]/g, "_");
  }

  /** Engine Worker starts on first share use, never in onload (4.3, SPEC 8). */
  async ensureEngine(): Promise<Engine> {
    if (this.engine) return this.engine;
    this.engineReady ??= (async () => {
      this.store = idbStorePort(`obmp-${this.vaultId()}`);
      const s = this.host.settings;
      const e = createEngine({
        disk: vaultDiskPort(
          this.app,
          this.backlinks,
          (path) => [...this.views.values()].some((v) => v.vaultPath === path),
          () => [...this.host.settings.shares.map((r) => r.root_path), ...this.mounting],
        ),
        transport: obsidianTransport(),
        keys: obsidianKeyPort(this.app),
        store: this.store,
        clock: browserClock,
        random: cryptoRandom,
        platform: Platform.isMobile ? "mobile" : "desktop",
        relayUrl: wsBase(s.relayUrl || DEFAULT_SETTINGS.relayUrl),
        deviceName: s.displayName || "Obsidian",
        initials: s.initials || undefined,
      });
      e.on("status", (ev) => this.onEvent(ev));
      e.on("presence", (ev) => this.onEvent(ev));
      e.on("alert", (ev) => this.onEvent(ev));
      e.on("policy", (ev) => this.onEvent(ev));
      e.on("op", (ev) => this.onEvent(ev));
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
      this.policy(ev.roomIdB64u); // settle slots with the new people
      this.rememberNames(ev.roomIdB64u, peers);
      this.routePresence(ev.roomIdB64u);
    } else if (ev.type === "policy") {
      const before = this.policies.get(ev.roomIdB64u);
      this.policies.set(ev.roomIdB64u, ev.policy);
      const peers = this.peers.get(ev.roomIdB64u);
      if (peers) {
        this.peers.set(ev.roomIdB64u, trustPresence(peers, ev.policy));
        this.routePresence(ev.roomIdB64u);
      }
      if (!before || before.agents.length !== ev.policy.agents.length) this.rebindAll(); // agent chrome appears with the first agent
    } else if (ev.type === "op") {
      const op = ev.op;
      if (op.agent && op.capIdB64u) {
        const t = opTime(op, Date.now());
        this.lastOpAt.set(op.capIdB64u, Math.max(t, this.lastOpAt.get(op.capIdB64u) ?? 0));
        const log = this.opLog.get(op.capIdB64u) ?? [];
        log.push({ seq: op.seq, at: t, path: op.path });
        if (log.length > 4000) log.splice(0, log.length - 4000);
        this.opLog.set(op.capIdB64u, log);
        this.saveOpLogSoon();
      }
      // L7: the binding of this doc learns who wrote it (author cert), so agent ops coalesce at 10 Hz and people's never wait
      const vp = this.vaultPathOf(op.roomIdB64u, op.path);
      if (vp) for (const vb of this.views.values()) if (vb.room === op.roomIdB64u && vb.vaultPath === vp) vb.binding.noteOp(op.agent);
      for (const cb of this.opListeners) cb(op);
      return; // ops are frequent: the pill re-renders on its own 1 s tick, never per op (L7)
    } else {
      this.alerts.push(ev.alert);
      if (this.alerts.length > 50) this.alerts.shift();
      if (ev.alert.code === "DUAL_CHANNEL") this.showSyncNotice(ev.alert.roomIdB64u, true);
      this.alertNotice(ev.alert);
    }
    this.changed();
  }

  /** 4.5 copy table notices for agent alerts, one per code and agent per 10 s (a refused entry repeats per op) */
  private readonly noticeAt = new Map<string, number>();
  private alertNotice(a: Alert): void {
    const text =
      a.code === "ERR_PROTECTED_PATH" ? "Agent tried a protected file"
      : a.code === "ERR_MASS_WIPE_REMOTE" ? "Mass delete stopped. Review."
      : a.code === "AGENT_PAUSE_REVOKED" ? a.detail
      : null;
    if (!text) return;
    const k = `${a.code}:${a.capIdB64u ?? ""}`;
    const t = Date.now();
    if (t - (this.noticeAt.get(k) ?? 0) < 10_000) return;
    this.noticeAt.set(k, t);
    new Notice(text);
  }
  /** member names seen in presence, kept per share so `via <sponsor>` survives the sponsor going offline */
  private rememberNames(room: string, peers: PresencePeer[]): void {
    const key = `obmp-names-${room}`;
    const had = (this.app.loadLocalStorage(key) as Record<string, string> | null) ?? {};
    let dirty = false;
    for (const p of peers) {
      if (p.agent || !p.name || had[p.capIdB64u] === p.name) continue;
      had[p.capIdB64u] = p.name;
      dirty = true;
    }
    if (!dirty) return;
    const entries = Object.entries(had).slice(-200);
    this.app.saveLocalStorage(key, Object.fromEntries(entries));
  }
  private knownNames(room: string): Map<string, string> {
    const had = (this.app.loadLocalStorage(`obmp-names-${room}`) as Record<string, string> | null) ?? {};
    return new Map(Object.entries(had).filter((e): e is [string, string] => typeof e[1] === "string"));
  }

  // ------------------------------------------------------------ agents (UNIFIED-SPEC 4.5)
  policy(room: string): PolicyView {
    const p = this.policies.get(room) ?? this.handle(room)?.policy?.() ?? { agents: [], all_agents: "live", protected_extra: [], settings: {} };
    settleAgentShapes(p.agents.map((a) => a.capIdB64u), this.peopleIds(room));
    return p;
  }
  /** People present in a share, this device included: they settle their colour and shape around the agents. */
  private peopleIds(room: string): string[] {
    const own = this.handle(room)?.ownCapIdB64u?.();
    const ids = (this.peers.get(room) ?? []).filter((p) => !p.agent).map((p) => p.capIdB64u);
    return own ? [own, ...ids] : ids;
  }
  agentCount(room: string): number {
    return this.policy(room).agents.filter((a) => a.effective.state !== "removed").length;
  }
  onOp(cb: (op: OpEvent) => void): () => void {
    this.opListeners.add(cb);
    return () => this.opListeners.delete(cb);
  }
  /** vault path of an op path (core's op.path is already the vault path for folder shares) */
  vaultPathOf(room: string, path: string | undefined): string | null {
    const rec = this.host.settings.shares.find((r) => r.room_id_b64u === room);
    return rec ? vaultPathFor(rec.root_path, path) : null;
  }
  private local(key: string): string[] {
    const v = this.app.loadLocalStorage(key) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  }
  /** caps this device minted (AR1 binds control to the minting member cert); localStorage, never data.json (FM-09) */
  minted(room: string): Set<string> {
    return new Set(this.local(`obmp-minted-${room}`));
  }
  readOnlyKeys(room: string): Set<string> {
    return new Set(this.local(`obmp-readonly-${room}`));
  }
  ownCaps(room: string): Set<string> {
    const m = this.minted(room);
    return new Set(this.policy(room).agents.filter((a) => m.has(a.capIdB64u)).map((a) => a.sponsorCapB64u));
  }
  /** the agent tab exists once the user asked for it or the share holds an agent (calm by default, D22) */
  readonly agentTabOpened = new Set<string>();
  agentUi(room: string): boolean {
    return this.agentCount(room) > 0;
  }
  rows(room: string): AgentRowModel[] {
    const h = this.handle(room);
    const names = this.knownNames(room);
    const activity = new Map<string, Activity>();
    for (const p of this.peers.get(room) ?? []) {
      if (p.agent) activity.set(p.capIdB64u, { online: true, path: p.path, lastOpAt: this.lastOpAt.get(p.capIdB64u) });
      else if (p.name) names.set(p.capIdB64u, p.name);
    }
    for (const c of this.ownCaps(room)) names.set(c, this.host.settings.displayName || "You");
    for (const [cap, t] of this.lastOpAt) if (!activity.has(cap)) activity.set(cap, { online: false, lastOpAt: t, path: this.opLog.get(cap)?.at(-1)?.path });
    return rowModels({ policy: this.policy(room), handleRole: h?.role ?? 1, minted: this.minted(room), readOnlyKeys: this.readOnlyKeys(room), ownCaps: this.ownCaps(room), names, activity, now: Date.now() });
  }
  async addAgent(room: string, f: { name: string; mode: AgentMode; expiry: ExpiryLabel; runsOn: "This computer" | "Elsewhere"; client: Client }): Promise<{ key: AgentKey; command: string; alias: string }> {
    const h = this.handle(room);
    if (!h) throw new Error("Share is not open");
    const taken = new Set(this.policy(room).agents.map((a) => a.slug));
    const base = slugify(f.name);
    let slug = base;
    for (let i = 2; taken.has(slug); i++) slug = `${base.slice(0, 29)}-${i}`;
    const key = await h.makeAgentKey({ name: f.name.trim() || "Agent", slug, role: f.mode === "read" ? 1 : 3, expiresInS: expirySeconds(f.expiry), mode: f.mode });
    this.app.saveLocalStorage(`obmp-minted-${room}`, [...this.minted(room), key.capIdB64u]);
    if (key.role === 1) this.app.saveLocalStorage(`obmp-readonly-${room}`, [...this.readOnlyKeys(room), key.capIdB64u]);
    this.agentTabOpened.add(room);
    this.changed();
    return { key, command: clientCommand(f.client, slug, f.runsOn), alias: slug };
  }
  async setAgentMode(room: string, cap: string, mode: AgentMode, asOwner: boolean): Promise<void> {
    await this.handle(room)?.setPolicy(modeChange(cap, mode, { asOwner, mintedHere: this.minted(room).has(cap) }));
  }
  async setAgentPaused(room: string, cap: string, paused: boolean, asOwner: boolean): Promise<void> {
    const state = paused ? "paused" : "live";
    await this.handle(room)?.setPolicy(asOwner ? { agent: cap, owner: { state } } : { agent: cap, sponsor: { state } });
  }
  async revokeAgent(room: string, cap: string, asOwner: boolean): Promise<void> {
    const h = this.handle(room);
    if (!h) return;
    if (asOwner) await h.revokeMany([b64uDecode(cap)]);
    else await h.setPolicy({ agent: cap, sponsor: { state: "removed" } });
  }
  async pauseAll(room: string, paused: boolean): Promise<void> {
    await this.handle(room)?.setPolicy({ all_agents: paused ? "paused" : "live" });
  }
  async revokeAll(room: string): Promise<void> {
    const caps = this.policy(room).agents.filter((a) => a.effective.state !== "removed").map((a) => b64uDecode(a.capIdB64u));
    await this.handle(room)?.revokeMany(caps);
  }
  /** 3.7: an owner revokes first by default (rogue agent order: revoke, then roll back to the cutoff); a sponsor cannot revoke on the relay */
  async rollback(room: string, cap: string, fromSeq: number, revokeFirst: boolean): Promise<RollbackResult> {
    const h = this.handle(room);
    if (!h) throw new Error("Share is not open");
    return h.rollbackCap(b64uDecode(cap), { fromSeq, revokeFirst: revokeFirst && h.role === 4 });
  }
  /** the worker snapshot keys proposals by vault path (core worker/host.ts snap), in-process engines by either */
  proposalsFor(room: string, rel: string): ProposalInfo[] {
    const h = this.handle(room);
    const rec = this.host.settings.shares.find((r) => r.room_id_b64u === room);
    if (!h) return [];
    const full = !rec ? rel : rec.root_path.endsWith(".md") ? rec.root_path : `${rec.root_path}/${rel}`;
    const v = h.proposals(full);
    return v.length || full === rel ? v : h.proposals(rel);
  }
  private propListeners = new Set<() => void>();
  onProposals(cb: () => void): () => void {
    this.propListeners.add(cb);
    return () => this.propListeners.delete(cb);
  }
  notifyProposals(): void {
    for (const cb of this.propListeners) cb();
  }
  /** every pending proposal on this device's open shares, by agent cap (palette Accept all / Reject all) */
  async decideAllFrom(room: string, cap: string, accept: boolean): Promise<number> {
    const h = this.handle(room);
    const rec = this.host.settings.shares.find((r) => r.room_id_b64u === room);
    if (!h || !rec) return 0;
    const files = rec.root_path.endsWith(".md")
      ? [this.relPath(rec, rec.root_path)]
      : this.app.vault.getFiles().filter((f) => f.path.startsWith(rec.root_path + "/")).map((f) => this.relPath(rec, f.path));
    let n = 0;
    for (const rel of bulkDecidable(files, this.policy(room).protected_extra)) {
      for (const p of this.proposalsFor(room, rel)) {
        if (p.fromCapB64u !== cap) continue;
        try {
          if (accept) await h.acceptProposal(rel, p.pidHex);
          else await h.rejectProposal(rel, p.pidHex);
          n++;
        } catch {
          /* decided elsewhere meanwhile */
        }
      }
    }
    this.notifyProposals();
    return n;
  }
  /** AINV-08 shield: default ON for a share with an agent or a link cap; per-share override (localStorage). */
  /** shares this device made a link for; persisted (localStorage) so the shield default survives a restart */
  markLinkRoom(room: string): void {
    if (this.app.loadLocalStorage(`obmp-haslink-${room}`) === "1") return;
    this.app.saveLocalStorage(`obmp-haslink-${room}`, "1");
    this.changed();
  }
  private hasLink(room: string): boolean {
    return this.app.loadLocalStorage(`obmp-haslink-${room}`) === "1";
  }
  shieldOn(room: string): boolean {
    const v = this.app.loadLocalStorage(`obmp-shield-${room}`) as unknown;
    if (v === "on") return true;
    if (v === "off") return false;
    const h = this.handle(room);
    return this.agentCount(room) > 0 || this.hasLink(room) || (h != null && h.role !== 4);
  }
  setShield(room: string, on: boolean): void {
    this.app.saveLocalStorage(`obmp-shield-${room}`, on ? "on" : "off");
    this.changed();
  }
  shieldForPath(vaultPath: string): boolean {
    const rec = this.recordFor(vaultPath);
    return rec ? this.shieldOn(rec.room_id_b64u) : false;
  }
  // ------------------------------------------------------------ records

  recordFor(vaultPath: string): ShareRecord | null {
    return this.host.settings.shares.find((r) => vaultPath === r.root_path || vaultPath.startsWith(r.root_path + "/")) ?? null;
  }

  handle(room: string): ShareHandle | undefined {
    return this.engine?.shares().find((h) => h.roomIdB64u === room) as ShareHandle | undefined;
  }

  /** Path inside the share (driver Q1: share-relative paths; a note share's file is its own name). */
  relPath(rec: ShareRecord, vaultPath: string): string {
    if (vaultPath === rec.root_path) return vaultPath.split("/").pop() ?? vaultPath;
    return vaultPath.slice(rec.root_path.length + 1);
  }

  roomState(room: string): ShareState {
    return this.status.get(room)?.state ?? this.handle(room)?.state ?? "catching-up";
  }

  async shareFile(file: TAbstractFile): Promise<{ rec: ShareRecord; handle: ShareHandle }> {
    const e = await this.ensureEngine();
    // a note inside a shared folder opens that folder's share: never a second room over the same file
    const existing = this.recordFor(file.path);
    if (existing) {
      const h = this.handle(existing.room_id_b64u);
      if (h) return { rec: existing, handle: h };
    }
    const kind = file instanceof TFolder ? "folder" : "note";
    this.mounting.add(file.path);
    const h = (await e.createShare(file.path, kind).finally(() => this.mounting.delete(file.path))) as ShareHandle;
    const rec = { room_id_b64u: h.roomIdB64u, root_path: file.path };
    this.host.settings.shares = [...this.host.settings.shares.filter((r) => r.root_path !== file.path), rec];
    await this.host.save();
    this.showSyncNotice(h.roomIdB64u, false);
    this.rebindAll();
    this.changed();
    return { rec, handle: h };
  }

  async join(link: string, folder: string): Promise<ShareHandle> {
    const info = parseInvite(link);
    if (info.kind === "pin") throw new Error("This link needs a newer app");
    const e = await this.ensureEngine();
    const root = folder.replace(/\/+$/, "") || "Shared";
    this.mounting.add(root);
    const h = (await e.mountShare(link.trim(), root).finally(() => this.mounting.delete(root))) as ShareHandle;
    const rec = { room_id_b64u: h.roomIdB64u, root_path: root };
    this.host.settings.shares = [...this.host.settings.shares.filter((r) => r.room_id_b64u !== h.roomIdB64u), rec];
    await this.host.save();
    this.showSyncNotice(h.roomIdB64u, false);
    this.rebindAll();
    this.changed();
    return h;
  }

  /** C5: a note share joined into a folder is moved by the engine to <folder>/<name>.md at first sync; follow it */
  private followNoteRoots(): void {
    const next = reconcileRoots(this.host.settings.shares, (room) => this.handle(room)?.rootPath);
    if (!next) return;
    this.host.settings.shares = next;
    void this.host.save();
    this.rebindAll();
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
    btn.addEventListener("click", () => {
      n.hide();
      const setting = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
      setting?.open();
      setting?.openTabById("sync");
    });
  }

  private syncCovers(root: string): boolean {
    type SyncInst = { vaultId?: string | null; ignoreFolders?: string[]; filter?: { ignoreFolders?: string[] } };
    const ip = (this.app as unknown as { internalPlugins?: { getPluginById?(id: string): { enabled?: boolean; instance?: SyncInst } | null } }).internalPlugins;
    const sync = ip?.getPluginById?.("sync");
    if (!sync?.enabled || !sync.instance?.vaultId) return false; // core plugin on but no remote vault: Sync is not running
    const ignored = sync.instance.ignoreFolders ?? sync.instance.filter?.ignoreFolders ?? [];
    return !ignored.some((f) => root === f || root.startsWith(f + "/"));
  }

  // ------------------------------------------------------------ editor bindings (E1)

  /** Called by the static ViewPlugin whenever a view shows a different file. */
  async onViewFile(view: EditorView, vaultPath: string | null, compartment: Compartment): Promise<void> {
    const cur = this.views.get(view);
    if (cur && cur.vaultPath === vaultPath) return;
    if (cur) {
      this.views.delete(view);
      cur.binding.destroy();
      if (view.dom.isConnected) view.dispatch({ effects: compartment.reconfigure([]) });
    }
    if (!vaultPath) return;
    const rec = this.recordFor(vaultPath);
    if (!rec) return;
    const e = await this.ensureEngine();
    const h = this.handle(rec.room_id_b64u) ?? (e.shares().find((x) => x.roomIdB64u === rec.room_id_b64u) as ShareHandle | undefined);
    if (!h || !view.dom.isConnected) return;
    if (this.views.get(view)) return; // a newer call won
    const binding = new RemoteBinding({
      docId: new Uint8Array(16),
      livePreview: (state) => state.field(editorLivePreviewField, false) ?? false,
      dark: () => document.body.classList.contains("theme-dark"),
    });
    const vb = { binding, vaultPath, room: rec.room_id_b64u, compartment };
    this.views.set(view, vb);
    view.dispatch({ effects: compartment.reconfigure(bindingExtensions(binding)) });
    try {
      const bound = await h.bind(this.relPath(rec, vaultPath), binding.port);
      if (this.views.get(view) !== vb) {
        bound.unbind();
        return;
      }
      binding.setBound(bound);
      this.routePresence(rec.room_id_b64u);
    } catch (err) {
      this.views.delete(view);
      binding.destroy();
      if (view.dom.isConnected) view.dispatch({ effects: compartment.reconfigure([]) });
      console.error("[obsidian-multiplayer] bind failed", err);
    }
    this.changed();
  }

  onViewGone(view: EditorView): void {
    const cur = this.views.get(view);
    if (!cur) return;
    this.views.delete(view);
    cur.binding.destroy();
  }

  /** Re-run binding for every open Markdown view (after a new share). */
  rebindAll(): void {
    this.app.workspace.iterateAllLeaves((leaf) => {
      const v = leaf.view;
      if (!(v instanceof MarkdownView) || !v.file) return; // deferred leaves are not MarkdownViews: never force-load (W1)
      const cm = (v.editor as unknown as { cm?: EditorView }).cm;
      if (cm) cm.dispatch({ effects: rebindEffect.of(null) });
    });
  }

  bindingFor(cm: EditorView | undefined): RemoteBinding | null {
    return cm ? (this.views.get(cm)?.binding ?? null) : null;
  }

  peerViews(room: string): PeerView[] {
    return (this.peers.get(room) ?? []).map((p) => ({ ...p, role: p.agent ? "agent" : "collaborator" }));
  }

  private routePresence(room: string): void {
    const all = this.peerViews(room);
    const rec = this.host.settings.shares.find((r) => r.room_id_b64u === room);
    for (const vb of this.views.values()) {
      if (vb.room !== room || !rec) continue;
      const rel = this.relPath(rec, vb.vaultPath);
      // engine presence paths are vault paths (folder shares: "<root>/<rel>"); older peers may send the share-relative path
      vb.binding.setPeers(all.filter((p) => p.path === vb.vaultPath || p.path === rel || (p.path == null && rec.root_path === vb.vaultPath)));
      if (vb.binding.following) this.followStep(vb);
    }
  }

  // ------------------------------------------------------------ follow mode (W1)

  follow(room: string, capIdB64u: string | null): void {
    for (const vb of this.views.values()) if (vb.room === room) vb.binding.following = capIdB64u;
    const peer = (this.peers.get(room) ?? []).find((p) => p.capIdB64u === capIdB64u);
    const rec = this.host.settings.shares.find((r) => r.room_id_b64u === room);
    if (peer?.path && rec) {
      const target = this.app.vault.getAbstractFileByPath(rec.root_path) instanceof TFile ? rec.root_path : `${rec.root_path}/${peer.path}`;
      const active = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (active?.file?.path !== target) {
        const f = this.app.vault.getAbstractFileByPath(target);
        if (f instanceof TFile) void this.app.workspace.getLeaf(false).openFile(f);
      }
    }
    for (const vb of this.views.values()) if (vb.room === room) this.followStep(vb);
    this.changed();
  }

  private followStep(vb: ViewBinding): void {
    const cap = vb.binding.following;
    const p = vb.binding.peers.find((x) => x.capIdB64u === cap);
    const v = vb.binding.view;
    if (!p || p.head == null || !v) return;
    const pos = Math.min(v.state.doc.length, vb.binding.toEditor(p.head));
    requestAnimationFrame(() => v.dispatch({ effects: EditorView.scrollIntoView(pos, { y: "center" }) }));
  }

  // ------------------------------------------------------------ lifecycle (SPEC 8 mobile, 4.4)

  async suspend(): Promise<void> {
    await this.engine?.suspend();
  }
  async resume(): Promise<void> {
    if (this.engine) await this.engine.resume();
    else if (this.host.settings.shares.length) await this.ensureEngine();
  }

  async dispose(): Promise<void> {
    if (this.opLogTimer != null) this.flushOpLog(); // U1: ops of the last 5 s survive a quit
    for (const [view, vb] of this.views) {
      vb.binding.destroy();
      if (view.dom.isConnected) view.dispatch({ effects: vb.compartment.reconfigure([]) });
    }
    this.views.clear();
    await this.engine?.dispose();
    this.store?.close();
    this.engine = null;
    this.engineReady = null;
  }
}

export const rebindEffect = StateEffect.define<null>();
