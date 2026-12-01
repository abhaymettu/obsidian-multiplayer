// Settings (SPEC 8): relay URL, display name, initials. data.json holds only these plus share records.
import { type App, Modal, Notice, PluginSettingTab, Setting } from "obsidian";
import type MultiplayerPlugin from "../main";
import { DEFAULT_SETTINGS } from "../controller";
import { initialsOf } from "../shared/presence";

export class MultiplayerSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    readonly plugin: MultiplayerPlugin,
  ) {
    super(app, plugin);
  }
  override display(): void {
    const c = this.containerEl;
    c.empty();
    const s = this.plugin.settings;
    new Setting(c).setName("Your name").addText((t) =>
      t
        .setPlaceholder("Name")
        .setValue(s.displayName)
        .onChange(async (v) => {
          s.displayName = v.trim().slice(0, 40);
          await this.plugin.saveSettings();
        }),
    );
    new Setting(c).setName("Initials").addText((t) =>
      t
        .setPlaceholder(initialsOf(s.displayName || "?"))
        .setValue(s.initials)
        .onChange(async (v) => {
          s.initials = v.replace(/[^A-Za-z]/g, "").slice(0, 3).toUpperCase();
          await this.plugin.saveSettings();
        }),
    );
    new Setting(c).setName("Relay").addText((t) =>
      t
        .setPlaceholder(DEFAULT_SETTINGS.relayUrl)
        .setValue(s.relayUrl === DEFAULT_SETTINGS.relayUrl ? "" : s.relayUrl)
        .onChange(async (v) => {
          s.relayUrl = v.trim() || DEFAULT_SETTINGS.relayUrl;
          await this.plugin.saveSettings();
        }),
    );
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
