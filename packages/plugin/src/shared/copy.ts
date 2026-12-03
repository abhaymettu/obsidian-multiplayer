/** One code-to-words table for the plugin and the Web Guest. A person never sees a raw code, an HTTP status or a
 *  stack: every failure a join, a share or a live room can raise maps to one short line here. */

export type CopyKey =
  | "ERR_LINK_SPENT" | "ERR_LINK_INCOMPLETE" | "ERR_LINK_EXPIRED" | "KEY_REJECTED" | "REVOKED"
  | "ROOM_NOT_FOUND" | "UNSUPPORTED_VERSION" | "QUOTA_EXCEEDED" | "NETWORK" | "ROOT_OVERLAP"
  | "ENGINE_FAILED" | "FILE_DELETED" | "OPEN_FAILED" | "UNKNOWN";

export const COPY: Readonly<Record<CopyKey, string>> = {
  ERR_LINK_SPENT: "This link was already used. Ask for a new one.",
  ERR_LINK_INCOMPLETE: "This link is incomplete. Open it again from the message it came in.",
  ERR_LINK_EXPIRED: "This link expired. Ask for a new one.",
  KEY_REJECTED: "This link expired. Ask for a new one.",
  REVOKED: "Access removed.",
  ROOM_NOT_FOUND: "This share no longer exists.",
  UNSUPPORTED_VERSION: "Update Obsidian Multiplayer to keep syncing.",
  QUOTA_EXCEEDED: "This share is full.",
  NETWORK: "Can't reach the server. Retrying.",
  ROOT_OVERLAP: "Already shared inside this folder. Pick another folder.",
  ENGINE_FAILED: "Sync stopped. Reload Obsidian Multiplayer.",
  FILE_DELETED: "Deleted.",
  OPEN_FAILED: "Could not open this file.",
  UNKNOWN: "Could not open this link.",
};

/** Map an error, an alert code or an HTTP status to its words. Unknown input maps to UNKNOWN, never to its own text. */
export function copyFor(e: unknown): string {
  return COPY[copyKey(e)];
}

export function copyKey(e: unknown): CopyKey {
  const code = typeof e === "string" ? e : codeOf(e);
  if (code !== null && code in COPY) return code as CopyKey;
  const msg = typeof e === "string" ? e : e instanceof Error ? e.message : "";
  const prefix = /^([A-Z_]+): /.exec(msg)?.[1];   // engine errors cross the Worker as "CODE: detail"
  if (prefix && prefix in COPY) return prefix as CopyKey;
  if (/^ERR_LINK_SPENT|box claim status 404/.test(msg)) return "ERR_LINK_SPENT";
  if (/ROOM_NOT_FOUND|status 404/.test(msg)) return "ROOM_NOT_FOUND";
  if (e instanceof TypeError || /network|fetch|Failed to fetch|NetworkError|ECONN|timed? ?out/i.test(msg)) return "NETWORK";
  return "UNKNOWN";
}

function codeOf(e: unknown): string | null {
  if (e && typeof e === "object" && "code" in e && typeof e.code === "string") return e.code;
  return null;
}
