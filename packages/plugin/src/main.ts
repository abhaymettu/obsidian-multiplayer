// Obsidian Multiplayer plugin entry (SPEC 8). onload only registers; the engine starts on first use.
import { type Editor, MarkdownView, Notice, Platform, Plugin, type TAbstractFile } from "obsidian";
import { around } from "monkey-around";
import type { EditorView } from "@codemirror/view";
import { Controller, DEFAULT_SETTINGS, Refused, type Settings, dataOf, settingsFromData } from "./controller";
import { freeFolder } from "./share-roots";
import { copyFor, copyKey } from "./shared/copy";
import { multiplayerEditorExtension } from "./editor-ext";
import { obsidianKeyPort } from "./ports";
import { LinkBook } from "./links";
import { ShareModal } from "./ui/share-modal";
import { StatusBar } from "./ui/status-bar";
import { JoinModal, MultiplayerSettingTab } from "./ui/settings";
import { installShield } from "./shield-obsidian";
import { proposalsExtension } from "./proposals";
import { shareMenuEligible } from "./share-menu";
import { installLifecycle } from "./lifecycle";

export default class MultiplayerPlugin extends Plugin {
  override settings: Settings = { ...DEFAULT_SETTINGS, shares: [] };
  ctrl!: Controller;
  book!: LinkBook;
  private statusBar: StatusBar | null = null;
  private undoPatched = false;

  override async onload(): Promise<void> {
    await this.loadSettings();
    this.ctrl = new Controller({ app: this.app, settings: this.settings, save: () => this.saveSettings() });
    this.book = new LinkBook(() => obsidianKeyPort(this.app));
    this.registerEditorExtension(multiplayerEditorExtension(this.ctrl));
    const proposals = proposalsExtension(this.ctrl);
    this.registerEditorExtension(proposals.extension); this.register(proposals.dispose);
    installShield(this, this.app, this.ctrl);
    installLifecycle(this, this.ctrl, Platform);
    this.addSettingTab(new MultiplayerSettingTab(this.app, this));

    this.registerEvent(this.app.vault.on("rename", (f, oldPath) => this.ctrl.onVaultRename(f.path, oldPath)));
    this.registerEvent(this.app.workspace.on("file-menu", (menu, file) => {
      if (!shareMenuEligible(file)) return;
      menu.addItem((i) => i.setTitle("Share live...").setIcon("users").setSection("action").onClick(() => void this.openShare(file)));
    }));
    this.addCommand({ id: "share-live", name: "Share live...", checkCallback: (checking) => {
      const f = this.app.workspace.getActiveFile();
      if (!f || !shareMenuEligible(f)) return false;
      if (!checking) void this.openShare(f);
      return true;
    } });
    this.addCommand({ id: "join", name: "Join shared note", callback: () => this.openJoin("") });
    this.registerObsidianProtocolHandler("multiplayer", (params) => { if (params.open) this.openJoin(params.open); });

    this.statusBar = new StatusBar(this.addStatusBarItem(), this.ctrl, this.app, (room) => void this.openShareRoom(room));
    this.register(this.ctrl.onChange(() => this.statusBar?.render()));
    this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.statusBar?.render()));
    this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.patchUndo()));

    this.app.workspace.onLayoutReady(() => {
      this.patchUndo();
      if (this.settings.shares.length) void this.ctrl.resume().then(() => this.ctrl.rebindAll());
      for (const r of this.settings.shares) void this.book.list(r.room_id_b64u).then((l) => l.length && this.ctrl.markLinkRoom(r.room_id_b64u)).catch(() => {});
    });
  }

  override onunload(): void { void this.ctrl?.dispose(); }

  /** Editor undo/redo (palette, mobile toolbar) go to the engine's UndoManager when a shared binding owns the view. */
  private patchUndo(): void {
    if (this.undoPatched) return;
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view) return;
    const proto = Object.getPrototypeOf(view.editor) as Editor, ctrl = this.ctrl;
    const binding = (ed: Editor) => ctrl.bindingFor((ed as unknown as { cm?: EditorView }).cm);
    this.register(around(proto, {
      undo: (next) => function (this: Editor) { const b = binding(this); if (b) { b.undo(); return; } return next.call(this); },
      redo: (next) => function (this: Editor) { const b = binding(this); if (b) { b.redo(); return; } return next.call(this); },
    }));
    this.undoPatched = true;
  }

  async openShare(file: TAbstractFile): Promise<void> {
    try { new ShareModal(this.app, this.ctrl, (await this.ctrl.shareFile(file)).handle, this.book).open(); }
    catch (e) { if (!(e instanceof Refused)) new Notice(copyKey(e) === "UNKNOWN" ? "Could not share." : copyFor(e)); }
  }
  async openShareRoom(room: string): Promise<void> {
    await this.ctrl.ensureEngine();
    const h = this.ctrl.handle(room);
    if (h) new ShareModal(this.app, this.ctrl, h, this.book).open();
  }
  openJoin(link: string): void {
    const folder = freeFolder(this.settings.shares, (p) => this.app.vault.getAbstractFileByPath(p) !== null);
    new JoinModal(this.app, (l, f) => this.ctrl.joinWithNotice(l, f), link, folder).open();
  }

  /** in place: the Controller holds this same object */
  async loadSettings(): Promise<void> { Object.assign(this.settings, settingsFromData(await this.loadData())); }
  async saveSettings(): Promise<void> { await this.saveData(dataOf(this.settings)); }
  override async onExternalSettingsChange(): Promise<void> { await this.loadSettings(); this.statusBar?.render(); }
}
