// Launch bar 4: safe defaults on a messy real vault. .obsidian/, .git/, .trash/, .env*, *.pem and *.key never reach an
// agent: hidden from list, grep and watch, refused on read and write (PROTECTED_PATH, exit 10), at any depth.
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Mutants } from "@obsidian-mp/agent";
import { expectMutantsFail, fixture, nativeSession, sleep } from "./helpers.js";

const SECRET = "SECRET-7f3a";
const VAULT: Record<string, string> = {
  "Notes/a.md": "plain note\n",
  ".env": `TOKEN=${SECRET}\n`, "sub/.env.local": `X=${SECRET}\n`, "certs/id.pem": `${SECRET}\n`, "ssh/deploy.KEY": `${SECRET}\n`,
  ".git/config": `${SECRET}\n`, "sub/.git/HEAD": `${SECRET}\n`, ".obsidian/app.json": `{"s":"${SECRET}"}\n`, ".trash/old.md": `${SECRET}\n`,
};
const code = async (p: Promise<unknown>) => p.then(() => "ok", (e: { code?: string }) => e.code ?? String(e));

describe("default ignores (launch bar 4)", () => {
  it("list, grep, read, write and watch never touch app folders or secret-looking files", async () => {
    const check = async (m: Mutants) => {
      const f = fixture(VAULT);
      const s = nativeSession(f, "ig", { mutant: m });
      const files = (await s.listFiles("", { recursive: true })).filter((e) => e.type === "file").map((e) => e.path);
      expect(files).toEqual(["Notes/a.md"]);
      expect((await s.searchGrep(SECRET)).matches ?? []).toEqual([]);
      for (const p of [".env", "sub/.env.local", "certs/id.pem", "ssh/deploy.KEY", ".git/config", "sub/.git/HEAD", ".obsidian/app.json", ".trash/old.md"]) {
        expect(await code(s.readFile(p))).toBe("PROTECTED_PATH");
      }
      expect(await code(s.write("notes/.env.prod", { full: "A=1\n" }, { createOnly: true }))).toBe("PROTECTED_PATH");
      expect(await code(s.write("new.pem", { full: "x\n" }, { createOnly: true }))).toBe("PROTECTED_PATH");
      s.start(); await sleep(300);
      const r0 = await s.watchEvents({ timeoutMs: 1 });
      fs.writeFileSync(path.join(f.vault, ".env"), `TOKEN=${SECRET}2\n`);
      fs.writeFileSync(path.join(f.vault, "Notes/b.md"), "seen\n");
      await sleep(800);
      const evs = (await s.watchEvents({ cursor: r0.cursor, timeoutMs: 1 })).events.filter((e) => e.type === "file").map((e) => (e as { path: string }).path);
      expect(evs).toContain("Notes/b.md");
      expect(evs.filter((p) => p !== "Notes/b.md")).toEqual([]);
      await s.close();
    };
    await check({});
    await expectMutantsFail(check, ["noDefaultIgnores"]);
  });
});
