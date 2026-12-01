// Obsidian Multiplayer plugin entry (SPEC 8). onload only registers; the engine starts on first use.
import { type Editor, MarkdownView, Notice, Plugin, type TAbstractFile, TFile, TFolder } from "obsidian";
import { around } from "monkey-around";
import type { EditorView } from "@codemirror/view";
import { Controller, DEFAULT_SETTINGS, type Settings, type ShareRecord } from "./controller";
import { multiplayerEditorExtension } from "./editor-ext";
import { obsidianKeyPort } from "./ports";
import { LinkBook } from "./links";
import { ShareModal } from "./ui/share-modal";
import { StatusBar } from "./ui/status-bar";
import { JoinModal, MultiplayerSettingTab } from "./ui/settings";
import { AgentPill, pauseAllToast } from "./ui/agents-ui";
import { installShield } from "./shield-obsidian";
import { proposalsExtension } from "./proposals";
import { spellBidi } from "./shared/shield";

const B64U_ROOM = /^[A-Za-z0-9_-]{43}$/;

export default class MultiplayerPlugin extends Plugin {
  override settings: Settings = { ...DEFAULT_SETTINGS, shares: [] };
  ctrl!: Controller;
  book!: LinkBook;
  private statusBar: StatusBar | null = null;
  private agentPill: AgentPill | null = null;
  private agentCmds = new Set<string>();
  private undoPatched = false;

