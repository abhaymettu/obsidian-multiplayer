// Calm agent UI (UNIFIED-SPEC 4.5): Add agent form, agent rows, rollback picker, status-bar pill and popover.
// Every string comes from the 4.5 copy table. Nothing here renders before the share holds an agent.
import { type App, MarkdownView, Menu, Modal, Notice, Platform } from "obsidian";
import type { AgentMode, RollbackResult } from "@obsidian-mp/core";
import type { Controller } from "../controller";
import {
  NEW_AGENT_DEFAULTS,
  type AgentRowModel,
  CLIENTS,
  type Client,
  type ExpiryLabel,
  ROLE_LABEL,
  ROLLBACK_WINDOWS,
  STATUS_LINE,
  agentExpiryChoices,
  pillState,
  pillText,
  clientCommand,
  copyCommandFor,
  rollbackFromSeq,
  storeAgentKey,
  pickWithConfirm,
  rollbackCounts,
} from "../agents";
import { shapeSvg } from "../shared/presence";
import { spellBidi } from "../shared/shield";

const MODES: AgentMode[] = ["editor", "propose", "read"];

/** Copy a secret, then clear the clipboard after 60 s if it still holds it (4.2). */
export async function copySecret(text: string): Promise<void> {
  await navigator.clipboard.writeText(text);
  new Notice("Key copied. Clears in 60 s.");
  window.setTimeout(() => {
    void navigator.clipboard
      .readText()
      .then((now) => (now === text ? navigator.clipboard.writeText("") : undefined))
      .catch(() => undefined);
  }, 60_000);
}

const painters = new WeakMap<HTMLElement, (v: string) => void>();
/** onPick may return the value to show instead (a pick waiting on a confirmation) */
function segment<T extends string>(parent: HTMLElement, label: string, opts: readonly T[], value: T, onPick: (v: T) => T | void, text: (v: T) => string = (v) => v): HTMLElement {
  const row = parent.createDiv({ cls: "obmp-field" });
  const id = `obmp-${label.toLowerCase().replace(/\s+/g, "-")}`;
  row.createSpan({ cls: "obmp-field-label", text: label, attr: { id } });
  const seg = row.createDiv({ cls: "obmp-seg obmp-seg-sm", attr: { role: "radiogroup", "aria-labelledby": id } });
  const paint = (v: T) =>
    seg.querySelectorAll<HTMLElement>(".obmp-seg-opt").forEach((b) => {
      const on = b.dataset.v === v;
      b.setAttribute("aria-checked", String(on));
      b.toggleClass("is-active", on);
    });
  for (const o of opts) {
    const b = seg.createEl("button", { text: text(o), cls: "obmp-seg-opt", attr: { role: "radio", "data-v": o } });
    b.addEventListener("click", () => paint(onPick(o) ?? o));
  }
  paint(value);
  painters.set(seg, paint as (v: string) => void);
  return seg;
}

class ConfirmNever extends Modal {
  constructor(app: App, readonly done: (ok: boolean) => void) {
    super(app);
  }
  override onOpen(): void {
    this.modalEl.addClass("obmp-confirm");
    this.titleEl.setText("Never");
    const row = this.contentEl.createDiv({ cls: "obmp-confirm-row" });
    const keep = row.createEl("button", { text: "24h" });
    const ok = row.createEl("button", { text: "Never", cls: "mod-warning" });
    keep.addEventListener("click", () => this.finish(false));
    ok.addEventListener("click", () => this.finish(true));
  }
  private finish(v: boolean): void {
    this.done(v);
    this.close();
  }
  override onClose(): void {
    this.done(false); // Escape or the close button keeps the previous expiry (done applies once)
  }
}

