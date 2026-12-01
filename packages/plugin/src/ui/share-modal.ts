// Share modal (SPEC 8): role selector, "Copy link", member list with Revoke, "Rotate keys". Short copy.
import { type App, Modal, Notice, setIcon } from "obsidian";
import type { Controller } from "../controller";
import type { ShareHandle } from "../api";
import { b64uDecode } from "../shared/b64u";
import { avatarEl } from "../shared/presence";
import { spellBidi } from "../shared/shield";
import { LinkBook } from "../links";
import { renderAgentForm, renderAgentRows } from "./agents-ui";
import { CLAUDE_MD, agentsMd, parseGlobs } from "../agents";

export class ShareModal extends Modal {
  private role: 1 | 3 = 1;
  private unsub: (() => void) | null = null;
  private listEl!: HTMLElement;
  private statusEl!: HTMLElement;
  private seg!: HTMLElement;
  private tabs: HTMLElement | null = null;
  private agentSettings: HTMLElement | null = null;
  private peopleView!: HTMLElement;
  private agentView!: HTMLElement;
  private tab: "people" | "agent" = "people";

  constructor(
    app: App,
    readonly ctrl: Controller,
    readonly handle: ShareHandle,
    readonly book: LinkBook,
  ) {
    super(app);
  }

  override onOpen(): void {
    this.modalEl.addClass("obmp-share-modal");
    this.titleEl.setText("Share live");
    const root = this.contentEl;
    root.empty();
    this.tabs = root.createDiv({ cls: "obmp-seg obmp-tabs", attr: { role: "tablist", "aria-label": "Share" } });
    this.tabs.createDiv({ cls: "obmp-seg-thumb" });
    this.tabs.hide();
    for (const [t, label] of [["people", "People"], ["agent", "Agent"]] as const) {
      const b = this.tabs.createEl("button", { text: label, cls: "obmp-seg-opt", attr: { role: "tab", "data-tab": t } });
      b.addEventListener("click", () => this.setTab(t));
    }
    this.peopleView = root.createDiv({ cls: "obmp-view-people" });
    this.agentView = root.createDiv({ cls: "obmp-view-agent" });
    this.agentView.hide();
    const c = this.peopleView;
    const seg = (this.seg = c.createDiv({ cls: "obmp-seg", attr: { role: "radiogroup", "aria-label": "Link access" } }));
    seg.createDiv({ cls: "obmp-seg-thumb" });
    const mk = (role: 1 | 3, label: string) => {
      const b = seg.createEl("button", { text: label, cls: "obmp-seg-opt", attr: { role: "radio", "data-role": String(role) } });
      b.addEventListener("click", () => this.setRole(role));
      return b;
    };
    mk(1, "Can view");
    mk(3, "Can edit");

    const copy = c.createEl("button", { cls: "mod-cta obmp-copy" });
    const ic = copy.createSpan({ cls: "obmp-copy-icon" });
    setIcon(ic, "link");
    copy.createSpan({ text: "Copy link" });
    copy.addEventListener("click", () => void this.copy(copy));

    this.statusEl = c.createDiv({ cls: "obmp-share-status" });
    this.listEl = c.createDiv({ cls: "obmp-people" });

    const foot = c.createDiv({ cls: "obmp-share-foot" });
    if (this.handle.role >= 3) {
      const add = foot.createEl("button", { text: "Add agent", cls: "obmp-add-agent" });
      add.addEventListener("click", () => {
        this.ctrl.agentTabOpened.add(this.handle.roomIdB64u);
        this.setTab("agent");
      });
    }
    const rot = foot.createEl("button", { text: "Rotate keys", cls: "obmp-rotate" });
    rot.addEventListener("click", () => void this.rotate(rot));
    if (this.handle.role === 4) {
      const md = foot.createEl("button", { text: "Add AGENTS.md", cls: "obmp-add-agentsmd" });
      md.addEventListener("click", () => void this.addAgentsMd(md));
    }
    // owner's agent settings (2.5.2, 4.4, 4.5): shown with the rest of the agent UI, never before the first agent
    if (this.handle.role === 4) {
      this.agentSettings = foot.createDiv({ cls: "obmp-agent-settings" });
      const prot = this.agentSettings.createEl("button", { text: "Protected files", cls: "obmp-protected" });
      prot.addEventListener("click", () => new ProtectedFilesModal(this.app, this.ctrl, this.handle).open());
      const fg = this.agentSettings.createEl("label", { cls: "obmp-shield-toggle obmp-focus-toggle" });
      const fbox = fg.createEl("input", { type: "checkbox" });
      fbox.checked = this.ctrl.policy(this.handle.roomIdB64u).settings.focus_guard === false;
      fbox.addEventListener("change", () => {
        fbox.disabled = true;
        this.handle
          .setPolicy({ settings: { focus_guard: !fbox.checked } })
          .catch(() => {
            fbox.checked = !fbox.checked;
            new Notice("Not saved. Try again.");
          })
          .finally(() => (fbox.disabled = false));
      });
      fg.createSpan({ text: "Let agents edit where I type" });
    }
    const sh = foot.createEl("label", { cls: "obmp-shield-toggle" });
    const box = sh.createEl("input", { type: "checkbox" });
    box.checked = this.ctrl.shieldOn(this.handle.roomIdB64u);
    box.addEventListener("change", () => this.ctrl.setShield(this.handle.roomIdB64u, box.checked));
    sh.createSpan({ text: "External media blocked" });
    this.syncTabs();

    this.setRole(1);
    window.setTimeout(() => copy.focus(), 0);
    this.unsub = this.ctrl.onChange(() => this.renderPeople());
    void this.renderPeople();
  }