  override async onload(): Promise<void> {
    await this.loadSettings();
    this.ctrl = new Controller({ app: this.app, settings: this.settings, save: () => this.saveSettings() });
    this.book = new LinkBook(() => obsidianKeyPort(this.app));

    this.registerEditorExtension(multiplayerEditorExtension(this.ctrl));
    const proposals = proposalsExtension(this.ctrl);
    this.registerEditorExtension(proposals.extension);
    this.register(proposals.dispose);
    installShield(this, this.app, this.ctrl);
    this.addSettingTab(new MultiplayerSettingTab(this.app, this));

    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (!(file instanceof TFile && file.extension === "md") && !(file instanceof TFolder)) return;
        menu.addItem((i) =>
          i
            .setTitle("Share live...")
            .setIcon("users")
            .setSection("action")
            .onClick(() => void this.openShare(file)),
        );
      }),
    );

    this.addCommand({
      id: "share-live",
      name: "Share live...",
      checkCallback: (checking) => {
        const f = this.app.workspace.getActiveFile();
        if (!f) return false;
        if (!checking) void this.openShare(f);
        return true;
      },
    });
    this.addCommand({ id: "join", name: "Join shared note", callback: () => this.openJoin("") });
    this.addCommand({
      id: "pause-all-agents",
      name: "Pause all agents",
      checkCallback: (checking) => {
        const room = this.ownerAgentRoom();
        if (!room) return false;
        if (!checking) void pauseAllToast(this.ctrl, room);
        return true;
      },
    });

    // obsidian://multiplayer?open=<url-encoded https link>; the fragment is parsed locally (5.13)
    this.registerObsidianProtocolHandler("multiplayer", (params) => {
      if (params.open) this.openJoin(params.open);
    });

    const sb = this.addStatusBarItem();
    this.statusBar = new StatusBar(sb, this.ctrl, this.app, (room) => void this.openShareRoom(room));
    this.register(this.ctrl.onChange(() => this.statusBar?.render()));
    this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.statusBar?.render()));
    this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.patchUndo()));

    // agent pill: hidden until the share holds an agent (calm by default); 1 s tick, never per op (L7)
    this.agentPill = new AgentPill(this.addStatusBarItem(), this.app, this.ctrl);
    const pill = () => {
      this.agentPill?.render();
      this.syncAgentCommands();
    };
    this.register(this.ctrl.onChange(pill));
    this.registerEvent(this.app.workspace.on("active-leaf-change", pill));
    this.registerInterval(window.setInterval(() => this.agentPill?.render(), 1000));
    this.register(() => this.agentPill?.close());

    // Mobile lifecycle (SPEC 8, 4.4): visibilitychange and layout-ready drive suspend/resume
    this.registerDomEvent(document, "visibilitychange", () => {
      if (document.visibilityState === "hidden") void this.ctrl.suspend();
      else void this.ctrl.resume();
    });
    this.app.workspace.onLayoutReady(() => {
      this.patchUndo();
      if (this.settings.shares.length) void this.ctrl.resume().then(() => this.ctrl.rebindAll());
      // shield default (D16): a share that holds a link this device made counts as link-capped after a restart
      for (const r of this.settings.shares) void this.book.list(r.room_id_b64u).then((l) => l.length && this.ctrl.markLinkRoom(r.room_id_b64u)).catch(() => {});
    });
  }

  override async onunload(): Promise<void> {
    await this.ctrl?.dispose();
  }

  /** the room of the active note when this device owns it and it holds an agent */
  private ownerAgentRoom(): string | null {
    const f = this.app.workspace.getActiveFile();
    const rec = f ? this.ctrl.recordFor(f.path) : null;
    const rooms = rec ? [rec.room_id_b64u] : this.settings.shares.map((s) => s.room_id_b64u);
    return rooms.find((r) => this.ctrl.handle(r)?.role === 4 && this.ctrl.agentCount(r) > 0) ?? null;
  }

  /** palette `Accept all from <agent>` / `Reject all from <agent>`, one pair per Propose agent this device can decide for */
  private syncAgentCommands(): void {
    const want = new Map<string, { room: string; cap: string; name: string }>();
    for (const s of this.settings.shares) {
      const room = s.room_id_b64u;
      if ((this.ctrl.handle(room)?.role ?? 0) < 3) continue;
      for (const a of this.ctrl.policy(room).agents) {
        if (a.effective.state === "removed" || a.effective.mode === "read") continue; // editor agents may also propose
        want.set(`${a.capIdB64u.slice(0, 16).replace(/[^A-Za-z0-9]/g, "")}`, { room, cap: a.capIdB64u, name: a.name });
      }
    }
    const cmds = (this.app as unknown as { commands?: { removeCommand(id: string): void } }).commands;
    for (const id of this.agentCmds) {
      if (want.has(id)) continue;
      cmds?.removeCommand(`${this.manifest.id}:accept-all-${id}`);
      cmds?.removeCommand(`${this.manifest.id}:reject-all-${id}`);
      this.agentCmds.delete(id);
    }
    for (const [id, a] of want) {
      if (this.agentCmds.has(id)) continue;
      this.agentCmds.add(id);
      for (const accept of [true, false]) {
        this.addCommand({
          id: `${accept ? "accept" : "reject"}-all-${id}`,
          name: `${accept ? "Accept" : "Reject"} all from ${spellBidi(a.name)}`,
          callback: () =>
            void this.ctrl.decideAllFrom(a.room, a.cap, accept).then((n) => new Notice(`${n} ${accept ? "accepted" : "rejected"}`)),
        });
      }
    }
  }

  /** ADR-18, 01 U3: Editor.undo/redo (command palette, mobile toolbar) go to the engine's UndoManager. */
  private patchUndo(): void {
    if (this.undoPatched) return;
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view) return;
    const proto = Object.getPrototypeOf(view.editor) as Editor;
    const ctrl = this.ctrl;
    const binding = (ed: Editor) => ctrl.bindingFor((ed as unknown as { cm?: EditorView }).cm);
    this.register(
      around(proto, {
        undo: (next) =>
          function (this: Editor) {
            const b = binding(this);
            if (b) {
              b.undo();
              return;
            }
            return next.call(this);
          },
        redo: (next) =>
          function (this: Editor) {
            const b = binding(this);
            if (b) {
              b.redo();
              return;
            }
            return next.call(this);
          },
      }),
    );
    this.undoPatched = true;
  }

  async openShare(file: TAbstractFile): Promise<void> {
    try {
      const { handle } = await this.ctrl.shareFile(file);
      new ShareModal(this.app, this.ctrl, handle, this.book).open();
    } catch (e) {
      new Notice(`Could not share: ${(e as Error).message}`);
    }
  }

  async openShareRoom(room: string): Promise<void> {
    await this.ctrl.ensureEngine();
    const h = this.ctrl.handle(room);
    if (h) new ShareModal(this.app, this.ctrl, h, this.book).open();
  }

  openJoin(link: string): void {
    new JoinModal(
      this.app,
      async (l, folder) => {
        await this.ctrl.join(l, folder);
        new Notice("Joined");
      },
      link,
    ).open();
  }

  async loadSettings(): Promise<void> {
    const d = ((await this.loadData()) ?? {}) as Partial<Settings>;
    const shares: ShareRecord[] = Array.isArray(d.shares)
      ? d.shares.filter((r) => r && B64U_ROOM.test(String(r.room_id_b64u)) && typeof r.root_path === "string").map((r) => ({ room_id_b64u: r.room_id_b64u, root_path: r.root_path }))
      : [];
    this.settings.relayUrl = typeof d.relayUrl === "string" && d.relayUrl ? d.relayUrl : DEFAULT_SETTINGS.relayUrl;
    this.settings.displayName = typeof d.displayName === "string" ? d.displayName : "";
    this.settings.initials = typeof d.initials === "string" ? d.initials : "";
    this.settings.shares = shares;
  }

  /** FM-09: exactly the three settings plus {room_id_b64u, root_path} records. Nothing else, ever. */
  async saveSettings(): Promise<void> {
    const s = this.settings;
    await this.saveData({
      relayUrl: s.relayUrl,
      displayName: s.displayName,
      initials: s.initials,
      shares: s.shares.map((r) => ({ room_id_b64u: r.room_id_b64u, root_path: r.root_path })),
    });
  }

  override async onExternalSettingsChange(): Promise<void> {
    await this.loadSettings();
    this.statusBar?.render();
  }
}
