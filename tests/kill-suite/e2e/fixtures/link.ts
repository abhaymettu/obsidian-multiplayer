// Reads the 5.13 fragment of a share link: role u8 || epoch u32 || K_epoch 32 || link_seed 32 || admin_pub 32 || chain_len u8 || certs.
export interface LinkKey {
  role: number;
  epoch: number;
  kEpoch: Uint8Array;
  linkSeed: Uint8Array;
  capIdB64u: string;
  fragment: string;
}

export function parseLinkKey(link: string): LinkKey {
  const fragment = link.slice(link.indexOf("#") + 1);
  if (!fragment.startsWith("v1.")) throw new Error("not a v1 link");
  const b = Buffer.from(fragment.slice(3), "base64url");
  return {
    role: b[0],
    epoch: b.readUInt32BE(1),
    kEpoch: new Uint8Array(b.subarray(5, 37)),
    linkSeed: new Uint8Array(b.subarray(37, 69)),
    capIdB64u: Buffer.from(b.subarray(102 + 33, 102 + 49)).toString("base64url"),
    fragment,
  };
}
