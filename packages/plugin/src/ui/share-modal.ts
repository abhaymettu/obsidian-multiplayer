// Share modal: link access, people, agents and links present, safety words, Add agent, revoke and rotate. Short copy.
import { type App, Modal, Notice, setIcon } from "obsidian";
import type { AgentMode } from "@obsidian-mp/core";
import type { Controller } from "../controller";
import type { ShareHandle } from "../api";
import { b64uDecode } from "../shared/b64u";
import { type PeerView, avatarEl } from "../shared/presence";
import { spellBidi } from "../shared/shield";
import { roleLabel } from "../shared/roles";
import { LinkBook, endsIn } from "../links";
import { safetyLabel } from "./safety-label";

/** Agent roles in form order (README "Signed roles"), each with its status line. */
const AGENT_MODES: ReadonlyArray<[AgentMode, string]> = [["editor", "Edits land live. Revoke any time."], ["propose", "Suggests edits. You accept them."], ["read", "Reads only."]];

/** The agent's alias: the name in lower case, [a-z0-9-] only, at most 32, not one the share already holds. */
export function agentSlug(name: string, taken: string[]): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "agent";
  for (let i = 1; ; i++) { const s = i === 1 ? base : `${base.slice(0, 31 - String(i).length)}-${i}`; if (!taken.includes(s)) return s; }
}
const checked = (b: HTMLElement, on: boolean) => { b.setAttribute("aria-checked", String(on)); b.toggleClass("is-active", on); };

export class ShareModal extends Modal {
  private role: 1 | 3 = 1;
  private unsub: (() => void) | null = null;
  private listEl!: HTMLElement;
  private agentEl!: HTMLElement;
  private safetyEl!: HTMLElement;
  private statusEl!: HTMLElement;
  private seg!: HTMLElement;
  readonly ctrl: Controller; readonly handle: ShareHandle; readonly book: LinkBook;
  constructor(app: App, ctrl: Controller, handle: ShareHandle, book: LinkBook) { super(app); this.ctrl = ctrl; this.handle = handle; this.book = book; }

  override onOpen(): void {
    this.modalEl.addClass("obmp-share-modal");
    this.titleEl.setText("Share live");
    const c = this.contentEl;
    c.empty();
    const seg = (this.seg = c.createDiv({ cls: "obmp-seg", attr: { role: "radiogroup", "aria-label": "Link access" } }));
    seg.createDiv({ cls: "obmp-seg-thumb" });
    for (const [role, label] of [[1, "Can view"], [3, "Can edit"]] as const) seg.createEl("button", { text: label, cls: "obmp-seg-opt", attr: { role: "radio", "data-role": String(role) } }).addEventListener("click", () => this.setRole(role));
    const copy = c.createEl("button", { cls: "mod-cta obmp-copy" });
    setIcon(copy.createSpan({ cls: "obmp-copy-icon" }), "link");
    copy.createSpan({ text: "Copy link" });
    copy.addEventListener("click", () => void this.copy(copy));
    this.statusEl = c.createDiv({ cls: "obmp-share-status" });
    this.listEl = c.createDiv({ cls: "obmp-people" });
    this.agentEl = c.createDiv({ cls: "obmp-agent-add" });
    if (this.handle.role >= 3) this.agentEl.createEl("button", { text: "Add agent", cls: "obmp-add-agent" }).addEventListener("click", () => this.agentForm());
    this.safetyEl = c.createDiv({ cls: "obmp-fingerprint" });
    const foot = c.createDiv({ cls: "obmp-share-foot" }), rot = foot.createEl("button", { text: "Rotate keys", cls: "obmp-rotate" });
    rot.addEventListener("click", () => void this.rotate(rot));
    const sh = foot.createEl("label", { cls: "obmp-shield-toggle" }), box = sh.createEl("input", { type: "checkbox" });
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
    this.seg.querySelectorAll<HTMLElement>(".obmp-seg-opt").forEach((b) => checked(b, b.dataset.role === String(role)));
    this.statusEl.setText(role === 1 ? "Anyone with the link can view" : "Anyone with the link can edit");
  }
  private async copy(btn: HTMLButtonElement): Promise<void> {
    btn.disabled = true;
    try {
      await navigator.clipboard.writeText(await this.book.linkFor(this.handle, this.role, this.ctrl.host.settings.shareOrigin));
      this.ctrl.markLinkRoom(this.handle.roomIdB64u); new Notice("Link copied"); void this.renderPeople();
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
      // an agent leaves the policy too, or its row stays after the key is dead
      if (this.ctrl.policy(this.handle.roomIdB64u).agents.some((a) => a.capIdB64u === capIdB64u)) await this.handle.setPolicy({ agent: capIdB64u, sponsor: { state: "removed" } });
      await this.handle.revoke(b64uDecode(capIdB64u)); await this.book.remove(this.handle.roomIdB64u, capIdB64u); new Notice(`${label} revoked`); void this.renderPeople(); }
    catch (e) { new Notice(`Could not revoke: ${(e as Error).message}`); }
  }

