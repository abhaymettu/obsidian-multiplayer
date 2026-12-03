// Settings (SPEC 8): relay URL, display name, initials. data.json holds only these plus share records. While Obsidian
// Sync also carries a share, one quiet row says so (the 6.10 notice shows once per vault; this row stays).
import { type App, Modal, PluginSettingTab, Setting, type SettingDefinitionItem } from "obsidian";
import type MultiplayerPlugin from "../main";
import { DEFAULT_SETTINGS, SYNC_ADVICE } from "../controller";
import { initialsOf } from "../shared/presence";
import { shareOrigin } from "../links";

const SYNC_ROW = "Obsidian Sync";
type Key = "displayName" | "initials" | "relayUrl" | "shareOrigin";
/** each field's normalisation, applied on every write from either settings UI */
const CLEAN: Record<Key, (v: string) => string> = {
  displayName: (v) => v.trim().slice(0, 40),
  initials: (v) => v.replace(/[^A-Za-z]/g, "").slice(0, 3).toUpperCase(),
  relayUrl: (v) => v.trim() || DEFAULT_SETTINGS.relayUrl,
  shareOrigin,
};

export class MultiplayerSettingTab extends PluginSettingTab {
  constructor(app: App, readonly plugin: MultiplayerPlugin) { super(app, plugin); }
  private fields(): Array<{ name: string; key: Key; placeholder: string }> {
    return [
      { name: "Your name", key: "displayName", placeholder: "Name" },
      { name: "Initials", key: "initials", placeholder: initialsOf(this.plugin.settings.displayName || "?") },
      { name: "Relay", key: "relayUrl", placeholder: DEFAULT_SETTINGS.relayUrl },
      { name: "Share links", key: "shareOrigin", placeholder: DEFAULT_SETTINGS.shareOrigin },
    ];
  }
  /** Obsidian 1.13+: the same fields, declared, so they appear in settings search */
  override getSettingDefinitions(): SettingDefinitionItem[] {
    const ctrl = this.plugin.ctrl;
    return [
      ...this.fields().map((f) => ({ name: f.name, control: { type: "text" as const, key: f.key, placeholder: f.placeholder } })),
      { name: SYNC_ROW, desc: SYNC_ADVICE, action: () => ctrl.openSyncSettings(), visible: () => ctrl.syncOverlaps() },
    ];
  }
  override getControlValue(key: string): unknown {
    const s = this.plugin.settings;
    if ((key === "relayUrl" || key === "shareOrigin") && s[key] === DEFAULT_SETTINGS[key]) return "";
    return s[key as Key];
  }
  override async setControlValue(key: string, value: unknown): Promise<void> {
    if (!(key in CLEAN)) return;
    this.plugin.settings[key as Key] = CLEAN[key as Key](String(value));
    await this.plugin.saveSettings();
    if (key === "displayName" || key === "initials") this.plugin.ctrl.rename();   // live; a relay change applies on reload
  }
  /** Obsidian before 1.13 */
  override display(): void {
    const c = this.containerEl;
    c.empty();
    for (const f of this.fields()) new Setting(c).setName(f.name).addText((t) => t.setPlaceholder(f.placeholder).setValue(String(this.getControlValue(f.key))).onChange((v) => void this.setControlValue(f.key, v)));
    const ctrl = this.plugin.ctrl;
    if (ctrl.syncOverlaps()) new Setting(c).setName(SYNC_ROW).setDesc(SYNC_ADVICE).addButton((b) => b.setButtonText("Open Sync settings").onClick(() => ctrl.openSyncSettings()));
  }
}

export class JoinModal extends Modal {
  /** onJoin runs the join and shows its own Notices; true closes the dialog */
  constructor(app: App, readonly onJoin: (link: string, folder: string) => Promise<boolean>, readonly link = "", readonly folder = "Shared") { super(app); }
  override onOpen(): void {
    this.modalEl.addClass("obmp-join-modal");
    this.titleEl.setText("Join shared note");
    const c = this.contentEl;
    let link = this.link, folder = this.folder;
    new Setting(c).setName("Link").addText((t) => {
      t.setPlaceholder("https://mp-share...").setValue(link).onChange((v) => (link = v));
      t.inputEl.addClass("obmp-wide");
    });
    new Setting(c).setName("Folder").addText((t) => t.setValue(folder).onChange((v) => (folder = v)));
    new Setting(c).addButton((b) => b.setButtonText("Join").setCta().onClick(async () => { b.setDisabled(true); if (await this.onJoin(link, folder)) this.close(); else b.setDisabled(false); }));
  }
  override onClose(): void { this.contentEl.empty(); }
}
