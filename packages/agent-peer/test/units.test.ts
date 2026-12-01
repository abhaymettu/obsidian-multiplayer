// Unit pins for the pure pieces under the kill suite (tests/kill-suite/agent runs the scenarios end to end).
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { csvUpsert, escapeFormula } from "../src/merge/csv.js";
import { Governor, TRIP_N } from "../src/convention/governor.js";
import { VaultJail } from "../src/ports/jail.js";
import { validateRelPath } from "../src/ports/path.js";
import { ignoredByDefault } from "../src/convention/ignore.js";

const code = (f: () => unknown) => { try { f(); return "ok"; } catch (e) { return (e as { code?: string }).code ?? String(e); } };

describe("csvUpsert", () => {
  it("matches by the value in the column named key, appends new rows, escapes formulas", () => {
    let t = "id,v\n0,zero\n";
    t = csvUpsert(t, "t.csv", "id", { id: "a", v: "=1+1" }, false);
    t = csvUpsert(t, "t.csv", "id", { id: "0", v: "nil" }, false);
    expect(t).toBe("id,v\n0,nil\na,'=1+1\n");
    expect(csvUpsert("k,id\nx,1\n", "t.csv", "id", { k: "y", id: "1" }, false)).toBe("k,id\ny,1\n");
    expect(code(() => csvUpsert(t, "t.csv", "nope", { id: "a" }, false))).toBe("INVALID_CONTENT");
    expect(code(() => csvUpsert(t, "t.csv", "id", { v: "no key" }, false))).toBe("INVALID_CONTENT");
    expect(code(() => csvUpsert("id,constructor\n", "t.csv", "id", JSON.parse('{"id":"z"}'), false))).toBe("ok");
    expect(escapeFormula("-42.75")).toBe("-42.75");
    expect(escapeFormula("@SUM(1)")).toBe("'@SUM(1)");
  });
});

describe("Governor", () => {
  it("trips at TRIP_N entries from two authors; a person resets the run; a lone agent never trips", () => {
    let t = 0;
    const g = new Governor(() => t);
    for (let i = 0; i < TRIP_N - 1; i++) { g.observe("L.md", i % 2 ? "a" : "unknown", true); t += 100; }
    expect(g.tripped("L.md")).toBe(false);
    g.observe("L.md", "a", true);
    expect(g.tripped("L.md")).toBe(true);
    expect(code(() => g.gate("L.md"))).toBe("AGENT_LOOP");
    const h = new Governor(() => t);
    for (let i = 0; i < TRIP_N - 1; i++) h.observe("M.md", i % 2 ? "a" : "b", true);
    h.observe("M.md", "alice", false);
    h.observe("M.md", "a", true);
    expect(h.tripped("M.md")).toBe(false);
    for (let i = 0; i < 50; i++) h.observe("N.md", "solo", true);
    expect(h.tripped("N.md")).toBe(false);
  });
});

describe("VaultJail", () => {
  it("lists the share root, lists symlinks without following them, refuses paths out of the root", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "obmp-jail-"));
    try {
      fs.writeFileSync(path.join(root, "a.md"), "a");
      fs.writeFileSync(path.join(os.tmpdir(), path.basename(root) + "-secret"), "s");
      fs.symlinkSync(path.join(os.tmpdir(), path.basename(root) + "-secret"), path.join(root, "link.md"));
      const j = new VaultJail(root);
      expect((await j.list("", false)).map((e) => `${e.path}:${e.type}`)).toEqual(["a.md:file", "link.md:symlink"]);
      await expect(j.readFile("link.md")).rejects.toMatchObject({ code: "PATH_TRAVERSAL" });
      expect(code(() => validateRelPath("../x"))).toBe("PATH_TRAVERSAL");
      expect(validateRelPath("", { allowRoot: true })).toBe("");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(path.join(os.tmpdir(), path.basename(root) + "-secret"), { force: true });
    }
  });
});

describe("VaultJail.chmod (AUDIT F4)", () => {
  it("does not change a file outside the share when a component is swapped for a symlink after the walk", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "obmp-jail-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "obmp-out-"));
    try {
      fs.mkdirSync(path.join(root, "d"));
      fs.writeFileSync(path.join(root, "d", "f.md"), "in");
      fs.writeFileSync(path.join(outside, "f.md"), "out");
      fs.chmodSync(path.join(outside, "f.md"), 0o600);
      const j = new VaultJail(root);
      const jw = j as unknown as { walk(rel: string): Promise<fs.BigIntStats | null> };
      const walk = jw.walk.bind(j);
      jw.walk = async (rel: string) => {
        const st = await walk(rel);
        fs.renameSync(path.join(root, "d"), path.join(root, "d-moved"));
        fs.symlinkSync(outside, path.join(root, "d"));
        return st;
      };
      await expect(j.chmod("d/f.md", 0o644)).rejects.toMatchObject({ code: "PATH_TRAVERSAL" });
      expect(fs.statSync(path.join(outside, "f.md")).mode & 0o777).toBe(0o600);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
  it("changes the mode of a file in the share (control)", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "obmp-jail-"));
    try {
      fs.writeFileSync(path.join(root, "a.md"), "a");
      fs.chmodSync(path.join(root, "a.md"), 0o600);
      await new VaultJail(root).chmod("a.md", 0o644);
      expect(fs.statSync(path.join(root, "a.md")).mode & 0o777).toBe(0o644);
      await new VaultJail(root).chmod("missing.md", 0o644);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe("ignoredByDefault (AUDIT F7)", () => {
  it("hides SSH keys, npm and netrc credentials, keystores and credential files", () => {
    for (const p of ["id_rsa", "id_rsa.pub", "keys/id_ed25519", "id_ecdsa", "notes/.npmrc", ".netrc", "_netrc", "a/b.p12", "c.pfx", "credentials.json", "gcloud/credentials.json", "vault.kdbx", ".env", "notes/.env.local", "x.pem", "x.key", ".ssh/config", "home/.aws/credentials", ".pgpass", ".git-credentials"]) {
      expect(ignoredByDefault(p), p).toBe(true);
    }
  });
  it("keeps ordinary notes (control)", () => {
    for (const p of ["notes/id.md", "Credentials notes.md", "ssh-tips.md", "keyboard.md", "netrc.md", "environment.md", "npmrc-howto.md"]) {
      expect(ignoredByDefault(p), p).toBe(false);
    }
  });
});