/** Agent form (4.5): Name, Role, Expires, Runs on, Client, then Connect agent or Copy key / Copy command. */
export function renderAgentForm(el: HTMLElement, app: App, ctrl: Controller, room: string): void {
  el.empty();
  el.addClass("obmp-agent-form");
  const h = ctrl.handle(room);
  const exp = agentExpiryChoices(h, Date.now());
  if (!exp.initial) {
    el.createDiv({ cls: "obmp-person-sub", text: "Your own key expires within the hour. Renew it to add an agent." });
    return;
  }
  const st = { name: NEW_AGENT_DEFAULTS.name, mode: NEW_AGENT_DEFAULTS.mode, expiry: exp.initial, runsOn: "This computer" as "This computer" | "Elsewhere", client: "Claude Code" as Client };
  let minted: { key: string; command: string; alias: string; stored?: string } | null = null;

  const nameRow = el.createDiv({ cls: "obmp-field" });
  nameRow.createEl("label", { cls: "obmp-field-label", text: "Name", attr: { for: "obmp-agent-name" } });
  const name = nameRow.createEl("input", { type: "text", cls: "obmp-input", attr: { id: "obmp-agent-name", maxlength: "64", spellcheck: "false" } });
  name.value = st.name;
  name.addEventListener("input", () => {
    st.name = name.value;
    minted = null;
  });

  const status = createDiv();
  segment(el, "Role", MODES, st.mode, (v) => {
    st.mode = v;
    minted = null;
    status.setText(STATUS_LINE[v]);
  }, (v) => ROLE_LABEL[v]);
  const expSeg: HTMLElement = segment(el, "Expires", exp.presets, st.expiry, (v) => {
    const apply = (x: ExpiryLabel) => {
      st.expiry = x;
      minted = null;
      painters.get(expSeg)?.(x);
    };
    return pickWithConfirm(st.expiry, v, (x) => x === "Never", (done) => new ConfirmNever(app, done).open(), apply);
  });
  const connect = createEl("button", { text: "Connect agent", cls: "mod-cta obmp-connect" });
  segment(el, "Runs on", ["This computer", "Elsewhere"] as const, st.runsOn, (v) => {
    st.runsOn = v;
    connect.toggle(v === "This computer" && Platform.isDesktopApp);
  });
  const clientRow = el.createDiv({ cls: "obmp-field" });
  clientRow.createEl("label", { cls: "obmp-field-label", text: "Client", attr: { for: "obmp-agent-client" } });
  const sel = clientRow.createEl("select", { cls: "dropdown obmp-select", attr: { id: "obmp-agent-client" } });
  for (const c of CLIENTS) sel.createEl("option", { text: c, value: c });
  sel.addEventListener("change", () => (st.client = sel.value as Client));

  const actions = el.createDiv({ cls: "obmp-agent-actions" });
  actions.appendChild(connect);
  connect.toggle(Platform.isDesktopApp);
  const copyKey = actions.createEl("button", { text: "Copy key", cls: "obmp-copy-key" });
  const copyCmd = actions.createEl("button", { text: "Copy command", cls: "obmp-copy-cmd" });
  el.appendChild(status);
  status.addClass("obmp-agent-status");
  status.setText(STATUS_LINE[st.mode]);

  const mint = async () => {
    if (minted) return minted;
    const r = await ctrl.addAgent(room, st);
    minted = { key: r.key.key, command: r.command, alias: r.alias };
    return minted;
  };
  const run = async (btn: HTMLButtonElement, f: (m: NonNullable<typeof minted>) => Promise<void>) => {
    btn.disabled = true;
    try {
      await f(await mint());
      const was = btn.textContent;
      btn.setText("Copied");
      window.setTimeout(() => btn.setText(was ?? ""), 1600);
    } catch (e) {
      new Notice((e as Error).message);
    } finally {
      btn.disabled = false;
    }
  };
  copyKey.addEventListener("click", () => void run(copyKey, (m) => copySecret(m.key)));
  // built at click time: Client and Runs on can change after the key is minted
  copyCmd.addEventListener("click", () =>
    void run(copyCmd, (m) => navigator.clipboard.writeText(copyCommandFor(st.client, st.runsOn, m, Platform.isDesktopApp ? writeKeyFile : undefined))),
  );
  connect.addEventListener("click", () =>
    void run(connect, async (m) => {
      // the stored alias can differ from the slug (another share's key already holds it): the command follows the file
      m.stored ??= writeKeyFile(m.alias, m.key);
      await navigator.clipboard.writeText(clientCommand(st.client, m.stored, "This computer"));
    }),
  );
  window.setTimeout(() => name.focus(), 0);
}

