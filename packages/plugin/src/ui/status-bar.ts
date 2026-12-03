// Status bar (SPEC 8): "Live", "Catching up", "Offline, saved locally", "Paused: needs you".
import { type App, MarkdownView, Modal } from "obsidian";
import type { Controller } from "../controller";
import type { ShareState } from "../api";
import { badgeEl } from "../shared/presence";
import { reasonActions, reasonLine } from "./reason";
import { safetyLabel } from "./safety-label";
import { copyFor, copyKey } from "../shared/copy";

export const STATUS_TEXT: Record<ShareState, string> = { live: "Live", "catching-up": "Catching up", offline: "Offline, saved locally", detached: "Paused: needs you" };
const RANK: ShareState[] = ["detached", "offline", "catching-up", "live"];

export class StatusBar {
  private room: string | null = null;
  /** what the bar shows: state, room and each peer's badge; a render that would show the same keeps the DOM (P2-4) */
  private shown: string | null = null;
  readonly el: HTMLElement; readonly ctrl: Controller; readonly app: App;
  constructor(el: HTMLElement, ctrl: Controller, app: App, onOpenShare: (room: string) => void) {
    this.el = el; this.ctrl = ctrl; this.app = app;
    el.addClass("obmp-statusbar");
    el.addEventListener("click", (e) => {
      const badge = (e.target as HTMLElement).closest<HTMLElement>(".obmp-badge");
      if (badge && this.room) {
        const cap = badge.dataset.cap ?? null, now = [...ctrl.views.values()].find((v) => v.room === this.room)?.binding.following;
        ctrl.follow(this.room, now === cap ? null : cap); return;
      }
      if (this.state() === "detached" && this.room) new ReasonModal(app, ctrl, this.room).open();
      else if (this.room) onOpenShare(this.room);
    });
    this.render();
  }

  private state(): ShareState | null {
    const shares = this.ctrl.host.settings.shares;
    if (!shares.length) return null;
    const file = this.app.workspace.getActiveViewOfType(MarkdownView)?.file;
    const rec = file ? this.ctrl.recordFor(file.path) : null;
    if (rec) { this.room = rec.room_id_b64u; return this.ctrl.engine ? this.ctrl.roomState(rec.room_id_b64u) : "catching-up"; }
    this.room = shares[0].room_id_b64u;
    if (!this.ctrl.engine) return null;
    let worst: ShareState = "live";
    for (const s of shares) { const st = this.ctrl.roomState(s.room_id_b64u); if (RANK.indexOf(st) < RANK.indexOf(worst)) { worst = st; this.room = s.room_id_b64u; } }
    return worst;
  }

  render(): void {
    const st = this.state();
    const peers = st && this.room ? this.ctrl.peerViews(this.room) : [];
    const key = JSON.stringify([st, this.room, peers.slice(0, 4).map((p) => [p.capIdB64u, p.name, p.initials, p.agent]), peers.length]);
    if (key === this.shown) return;
    this.shown = key;
    const el = this.el;
    el.empty();
    if (!st) { el.hide(); return; }
    el.show(); el.dataset.state = st; el.setAttribute("aria-label", STATUS_TEXT[st]);
    el.createSpan({ cls: "obmp-status-dot" });
    el.createSpan({ cls: "obmp-status-text", text: STATUS_TEXT[st] });
    if (!peers.length) return;
    const wrap = el.createSpan({ cls: "obmp-status-peers" });
    for (const p of peers.slice(0, 4)) wrap.appendChild(badgeEl(el.doc, p, "obmp-mini"));
    if (peers.length > 4) wrap.createSpan({ cls: "obmp-more", text: `+${peers.length - 4}` });
  }
}

export class ReasonModal extends Modal {
  readonly ctrl: Controller; readonly room: string;
  constructor(app: App, ctrl: Controller, room: string) { super(app); this.ctrl = ctrl; this.room = room; }
  override onOpen(): void {
    this.modalEl.addClass("obmp-reason-modal");
    this.titleEl.setText("Paused");
    this.contentEl.createEl("p", { text: reasonLine(this.ctrl.alerts, this.room) });
    const h = this.ctrl.handle(this.room);
    if (h) {
      const fp = this.contentEl.createDiv({ cls: "obmp-fingerprint" });
      fp.createDiv({ cls: "obmp-fp-label", text: safetyLabel(h.safetySeq()) });
      fp.createDiv({ cls: "obmp-fp-words", text: h.safetyFingerprint() });
    }
    const row = this.contentEl.createDiv({ cls: "modal-button-container" });
    for (const a of reasonActions(this.ctrl, this.room)) {
      const b = row.createEl("button", { text: a.label, cls: "mod-cta" });
      b.addEventListener("click", () => {
        b.disabled = true;
        void a.run().then(() => this.close(), (e: unknown) => { b.disabled = false; this.contentEl.createEl("p", { cls: "obmp-error", text: copyKey(e) === "UNKNOWN" ? "Rejoin failed." : copyFor(e) }); });
      });
    }
  }
  override onClose(): void { this.contentEl.empty(); }
}
