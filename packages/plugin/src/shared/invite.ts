// Live invite and share-link parsing shared by plugin and guest (SPEC 5.3 B21, 5.13).
// Only reads the public header fields (role, epoch, cap id); key bytes are never copied out.
import { b64uDecode, b64uEncode } from "./b64u";

export type InviteKind = "link" | "member" | "pin";
export interface InviteInfo {
  kind: InviteKind;
  role: number;
  epoch: number;
  roomIdB64u?: string;
  capIdB64u?: string;
  /** an edit link whose relay box is still sealed (B5: zero link seed): the first claim burns it */
  singleUse?: boolean;
}

const CERT = 223;

/** Extract the fragment payload ("v1.<b64u>", "p1.<...>" or "i1.<b64u>") from a link or invite string. */
export function invitePayload(invite: string): string {
  const s = invite.trim();
  const hash = s.indexOf("#");
  return hash >= 0 ? s.slice(hash + 1) : s;
}

export function parseInvite(invite: string): InviteInfo {
  const s = invite.trim();
  const payload = invitePayload(s);
  if (payload.startsWith("p1.")) return { kind: "pin", role: 0, epoch: 0 };
  let kind: InviteKind;
  let bytes: Uint8Array;
  if (payload.startsWith("v1.")) {
    kind = "link";
    bytes = b64uDecode(payload.slice(3));
  } else if (payload.startsWith("i1.")) {
    kind = "member";
    bytes = b64uDecode(payload.slice(3));
  } else {
    throw new Error("Not a share link");
  }
  const keyLen = kind === "link" ? 32 + 32 : 32; // K_epoch (+ link_seed)
  const chainAt = 1 + 4 + keyLen + 32;
  if (bytes.length < chainAt + 1 + CERT) throw new Error("Not a share link");
  const role = bytes[0];
  if (role < 1 || role > 4) throw new Error("Not a share link");
  const epoch = new DataView(bytes.buffer, bytes.byteOffset).getUint32(1);
  const chainLen = bytes[chainAt];
  if (chainLen < 1 || chainLen > 2 || bytes.length !== chainAt + 1 + chainLen * CERT) throw new Error("Not a share link");
  const leaf = bytes.subarray(chainAt + 1, chainAt + 1 + CERT);
  const info: InviteInfo = {
    kind,
    role,
    epoch,
    roomIdB64u: b64uEncode(leaf.subarray(1, 33)),
    capIdB64u: b64uEncode(leaf.subarray(33, 49)),
  };
  if (kind === "link" && role === 3) info.singleUse = bytes.subarray(1 + 4 + 32, 1 + 4 + 64).every((b) => b === 0);
  return info;
}