/** Desktop only: $OBMP_HOME (default ~/.obmp)/agents/<alias>.key at 0600 in a 0700 dir (AINV-03); returns the alias stored */
function writeKeyFile(alias: string, key: string): string {
  const req = (window as unknown as { require?: (m: string) => unknown }).require;
  if (!req) throw new Error("Copy key instead");
  const os = req("os") as { homedir(): string };
  const path = req("path") as { join(...p: string[]): string };
  const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
  const home = env.OBMP_HOME || path.join(os.homedir(), ".obmp");
  return storeAgentKey(req("fs") as Parameters<typeof storeAgentKey>[0], path, home, alias, key);
}

function agentGlyph(r: Pick<AgentRowModel, "shape" | "name">): HTMLElement {
  const g = createSpan({ cls: `obmp-agent-glyph obmp-c${r.shape}` });
  g.appendChild(shapeSvg(document, r.shape, "obmp-shape"));
  return g;
}

/** One row per agent: `<shape> AI <name> · via <sponsor>` with the controls this device may use. */
export function renderAgentRows(el: HTMLElement, app: App, ctrl: Controller, room: string): void {
  const rows = ctrl.rows(room);
  for (const r of rows) {
    const row = el.createDiv({ cls: "obmp-person obmp-agent-row", attr: { "data-cap": r.capIdB64u, "data-scope": r.scope } });
    row.appendChild(agentGlyph(r));
    const meta = row.createDiv({ cls: "obmp-person-meta" });
    const line = meta.createDiv({ cls: "obmp-person-name" });
    line.createSpan({ cls: "obmp-ai-tag", text: "AI" });
    line.createSpan({ cls: "obmp-agent-name", text: spellBidi(r.name) });
    line.createSpan({ cls: "obmp-via", text: ` · via ${spellBidi(r.sponsorName)}` });
    meta.createDiv({ cls: "obmp-person-sub", text: r.sub });
    if (r.scope === "viewer") continue;
    const asOwner = r.scope === "owner";
    const ctl = row.createDiv({ cls: "obmp-agent-ctl" });
    const role = ctl.createEl("button", { cls: "obmp-role-btn", text: ROLE_LABEL[r.mode], attr: { "aria-haspopup": "menu" } });
    role.addEventListener("click", (e) => roleMenu(e, app, ctrl, room, r, asOwner));
    const pause = ctl.createEl("button", { text: r.paused ? "Resume" : "Pause", cls: "obmp-pause" });
    pause.addEventListener("click", () =>
      void ctrl
        .setAgentPaused(room, r.capIdB64u, !r.paused, asOwner)
        .then(() => (r.paused ? undefined : new Notice(`${spellBidi(r.name)} paused`)))
        .catch((err: Error) => new Notice(err.message)),
    );
    const rb = ctl.createEl("button", { text: "Rollback", cls: "obmp-rollback" });
    rb.addEventListener("click", () => new RollbackModal(app, ctrl, room, r).open());
    const rv = ctl.createEl("button", { text: "Revoke", cls: "obmp-revoke" });
    rv.addEventListener("click", () =>
      void ctrl
        .revokeAgent(room, r.capIdB64u, asOwner)
        .then(() => new Notice(`${spellBidi(r.name)} revoked`))
        .catch((err: Error) => new Notice(err.message)),
    );
  }
  if (rows.length && ctrl.handle(room)?.role === 4) {
    const all = el.createEl("button", { text: "Pause all agents", cls: "obmp-pause-all" });
    all.addEventListener("click", () => void pauseAllToast(ctrl, [room]));
  }
}

