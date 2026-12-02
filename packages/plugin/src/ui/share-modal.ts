// Share modal: link access, people present, revoke and rotate. Short copy.
import { type App, Modal, Notice, setIcon } from "obsidian";
import type { Controller } from "../controller";
import type { ShareHandle } from "../api";
import { b64uDecode } from "../shared/b64u";
import { avatarEl } from "../shared/presence";
import { spellBidi } from "../shared/shield";
import { LinkBook } from "../links";

export class ShareModal extends Modal {
  private role: 1 | 3 = 1;
  private unsub: (() => void) | null = null;
  private listEl!: HTMLElement;
  private statusEl!: HTMLElement;
  private seg!: HTMLElement;

  constructor(app: App, readonly ctrl: Controller, readonly handle: ShareHandle, readonly book: LinkBook) { super(app); }

  override onOpen(): void {
    this.modalEl.addClass("obmp-share-modal");
    this.titleEl.setText("Share live");
    const c = this.contentEl;
    c.empty();
    const seg = (this.seg = c.createDiv({ cls: "obmp-seg", attr: { role: "radiogroup", "aria-label": "Link access" } }));
    seg.createDiv({ cls: "obmp-seg-thumb" });
    const mk = (role: 1 | 3, label: string) => {
      const b = seg.createEl("button", { text: label, cls: "obmp-seg-opt", attr: { role: "radio", "data-role": String(role) } });
      b.addEventListener("click", () => this.setRole(role));
      return b;
    };
    mk(1, "Can view"); mk(3, "Can edit");
    const copy = c.createEl("button", { cls: "mod-cta obmp-copy" });
    const ic = copy.createSpan({ cls: "obmp-copy-icon" });
    setIcon(ic, "link");
    copy.createSpan({ text: "Copy link" });
    copy.addEventListener("click", () => void this.copy(copy));
    this.statusEl = c.createDiv({ cls: "obmp-share-status" });
    this.listEl = c.createDiv({ cls: "obmp-people" });
    const foot = c.createDiv({ cls: "obmp-share-foot" });
    const rot = foot.createEl("button", { text: "Rotate keys", cls: "obmp-rotate" });
    rot.addEventListener("click", () => void this.rotate(rot));
    const sh = foot.createEl("label", { cls: "obmp-shield-toggle" });
    const box = sh.createEl("input", { type: "checkbox" });
    box.checked = this.ctrl.shieldOn(this.handle.roomIdB64u);
    box.addEventListener("change", () => this.ctrl.setShield(this.handle.roomIdB64u, box.checked));
    sh.createSpan({ text: "External media blocked" });
    this.setRole(1);
    window.setTimeout(() => copy.focus(), 0);
    this.unsub = this.ctrl.onChange(() => void this.renderPeople());
    void this.renderPeople();
  }
  override onClose(): void { this.unsub?.(); this.contentEl.empty(); }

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
      if (!link) { link = await this.handle.makeLink(this.role); await this.book.add(this.handle.roomIdB64u, this.role, link); }
      this.ctrl.markLinkRoom(this.handle.roomIdB64u);
      await navigator.clipboard.writeText(link);
      new Notice("Link copied");
      void this.renderPeople();
    } catch (e) { new Notice(`Could not make a link: ${(e as Error).message}`); }
    finally { btn.disabled = false; }
  }
  private async rotate(btn: HTMLButtonElement): Promise<void> {
    if (!this.handle.rotate) { new Notice("Rotate keys needs a newer engine"); return; }
    btn.disabled = true;
    try { await this.handle.rotate(); new Notice("Keys rotated"); }
    catch (e) { new Notice(`Could not rotate: ${(e as Error).message}`); }
    finally { btn.disabled = false; }
  }
  private async revoke(capIdB64u: string, label: string): Promise<void> {
    try {
      await this.handle.revoke(b64uDecode(capIdB64u));
      await this.book.remove(this.handle.roomIdB64u, capIdB64u);
      new Notice(`${label} revoked`);
      void this.renderPeople();
    } catch (e) { new Notice(`Could not revoke: ${(e as Error).message}`); }
  }
  private async renderPeople(): Promise<void> {
    const room = this.handle.roomIdB64u, peers = this.ctrl.peerViews(room), links = await this.book.list(room), el = this.listEl;
    el.empty();
    if (links.length) this.ctrl.markLinkRoom(room);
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
