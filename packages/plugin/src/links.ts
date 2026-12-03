// Links this device made, kept in KeyPort (they carry K_epoch and link_seed): never data.json (FM-09, K1).
import type { KeyPort, ShareHandle } from "./api";
import { SHARE_ORIGIN } from "@obsidian-mp/core/origin";
import { parseInvite } from "./shared/invite";

export interface LinkEntry { capIdB64u: string; role: 1 | 3; created: number }
const enc = new TextEncoder(), dec = new TextDecoder();

// PKT-2: every link expires 24 h after minting, and an Edit link is single-use (its box burns on the first join).
// P0-5: a View link is copied again only in its first 12 h, so whoever gets it has at least 12 h. A claimed Edit
// link's access is renewed by the ADMIN device (engine renewLinks), so it outlives the 24 h.
const TTL = 24 * 3600_000, REUSE = 12 * 3600_000;

/** The Share links setting as an origin: an http(s) URL's scheme, host and port; anything else is the default. */
export function shareOrigin(v: string): string {
  try { const u = new URL(v.trim()); return /^https?:$/.test(u.protocol) ? u.origin : SHARE_ORIGIN; } catch { return SHARE_ORIGIN; }
}
/** Time left on a link, for its row: "Ends in 5 h", "Ends in 40 min". */
export function endsIn(created: number, now: number): string {
  if (now - created >= TTL) return "Renewed";   // a claimed Edit link past its first 24 h
  const left = created + TTL - now;
  return left >= 3600_000 ? `Ends in ${Math.floor(left / 3600_000)} h` : `Ends in ${Math.max(1, Math.ceil(left / 60_000))} min`;
}

export class LinkBook {
  readonly keys: () => KeyPort; readonly now: () => number; readonly capOf: (link: string) => string;
  constructor(keys: () => KeyPort, now = () => Date.now(), capOf = (l: string) => parseInvite(l).capIdB64u!) { this.keys = keys; this.now = now; this.capOf = capOf; }

  /** links not yet expired, each with a Revoke row; `renewed` caps (claimed Edit links the ADMIN renews) stay listed */
  async list(room: string, renewed: readonly string[] = []): Promise<LinkEntry[]> {
    return (await this.kept(room)).filter((l) => this.now() - l.created < TTL || renewed.includes(l.capIdB64u));
  }
  /** stored entries: View links until they expire, Edit links until revoked (a claimed one is renewed) */
  private async kept(room: string): Promise<LinkEntry[]> {
    const v = await this.keys().get(`links-${room}`);
    if (!v) return [];
    try { return (JSON.parse(dec.decode(v)) as LinkEntry[]).filter((l) => l.role === 3 || this.now() - l.created < TTL); } catch { return []; }
  }

  /** a View link to copy again in its first 12 h while it sits on `origin`; an Edit link is never reused */
  async get(room: string, role: 1 | 3, origin = SHARE_ORIGIN): Promise<string | null> {
    const last = role === 1 ? (await this.list(room)).filter((l) => l.role === 1).at(-1) : undefined;
    if (!last || this.now() - last.created >= REUSE) return null;
    const v = await this.keys().get(`link-${room}-${role}`), link = v && v.length ? dec.decode(v) : null;
    return link?.startsWith(`${origin}/r/`) ? link : null;
  }
  /** the link Copy link hands out: a reusable View link, else a fresh one minted on `origin` and kept */
  async linkFor(h: Pick<ShareHandle, "roomIdB64u" | "makeLink">, role: 1 | 3, origin: string): Promise<string> {
    const hit = await this.get(h.roomIdB64u, role, origin);
    if (hit) return hit;
    const link = await h.makeLink(role, origin);
    await this.add(h.roomIdB64u, role, link);
    return link;
  }

  async add(room: string, role: 1 | 3, link: string): Promise<void> {
    if (role === 1) await this.keys().set(`link-${room}-${role}`, enc.encode(link));
    const list = await this.kept(room);
    list.push({ capIdB64u: this.capOf(link), role, created: this.now() });
    await this.keys().set(`links-${room}`, enc.encode(JSON.stringify(list)));
  }

  async remove(room: string, capIdB64u: string): Promise<void> {
    const list = await this.kept(room);
    const gone = list.filter((l) => l.capIdB64u === capIdB64u);
    for (const g of gone) await this.keys().set(`link-${room}-${g.role}`, new Uint8Array(0));
    await this.keys().set(`links-${room}`, enc.encode(JSON.stringify(list.filter((l) => l.capIdB64u !== capIdB64u))));
  }
}
