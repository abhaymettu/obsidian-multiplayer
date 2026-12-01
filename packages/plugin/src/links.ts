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

export class LinkBook {
  constructor(readonly keys: () => KeyPort) {}

  async list(room: string): Promise<LinkEntry[]> {
    const v = await this.keys().get(`links-${room}`);
    if (!v) return [];
    try {
      return JSON.parse(dec.decode(v)) as LinkEntry[];
    } catch {
      return [];
    }
  }

  async get(room: string, role: 1 | 3): Promise<string | null> {
    const v = await this.keys().get(`link-${room}-${role}`);
    return v && v.length ? dec.decode(v) : null;
  }

  async add(room: string, role: 1 | 3, link: string): Promise<void> {
    const cap = parseInvite(link).capIdB64u!;
    await this.keys().set(`link-${room}-${role}`, enc.encode(link));
    const list = (await this.list(room)).filter((l) => l.role !== role);
    list.push({ capIdB64u: cap, role, created: Date.now() });
    await this.keys().set(`links-${room}`, enc.encode(JSON.stringify(list)));
  }

  async remove(room: string, capIdB64u: string): Promise<void> {
    const list = await this.list(room);
    const gone = list.filter((l) => l.capIdB64u === capIdB64u);
    for (const g of gone) await this.keys().set(`link-${room}-${g.role}`, new Uint8Array(0));
    await this.keys().set(`links-${room}`, enc.encode(JSON.stringify(list.filter((l) => l.capIdB64u !== capIdB64u))));
  }
}
