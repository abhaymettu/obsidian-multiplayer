// Links this device made, kept in KeyPort (they carry K_epoch and link_seed): never data.json (FM-09, K1).
import type { KeyPort } from "./api";
import { parseInvite } from "./shared/invite";

export interface LinkEntry {
  capIdB64u: string;
  role: 1 | 3;
  created: number;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

// PKT-2: every link expires 24 h after minting, and an Edit link is single-use (its box burns on the first join).
const TTL = 24 * 3600_000, REUSE = 23 * 3600_000;

export class LinkBook {
  readonly keys: () => KeyPort; readonly now: () => number; readonly capOf: (link: string) => string;
  constructor(keys: () => KeyPort, now = () => Date.now(), capOf = (l: string) => parseInvite(l).capIdB64u!) { this.keys = keys; this.now = now; this.capOf = capOf; }

  /** links not yet expired, each with a Revoke row */
  async list(room: string): Promise<LinkEntry[]> {
    const v = await this.keys().get(`links-${room}`);
    if (!v) return [];
    try {
      return (JSON.parse(dec.decode(v)) as LinkEntry[]).filter((l) => this.now() - l.created < TTL);
    } catch {
      return [];
    }
  }

  /** a View link to copy again while it has an hour left; an Edit link is never reused */
  async get(room: string, role: 1 | 3): Promise<string | null> {
    const last = role === 1 ? (await this.list(room)).filter((l) => l.role === 1).at(-1) : undefined;
    if (!last || this.now() - last.created >= REUSE) return null;
    const v = await this.keys().get(`link-${room}-${role}`);
    return v && v.length ? dec.decode(v) : null;
  }

  async add(room: string, role: 1 | 3, link: string): Promise<void> {
    if (role === 1) await this.keys().set(`link-${room}-${role}`, enc.encode(link));
    const list = await this.list(room);
    list.push({ capIdB64u: this.capOf(link), role, created: this.now() });
    await this.keys().set(`links-${room}`, enc.encode(JSON.stringify(list)));
  }

  async remove(room: string, capIdB64u: string): Promise<void> {
    const list = await this.list(room);
    const gone = list.filter((l) => l.capIdB64u === capIdB64u);
    for (const g of gone) await this.keys().set(`link-${room}-${g.role}`, new Uint8Array(0));
    await this.keys().set(`links-${room}`, enc.encode(JSON.stringify(list.filter((l) => l.capIdB64u !== capIdB64u))));
  }
}
