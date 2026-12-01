// Collaborator identities for scenes and assertions. presenceIndex mirrors E7.3 exactly:
// color_idx = shape = first byte of SHA256(cap_id) mod 8.
import { createHash, randomBytes } from "node:crypto";

export const SHAPES = ["circle", "square", "triangle", "diamond", "pentagon", "hexagon", "star", "cross"];

export function b64u(b: Uint8Array): string {
  return Buffer.from(b).toString("base64url");
}

export function presenceIndex(capId: Uint8Array): number {
  return createHash("sha256").update(capId).digest()[0] % 8;
}

/** A random 16-byte cap id whose presence index is `idx`. */
export function capForIndex(idx: number): string {
  for (;;) {
    const c = randomBytes(16);
    if (presenceIndex(c) === idx) return b64u(c);
  }
}

export const NOTE = `# Launch plan

The v0.1 demo: one note, two people, one agent, live.

## This week

- [x] Relay on hearth
- [ ] Share a folder from Obsidian
- [ ] Guest link opens in any browser
- [ ] Twenty agents, no dropped frames

## Owners

| Area | Owner | Status |
| --- | --- | --- |
| Relay | Ben | Live |
| Plugin | Abhay | Review |
| Guest | Cleo | Draft |

> [!note] Keys stay in the link
> The fragment never reaches a server.

## Notes

Presence pairs each colour with a shape and a name, so nobody depends on colour alone.
Undo only touches your own edits.
`;
