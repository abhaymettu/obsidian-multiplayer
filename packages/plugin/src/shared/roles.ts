// The one place a role becomes words (README "Signed roles": Editor, Propose, Read-only; the ADMIN is the Owner). Wire
// roles (1 READ, 2 COMMENT, 3 WRITE, 4 ADMIN) and agent modes ("editor" | "propose" | "read") never reach the screen.
const WORDS: Readonly<Record<string, string>> = { 1: "Read-only", 2: "Propose", 3: "Editor", 4: "Owner", read: "Read-only", propose: "Propose", editor: "Editor" };
export const roleLabel = (r: number | string): string => WORDS[String(r)] ?? "Read-only";
