// Node peers for the e2e suite: real @obsidian-mp/core engines (hosts, humans, agents) on the relay,
// with in-memory key/store ports and a text-only EditorPort.
import { createEngine } from "@obsidian-mp/core";
import type { BoundDoc, DiskPort, EditorPort, Engine, EngineEvent, EngineOptions, KeyPort, ShareHandle, TextDelta } from "@obsidian-mp/core";
import { randomFillSync } from "node:crypto";
import { memoryKeyPort, memoryStorePort, wsBase } from "../../../../packages/plugin/src/shared/net";
import { fetchTransport } from "../../../../packages/web-guest/src/http";
// the guest transport calls window.fetch; under Node the global object stands in
(globalThis as { window?: unknown }).window ??= globalThis;

export interface PeerOpts {
  name: string;
  relay: string;
  agent?: string;
  initials?: string;
  /** replaces RandomPort.fill (KILL-11 fixture) */
  fill?: (b: Uint8Array) => void;
  /** device keys preset (a member joining by invite holds its own device:sign / device:kx) */
  keys?: KeyPort;
  /** a vault on disk (folder shares whose files are written, renamed or deleted outside the editor) */
  disk?: DiskPort;
}

export class TextEditor implements EditorPort {
  docId = new Uint8Array(16);
  doc = "";
  bound: BoundDoc | null = null;
  applyRemote(changes: TextDelta[]): void {
    this.doc = apply(this.doc, changes);
  }
  text(): string {
    return this.doc;
  }
  /** local typing: one delta at a time, as a CM6 transaction would report it */
  edit(from: number, to: number, insert: string): void {
    const d = [{ from, to, insert }];
    this.doc = apply(this.doc, d);
    this.bound?.local(d);
  }
  type(pos: number, s: string): void {
    for (let i = 0; i < s.length; i++) this.edit(pos + i, pos + i, s[i]);
  }
  /** backward typing: each char inserted before the previous one at the same offset (KILL-12 Fugue) */
  typeBackward(pos: number, s: string): void {
    for (let i = s.length - 1; i >= 0; i--) this.edit(pos, pos, s[i]);
  }
  presence(anchor: number, head = anchor): void {
    this.bound?.presence({ anchor, head });
  }
}

export function apply(text: string, d: TextDelta[]): string {
  for (const c of [...d].sort((a, b) => b.from - a.from)) text = text.slice(0, c.from) + c.insert + text.slice(c.to);
  return text;
}

export class NodePeer {
  engine: Engine;
  events: EngineEvent[] = [];
  store = memoryStorePort();
  constructor(readonly o: PeerOpts) {
    const opts: EngineOptions = {
      transport: fetchTransport(),
      disk: o.disk,
      keys: o.keys ?? memoryKeyPort(),
      store: this.store,
      clock: { now: () => Date.now(), setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout) },
      random: { fill: (b) => (o.fill ? o.fill(b) : void randomFillSync(b)) },
      platform: "node",
      relayUrl: wsBase(o.relay),
      deviceName: o.name,
      agent: o.agent,
      initials: o.initials,
    };
    this.engine = createEngine(opts);
    for (const ev of ["status", "presence", "alert"] as const) this.engine.on(ev, (x) => this.events.push(x));
  }

  share(room: string): ShareHandle {
    const h = this.engine.shares().find((s) => s.roomIdB64u === room);
    if (!h) throw new Error("no share " + room);
    return h;
  }

  async bindText(h: ShareHandle, path: string): Promise<TextEditor> {
    const ed = new TextEditor();
    ed.bound = await h.bind(path, ed);
    return ed;
  }

  lastStatus(room: string): Extract<EngineEvent, { type: "status" }> | undefined {
    return [...this.events].reverse().find((e): e is Extract<EngineEvent, { type: "status" }> => e.type === "status" && e.roomIdB64u === room);
  }

  async waitFor(pred: () => boolean, ms = 10_000, what = "condition"): Promise<void> {
    const end = Date.now() + ms;
    while (!pred()) {
      if (Date.now() > end) {
        const recent = this.events.filter((e) => e.type !== "presence").slice(-6);
        throw new Error(`timeout waiting for ${what} (${this.o.name}); last events: ${JSON.stringify(recent, (_k, v) => (typeof v === "bigint" ? String(v) : v))}`);
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  async close(): Promise<void> {
    await this.engine.dispose();
  }
}
