// Settings (SPEC 8): relay URL, display name, initials. data.json holds only these plus share records.
import { type App, Modal, Notice, PluginSettingTab, Setting, type SettingDefinitionItem } from "obsidian";
import type MultiplayerPlugin from "../main";
import { DEFAULT_SETTINGS } from "../controller";
import { initialsOf } from "../shared/presence";

type Key = "displayName" | "initials" | "relayUrl";
/** each field's normalisation, applied on every write from either settings UI */
const CLEAN: Record<Key, (v: string) => string> = {
  displayName: (v) => v.trim().slice(0, 40),
  initials: (v) => v.replace(/[^A-Za-z]/g, "").slice(0, 3).toUpperCase(),
  relayUrl: (v) => v.trim() || DEFAULT_SETTINGS.relayUrl,
};

export class MultiplayerSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    readonly plugin: MultiplayerPlugin,
  ) {
    super(app, plugin);
  }
  private fields(): Array<{ name: string; key: Key; placeholder: string }> {
    return [
      { name: "Your name", key: "displayName", placeholder: "Name" },
      { name: "Initials", key: "initials", placeholder: initialsOf(this.plugin.settings.displayName || "?") },
      { name: "Relay", key: "relayUrl", placeholder: DEFAULT_SETTINGS.relayUrl },
    ];
  }
  /** Obsidian 1.13+: the same fields, declared, so they appear in settings search */
  override getSettingDefinitions(): SettingDefinitionItem[] {
    return this.fields().map((f) => ({ name: f.name, control: { type: "text", key: f.key, placeholder: f.placeholder } }));
  }
  override getControlValue(key: string): unknown {
    const s = this.plugin.settings;
    return key === "relayUrl" && s.relayUrl === DEFAULT_SETTINGS.relayUrl ? "" : s[key as Key];
  }
  override async setControlValue(key: string, value: unknown): Promise<void> {
    if (!(key in CLEAN)) return;
    this.plugin.settings[key as Key] = CLEAN[key as Key](String(value));
    await this.plugin.saveSettings();
  }
  /** Obsidian before 1.13 */
  override display(): void {
    const c = this.containerEl;
    c.empty();
    for (const f of this.fields()) {
      new Setting(c).setName(f.name).addText((t) =>
        t.setPlaceholder(f.placeholder).setValue(String(this.getControlValue(f.key))).onChange((v) => void this.setControlValue(f.key, v)),
      );
    }
  }
}

export class JoinModal extends Modal {
  constructor(
    app: App,
    readonly onJoin: (link: string, folder: string) => Promise<void>,
    readonly link = "",
  ) {
    super(app);
  }
  override onOpen(): void {
    this.modalEl.addClass("obmp-join-modal");
    this.titleEl.setText("Join shared note");
    const c = this.contentEl;
    let link = this.link;
    let folder = "Shared";
    new Setting(c).setName("Link").addText((t) => {
      t.setPlaceholder("https://mp-share...").setValue(link).onChange((v) => (link = v));
      t.inputEl.addClass("obmp-wide");
    });
    new Setting(c).setName("Folder").addText((t) => t.setValue(folder).onChange((v) => (folder = v)));
    new Setting(c).addButton((b) =>
      b
        .setButtonText("Join")
        .setCta()
        .onClick(async () => {
          b.setDisabled(true);
          try {
            await this.onJoin(link, folder);
            this.close();
          } catch (e) {
            new Notice((e as Error).message);
            b.setDisabled(false);
          }
        }),
    );
  }
  override onClose(): void {
    this.contentEl.empty();
  }
}
