// Design-gate check of b77a735 (C38): DEFAULT_IGNORES lists id_rsa* and id_ed25519*, but the matcher took only the bare
// names, so a suffixed key outside .ssh/ (id_ed25519_work, id_rsa_github) reached agents.
import { describe, expect, it } from "vitest";
import { ignoredByDefault } from "../src/doc/ignore.js";

describe("ignoredByDefault: suffixed SSH keys", () => {
  it("hides every id_<type>* name, as DEFAULT_IGNORES lists", () => {
    for (const p of ["id_ed25519_work", "keys/id_rsa_github", "id_rsa.old", "ID_ECDSA-backup.pub", "id_dsa", "id_ed25519_sk.pub"]) expect(ignoredByDefault(p), p).toBe(true);
  });
  it("keeps ordinary notes", () => {
    for (const p of ["ideas.md", "notes/identity.md", "id.md", "my_id_rsa_notes.md"]) expect(ignoredByDefault(p), p).toBe(false);
  });
});