  override onClose(): void {
    this.unsub?.();
    this.contentEl.empty();
  }

  private syncTabs(): void {
    const room = this.handle.roomIdB64u;
    const show = this.ctrl.agentUi(room) || this.ctrl.agentTabOpened.has(room);
    this.tabs?.toggle(show);
    this.agentSettings?.toggle(show);
    if (!show && this.tab === "agent") this.tab = "people";
    this.tabs?.querySelectorAll<HTMLElement>(".obmp-seg-opt").forEach((b) => {
      const on = b.dataset.tab === this.tab;
      b.setAttribute("aria-selected", String(on));
      b.toggleClass("is-active", on);
    });
    if (this.tabs) this.tabs.dataset.value = this.tab === "people" ? "1" : "3";
  }
  private setTab(t: "people" | "agent"): void {
    this.tab = t;
    this.peopleView.toggle(t === "people");
    this.agentView.toggle(t === "agent");
    if (t === "agent") renderAgentForm(this.agentView, this.app, this.ctrl, this.handle.roomIdB64u);
    this.syncTabs();
  }
  /** 5.1: starter AGENTS.md and CLAUDE.md at the share root; never overwrites. */
  private async addAgentsMd(btn: HTMLButtonElement): Promise<void> {
    const rec = this.ctrl.host.settings.shares.find((r) => r.room_id_b64u === this.handle.roomIdB64u);
    const vault = this.app.vault;
    if (!rec || rec.root_path.endsWith(".md")) {
      new Notice("Share a folder first");
      return;
    }
    btn.disabled = true;
    try {
      const name = rec.root_path.split("/").pop() || rec.root_path;
      const files = this.handle.files?.() ?? [];
      for (const [f, text] of [["AGENTS.md", agentsMd(name, files)], ["CLAUDE.md", CLAUDE_MD]] as const) {
        const p = `${rec.root_path}/${f}`;
        if (!vault.getAbstractFileByPath(p)) await vault.create(p, text);
      }
      new Notice("Added AGENTS.md");
    } catch (e) {
      new Notice((e as Error).message);
    } finally {
      btn.disabled = false;
    }
  }
  private setRole(role: 1 | 3): void {
    this.role = role;
    this.seg.dataset.value = String(role);
    this.seg.querySelectorAll<HTMLElement>(".obmp-seg-opt").forEach((b) => {
      const on = b.dataset.role === String(role);
      b.setAttribute("aria-checked", String(on));
      b.toggleClass("is-active", on);
    });
    this.statusEl.setText(role === 1 ? "Anyone with the link can view" : "Anyone with the link can edit");
  }

  private async copy(btn: HTMLButtonElement): Promise<void> {
    btn.disabled = true;
    try {
      let link = await this.book.get(this.handle.roomIdB64u, this.role);
      if (!link) {
        link = await this.handle.makeLink(this.role);
        await this.book.add(this.handle.roomIdB64u, this.role, link);
      }
      this.ctrl.markLinkRoom(this.handle.roomIdB64u);
      await navigator.clipboard.writeText(link);
      new Notice("Link copied");
      void this.renderPeople();
    } catch (e) {
      new Notice(`Could not make a link: ${(e as Error).message}`);
    } finally {
      btn.disabled = false;
    }
  }

