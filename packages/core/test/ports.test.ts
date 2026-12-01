import { describe, expect, it } from "vitest";
import * as core from "../src/index.js";

describe("public API surface (SPEC 4.1)", () => {
  it("exports createEngine", () => {
    expect(typeof core.createEngine).toBe("function");
  });
});
