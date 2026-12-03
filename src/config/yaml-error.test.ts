import { describe, it, expect } from "vitest";
import * as yaml from "js-yaml";
import { yamlErrorPosition } from "./yaml-error.js";

describe("yamlErrorPosition", () => {
  it("returns a one-based line and column for a real syntax error, never the file text", () => {
    let thrown: unknown;
    try {
      yaml.load("name: app\nhealth: a: b\n");
    } catch (err) {
      thrown = err;
    }
    expect(yamlErrorPosition(thrown)).toBe(" at line 2, column 10");
  });

  it("returns an empty string for a YAMLException without a position", () => {
    expect(yamlErrorPosition(new yaml.YAMLException("no mark"))).toBe("");
  });

  it("returns an empty string for an error that is not a YAMLException", () => {
    const lookalike = Object.assign(new Error("x"), { mark: { line: 1, column: 2 } });
    expect(yamlErrorPosition(lookalike)).toBe("");
    expect(yamlErrorPosition("text")).toBe("");
  });
});
