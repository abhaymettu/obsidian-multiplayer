// Collaborators for scenes: real @obsidian-mp/core engines that mount a WRITE link, bind the note and
// park a caret (or selection) after a given phrase. Each one's link is drawn until its cap_id has the
// wanted presence index (E7.3), so a scene shows distinct colours and shapes.
import { NodePeer, type TextEditor } from "./peer";
import { parseLinkKey } from "./link";
import { presenceIndex } from "./peers";

export interface CastMember {
  name: string;
  initials: string;
  agent: boolean;
  /** presence index 0..7 (colour and shape) */
  idx: number;
  /** text the caret sits after; sel < 0 selects that many chars before it */
  at: string;
  sel: number;
}

export interface Cast {
  peers: Array<{ peer: NodePeer; ed: TextEditor; c: CastMember }>;
  place(): void;
  close(): Promise<void>;
}

export async function linkWithIndex(make: () => Promise<string>, idx: number): Promise<string> {
  for (let i = 0; i < 400; i++) {
    const link = await make();
    if (presenceIndex(Buffer.from(parseLinkKey(link).capIdB64u, "base64url")) === idx) return link;
  }
  throw new Error(`no link with presence index ${idx} in 400 draws`);
}

export async function joinCast(relayWs: string, cast: CastMember[], makeWriteLink: () => Promise<string>, mustContain: string): Promise<Cast> {
  const peers: Cast["peers"] = [];
  for (const c of cast) {
    const link = await linkWithIndex(makeWriteLink, c.idx);
    const peer = new NodePeer({ name: c.name, initials: c.initials, agent: c.agent ? c.name : undefined, relay: relayWs });
    const h = await peer.engine.mountShare(link, "");
    await peer.waitFor(() => h.files().length > 0, 20_000, `${c.name} files`);
    const ed = await peer.bindText(h, h.files()[0]);
    await peer.waitFor(() => ed.text().includes(mustContain), 20_000, `${c.name} text`);
    peers.push({ peer, ed, c });
  }
  const place = () => {
    for (const { ed, c } of peers) {
      const t = ed.text();
      const i = t.indexOf(c.at);
      const head = i < 0 ? 0 : i + c.at.length;
      ed.presence(head + c.sel, head);
    }
  };
  place();
  return {
    peers,
    place,
    async close() {
      for (const p of peers) await p.peer.close().catch(() => undefined);
    },
  };
}