function roleMenu(e: MouseEvent, app: App, ctrl: Controller, room: string, r: AgentRowModel, asOwner: boolean): void {
  const m = new Menu();
  if (asOwner) m.addItem((i) => i.setTitle("Allow up to").setDisabled(true));
  for (const mode of MODES) {
    const needsKey = r.readOnlyKey && mode !== "read";
    m.addItem((i) =>
      i
        .setTitle(needsKey ? `${ROLE_LABEL[mode]} · New key needed` : ROLE_LABEL[mode])
        .setChecked(r.mode === mode)
        .onClick(() => {
          if (needsKey) return void remint(ctrl, room, r, mode, asOwner);
          void ctrl.setAgentMode(room, r.capIdB64u, mode, asOwner).catch((err: Error) => new Notice(err.message));
        }),
    );
  }
  m.showAtMouseEvent(e);
}

/** Read-only keys hold a role 1 cert: going up needs a new key, made in one click; the old one is retired. */
async function remint(ctrl: Controller, room: string, r: AgentRowModel, mode: AgentMode, asOwner: boolean): Promise<void> {
  try {
    const nk = await ctrl.addAgent(room, { name: r.name, mode, expiry: "24h", runsOn: "Elsewhere", client: "Claude Code" });
    await ctrl.revokeAgent(room, r.capIdB64u, asOwner);
    await copySecret(nk.key.key);
  } catch (e) {
    new Notice((e as Error).message);
  }
}

export async function pauseAllToast(ctrl: Controller, rooms: readonly string[]): Promise<void> {
  try {
    await Promise.all(rooms.map((room) => ctrl.pauseAll(room, true)));
  } catch (e) {
    new Notice((e as Error).message);
    return;
  }
  const frag = document.createDocumentFragment();
  const wrap = frag.createDiv({ cls: "obmp-toast" });
  wrap.createSpan({ text: "All agents paused." });
  const row = wrap.createDiv({ cls: "obmp-toast-row" });
  const revoke = row.createEl("button", { text: "Revoke all", cls: "mod-warning" });
  const resume = row.createEl("button", { text: "Resume" });
  const n = new Notice(frag, 10_000);
  revoke.addEventListener("click", () => {
    n.hide();
    void Promise.all(rooms.map((room) => ctrl.revokeAll(room))).catch((e: Error) => new Notice(e.message));
  });
  resume.addEventListener("click", () => {
    n.hide();
    void Promise.all(rooms.map((room) => ctrl.pauseAll(room, false))).catch((e: Error) => new Notice(e.message));
  });
}

