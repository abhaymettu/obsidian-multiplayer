// move_file and delete_file right after the agent creates the note: the engine projects its own write onto the mounted
// folder on a debounce, so the file can be missing from disk when the rename or trash runs (mcp-parity flake, public CI
// run 46968261712). The backend waits for the file on disk before touching it.
import { describe, expect, it } from "vitest";
import { obreAgent } from "./obre-world.js";

describe("Obre move and delete of a note the agent just created", () => {
  it("move_file at once after write_file moves it; delete_file at once after write_file trashes it", async () => {
    const { backend } = await obreAgent({ files: { "Notes/Plan.md": "# Plan\n" }, slug: "fresh" });
    await backend.write("Notes/A.md", { edit: { full: "a\n" } }, { createOnly: true });
    await backend.move("Notes/A.md", "Notes/B.md");
    expect(new TextDecoder().decode((await backend.read("Notes/B.md")).bytes)).toBe("a\n");
    await backend.write("Notes/C.md", { edit: { full: "c\n" } }, { createOnly: true });
    expect(await backend.trash("Notes/C.md")).toEqual({ restorableDays: 30 });
  }, 60_000);
});