  private async rotate(btn: HTMLButtonElement): Promise<void> {
    if (!this.handle.rotate) {
      new Notice("Rotate keys needs a newer engine");
      return;
    }
    btn.disabled = true;
    try {
      await this.handle.rotate();
      new Notice("Keys rotated");
    } catch (e) {
      new Notice(`Could not rotate: ${(e as Error).message}`);
    } finally {
      btn.disabled = false;
    }
  }

  private async revoke(capIdB64u: string, label: string): Promise<void> {
    try {
      await this.handle.revoke(b64uDecode(capIdB64u));
      await this.book.remove(this.handle.roomIdB64u, capIdB64u);
      new Notice(`${label} revoked`);
      void this.renderPeople();
    } catch (e) {
      new Notice(`Could not revoke: ${(e as Error).message}`);
    }
  }

  private async renderPeople(): Promise<void> {
    const room = this.handle.roomIdB64u;
    const peers = this.ctrl.peerViews(room);
    const links = await this.book.list(room);
    const el = this.listEl;
    el.empty();
    if (links.length) this.ctrl.markLinkRoom(room);
    this.syncTabs();
    if (!peers.length && !links.length && !this.ctrl.agentUi(room)) return;
    const agentCaps = new Set(this.ctrl.policy(room).agents.map((a) => a.capIdB64u));
    for (const p of peers.filter((x) => !agentCaps.has(x.capIdB64u))) {
      const row = el.createDiv({ cls: "obmp-person" });
      row.appendChild(avatarEl(document, p));
      const meta = row.createDiv({ cls: "obmp-person-meta" });
      meta.createDiv({ cls: "obmp-person-name", text: spellBidi(p.name || "Guest") });
      meta.createDiv({ cls: "obmp-person-sub", text: p.agent ? "Agent" : p.path ? spellBidi(p.path) : "Here now" });
      if (this.handle.role === 4) {
        const b = row.createEl("button", { text: "Revoke", cls: "obmp-revoke", attr: { "aria-label": `Revoke ${spellBidi(p.name || "guest")}` } });
        b.addEventListener("click", () => void this.revoke(p.capIdB64u, spellBidi(p.name || "Guest")));
      }
    }
    renderAgentRows(el, this.app, this.ctrl, room);
    for (const l of links) {
      const row = el.createDiv({ cls: "obmp-person obmp-link-row" });
      const ic = row.createSpan({ cls: "obmp-link-icon" });
      setIcon(ic, l.role === 3 ? "pencil" : "eye");
      const meta = row.createDiv({ cls: "obmp-person-meta" });
      meta.createDiv({ cls: "obmp-person-name", text: l.role === 3 ? "Edit link" : "View link" });
      meta.createDiv({ cls: "obmp-person-sub", text: new Date(l.created).toLocaleDateString() });
      if (this.handle.role === 4) {
        const b = row.createEl("button", { text: "Revoke", cls: "obmp-revoke", attr: { "aria-label": `Revoke ${l.role === 3 ? "edit" : "view"} link` } });
        b.addEventListener("click", () => void this.revoke(l.capIdB64u, l.role === 3 ? "Edit link" : "View link"));
      }
    }
  }
}

/** Protected files (2.5.2 protected_extra): owner globs, one per line; honest clients refuse agent writes there */
class ProtectedFilesModal extends Modal {
  constructor(app: App, readonly ctrl: Controller, readonly handle: ShareHandle) {
    super(app);
  }
  override onOpen(): void {
    this.modalEl.addClass("obmp-protected-modal");
    this.titleEl.setText("Protected files");
    const ta = this.contentEl.createEl("textarea", { cls: "obmp-input obmp-globs", attr: { rows: "6", spellcheck: "false", placeholder: "secrets/**" } });
    ta.value = this.ctrl.policy(this.handle.roomIdB64u).protected_extra.join("\n");
    this.contentEl.createDiv({ cls: "obmp-person-sub", text: "Agents can't edit these." });
    const row = this.contentEl.createDiv({ cls: "obmp-confirm-row" });
    const save = row.createEl("button", { text: "Save", cls: "mod-cta" });
    save.addEventListener("click", () => {
      save.disabled = true;
      this.handle
        .setPolicy({ protected_extra: parseGlobs(ta.value) })
        .then(() => this.close())
        .catch(() => new Notice("Not saved. Try again."))
        .finally(() => (save.disabled = false));
    });
    window.setTimeout(() => ta.focus(), 0);
  }
  override onClose(): void {
    this.contentEl.empty();
  }
}