/** Rollback picker (4.5, 3.7): window, preview of affected files, then orphans and taint. */
export class RollbackModal extends Modal {
  private win: (typeof ROLLBACK_WINDOWS)[number] = "Last 10 min";
  private customMin = 30;
  private revokeFirst = true;
  constructor(app: App, readonly ctrl: Controller, readonly room: string, readonly r: AgentRowModel) {
    super(app);
  }
  override onOpen(): void {
    this.modalEl.addClass("obmp-rollback-modal");
    this.titleEl.setText(`Rollback ${spellBidi(this.r.name)}`);
    this.render();
  }
  private ops() {
    return this.ctrl.opLog.get(this.r.capIdB64u) ?? [];
  }
  private render(): void {
    const c = this.contentEl;
    c.empty();
    const seg = segment(c, "Rollback", ROLLBACK_WINDOWS, this.win, (v) => {
      this.win = v;
      this.render();
    });
    seg.addClass("obmp-rollback-seg");
    if (this.win === "Custom") {
      const f = c.createDiv({ cls: "obmp-field" });
      f.createSpan({ cls: "obmp-field-label", text: "min" });
      const inp = f.createEl("input", { type: "number", cls: "obmp-input obmp-input-num", attr: { min: "1", max: "10080" } });
      inp.value = String(this.customMin);
      inp.addEventListener("change", () => {
        this.customMin = Math.max(1, Number(inp.value) || 30);
        this.render();
      });
    }
    const now = Date.now();
    const from = rollbackFromSeq(this.win, this.ops(), now, this.customMin);
    const files = [...new Set(this.ops().filter((o) => o.seq >= from).map((o) => o.path).filter((p): p is string => !!p))];
    const list = c.createDiv({ cls: "obmp-rollback-files" });
    if (this.win === "Since key created") list.createDiv({ cls: "obmp-person-sub", text: "Since key created" });
    for (const f of files.slice(0, 12)) list.createDiv({ cls: "obmp-rollback-file", text: spellBidi(f.replace(/^\//, "")) });
    if (files.length > 12) list.createDiv({ cls: "obmp-person-sub", text: `+${files.length - 12}` });
    const owner = this.r.scope === "owner";
    if (owner) {
      const t = c.createEl("label", { cls: "obmp-rollback-revoke" });
      const box = t.createEl("input", { type: "checkbox" });
      box.checked = this.revokeFirst;
      box.addEventListener("change", () => (this.revokeFirst = box.checked));
      t.appendText("Revoke first");
    }
    const out = c.createDiv({ cls: "obmp-rollback-out" });
    const go = c.createDiv({ cls: "obmp-confirm-row" }).createEl("button", { text: "Rollback", cls: "mod-warning" });
    go.disabled = from === Number.MAX_SAFE_INTEGER && this.win !== "Since key created";
    go.addEventListener("click", () => {
      go.disabled = true;
      void this.ctrl
        .rollback(this.room, this.r.capIdB64u, from, owner && this.revokeFirst)
        .then((res) => renderRollbackResult(out, res))
        .catch((e: Error) => new Notice(e.message))
        .finally(() => (go.disabled = false));
    });
  }
  override onClose(): void {
    this.contentEl.empty();
  }
}

/** 3.7 result: counts, then the orphan runs and tainted ops listed, then the eight product limits core reports */
function renderRollbackResult(out: HTMLElement, res: RollbackResult): void {
  out.empty();
  if (res.claimedBy) {
    out.createDiv({ text: "Running on another device" });
    return;
  }
  const head = out.createDiv({ cls: "obmp-rollback-counts" });
  for (const t of rollbackCounts(res)) head.createSpan({ text: t });
  const list = (label: string, rows: string[]) => {
    if (!rows.length) return;
    const d = out.createEl("details", { cls: "obmp-rollback-list" });
    d.createEl("summary", { text: label });
    for (const r of rows.slice(0, 50)) d.createDiv({ cls: "obmp-rollback-file", text: r });
    if (rows.length > 50) d.createDiv({ cls: "obmp-person-sub", text: `+${rows.length - 50}` });
  };
  const doc = (id: string) => id.slice(0, 8);
  list("Orphans", (res.orphans ?? []).map((o) => spellBidi("hunk" in o ? `${doc(o.docIdB64u)} ${o.hunk}` : `${doc(o.docIdB64u)} ${o.peer}:${o.counter} +${o.len}`)));
  list("Tainted", (res.tainted ?? []).map((t) => `${doc(t.docIdB64u)} ${t.peer}:${t.counter}`));
  list("Limits", res.limits);
}

/** Status-bar pill: `<n> agents · writing`, led by each agent's shape. Hidden until the first agent (D22). */
export class AgentPill {
  private pop: HTMLElement | null = null;
  private room: string | null = null;
  private last = "";
  constructor(readonly el: HTMLElement, readonly app: App, readonly ctrl: Controller) {
    el.addClass("obmp-agent-pill");
    el.setAttribute("role", "button");
    el.hide();
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      if (this.pop) this.close();
      else this.open();
    });
  }
  private currentRoom(): string | null {
    const file = this.app.workspace.getActiveViewOfType(MarkdownView)?.file;
    const rec = file ? this.ctrl.recordFor(file.path) : null;
    if (rec) return rec.room_id_b64u;
    return this.ctrl.host.settings.shares.find((s) => this.ctrl.agentCount(s.room_id_b64u) > 0)?.room_id_b64u ?? null;
  }
  render(): void {
    const room = (this.room = this.currentRoom());
    const n = room ? this.ctrl.agentCount(room) : 0;
    const state = room && n ? pillState(this.ctrl.policy(room), this.ctrl.lastOpAt, Date.now()) : null;
    if (!room || !state) {
      if (this.last !== "") this.el.empty();
      this.last = "";
      this.el.hide();
      this.close();
      return;
    }
    const rows = this.ctrl.rows(room);
    const key = `${state}|${rows.map((r) => r.shape).join(",")}`;
    this.el.show();
    this.el.dataset.state = state;
    this.el.setAttribute("aria-label", pillText(n, state));
    if (key !== this.last) {
      this.last = key;
      this.el.empty();
      const glyphs = this.el.createSpan({ cls: "obmp-pill-glyphs" });
      for (const r of rows.slice(0, 3)) glyphs.appendChild(agentGlyph(r));
      this.el.createSpan({ cls: "obmp-pill-text", text: pillText(n, state) });
    }
    if (this.pop) this.fill();
  }
  private open(): void {
    if (!this.room) return;
    const pop = (this.pop = document.body.createDiv({ cls: "obmp-agent-popover", attr: { role: "dialog", "aria-label": "Agents" } }));
    this.fill();
    const r = this.el.getBoundingClientRect();
    const w = Math.min(420, window.innerWidth - 16);
    pop.style.width = `${w}px`;
    pop.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w))}px`;
    pop.style.bottom = `${window.innerHeight - r.top + 6}px`;
    const off = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !pop.contains(e.target as Node) && !(e.target as HTMLElement).closest?.(".menu, .modal-container")) this.close();
    };
    window.setTimeout(() => {
      document.addEventListener("pointerdown", off, true);
      document.addEventListener("keydown", off, true);
    }, 0);
    this.offs = () => {
      document.removeEventListener("pointerdown", off, true);
      document.removeEventListener("keydown", off, true);
    };
  }
  private offs: (() => void) | null = null;
  private popKey = "";
  private fill(): void {
    if (!this.pop || !this.room) return;
    const key = `${this.room}|${this.ctrl.handle(this.room)?.role}|${JSON.stringify(this.ctrl.rows(this.room))}`;
    if (key === this.popKey) return;
    this.popKey = key;
    // never yank focus: a re-render (Pause just clicked, a policy change) puts it back on the same control of the same row
    const act = document.activeElement as HTMLElement | null;
    const held = act && act !== this.pop && this.pop.contains(act) ? act : null;
    const cap = held?.closest<HTMLElement>("[data-cap]")?.dataset.cap;
    const ctl = held ? [...held.classList].find((c) => c.startsWith("obmp-")) : undefined;
    this.pop.empty();
    this.pop.createDiv({ cls: "obmp-pop-title", text: "Agents" });
    renderAgentRows(this.pop.createDiv({ cls: "obmp-people" }), this.app, this.ctrl, this.room);
    if (!held) return;
    const row = cap ? [...this.pop.querySelectorAll<HTMLElement>("[data-cap]")].find((e) => e.dataset.cap === cap) : null;
    (ctl ? (row ?? this.pop).querySelector<HTMLElement>(`.${ctl}`) : null)?.focus();
  }
  close(): void {
    this.offs?.();
    this.offs = null;
    this.pop?.remove();
    this.pop = null;
    this.popKey = "";
  }
}