  /** README "Add agent": the form mints one key (copied, cleared in 60 s) and copies the command that stores it. */
  private agentForm(): void {
    const el = this.agentEl;
    el.empty(); el.addClass("is-open");
    const name = el.createEl("input", { type: "text", cls: "obmp-agent-name", attr: { "aria-label": "Name", placeholder: "Name" } });
    name.value = "Claude";
    const seg = el.createDiv({ cls: "obmp-seg obmp-seg-3", attr: { role: "radiogroup", "aria-label": "Role" } });
    seg.createDiv({ cls: "obmp-seg-thumb" });
    const line = el.createDiv({ cls: "obmp-share-status" });
    let pick = 0, key = "", slug = "";
    const set = (i: number) => {
      pick = i; seg.dataset.idx = String(i); line.setText(AGENT_MODES[i][1]); opts.forEach((b, j) => checked(b, i === j));
    };
    const opts = AGENT_MODES.map(([m], i) => seg.createEl("button", { text: roleLabel(m), cls: "obmp-seg-opt", attr: { role: "radio" } }));
    opts.forEach((b, i) => b.addEventListener("click", () => set(i)));
    set(0);
    const row = el.createDiv({ cls: "obmp-agent-actions" });
    const keyBtn = row.createEl("button", { text: "Copy key", cls: "mod-cta" });
    const fix = () => (slug ||= agentSlug(name.value.trim() || "Claude", this.ctrl.policy(this.handle.roomIdB64u).agents.map((a) => a.slug)));
    keyBtn.addEventListener("click", () => void (async () => {
      keyBtn.disabled = true;
      try {
        const m = AGENT_MODES[pick][0];
        key ||= (await this.handle.makeAgentKey({ name: name.value.trim() || "Claude", slug: fix(), role: m === "read" ? 1 : 3, mode: m, expiresInS: 86400, origin: this.ctrl.host.settings.shareOrigin })).key;
        name.disabled = true; opts.forEach((b) => (b.disabled = true));
        await navigator.clipboard.writeText(key);
        const k = key;
        window.setTimeout(() => void navigator.clipboard.readText().then((t) => (t === k ? navigator.clipboard.writeText("") : undefined)).catch(() => undefined), 60_000);
        new Notice("Key copied. Clears in 60 s.");
        void this.renderPeople();
      } catch (e) { new Notice(`Could not add agent: ${(e as Error).message}`); }
      finally { keyBtn.disabled = false; }
    })());
    row.createEl("button", { text: "Copy command" }).addEventListener("click", () => void navigator.clipboard.writeText(`obmp-agent add ${fix()} --stdin`).then(() => new Notice("Copied"), () => undefined));
    window.setTimeout(() => name.focus(), 0);
  }

  private async renderPeople(): Promise<void> {
    // README "Safety words": six words over the relay's history, with the edit number they were read at
    const words = this.handle.safetyFingerprint();
    this.safetyEl.empty(); this.safetyEl.toggleClass("is-empty", !words);
    if (words) { this.safetyEl.createDiv({ cls: "obmp-fp-label", text: safetyLabel(this.handle.safetySeq()) }); this.safetyEl.createDiv({ cls: "obmp-fp-words", text: words }); }
    const room = this.handle.roomIdB64u, peers = this.ctrl.peerViews(room), links = await this.book.list(room, this.handle.renewedCaps?.()), el = this.listEl;
    el.empty();
    if (links.length) this.ctrl.markLinkRoom(room);
    const agents = this.ctrl.policy(room).agents;
    const row = (cls: string, lead: PeerView | string, name: string, sub: string, cap: string) => {
      const r = el.createDiv({ cls: `obmp-person ${cls}` });
      if (typeof lead === "string") setIcon(r.createSpan({ cls: "obmp-link-icon" }), lead); else r.appendChild(avatarEl(r.doc, lead));
      const meta = r.createDiv({ cls: "obmp-person-meta" });
      meta.createDiv({ cls: "obmp-person-name", text: name });
      meta.createDiv({ cls: "obmp-person-sub", text: sub });
      if (this.handle.role === 4) r.createEl("button", { text: "Revoke", cls: "obmp-revoke", attr: { "aria-label": `Revoke ${name}` } }).addEventListener("click", () => void this.revoke(cap, name));
    };
    for (const p of peers.filter((x) => !agents.some((a) => a.capIdB64u === x.capIdB64u))) row("", p, spellBidi(p.name || "Guest"), p.agent ? "Agent" : p.path ? spellBidi(p.path) : "Here now", p.capIdB64u);
    for (const a of agents.filter((x) => x.effective.state !== "removed")) row("obmp-agent-row", "bot", spellBidi(a.name), roleLabel(a.effective.mode) + (a.effective.state === "paused" ? " · Paused" : ""), a.capIdB64u);
    for (const l of links) row("obmp-link-row", l.role === 3 ? "pencil" : "eye", `${roleLabel(l.role)} link`, endsIn(l.created, this.book.now()), l.capIdB64u);
  }
}
