import { describe, it, expect } from "vitest";
import {
  boundedEscapedExcerpt,
  classifyGitFailure,
  describeGitFailure,
  GIT_EXCERPT_MAX_CHARS,
} from "./git-failure.js";

describe("boundedEscapedExcerpt", () => {
  it("returns plain text as it is, without its surrounding whitespace", () => {
    expect(boundedEscapedExcerpt("  fatal: not a git repository\n")).toBe("fatal: not a git repository");
  });

  it("returns an empty excerpt for empty or whitespace-only input", () => {
    expect(boundedEscapedExcerpt("")).toBe("");
    expect(boundedEscapedExcerpt(" \n\t ")).toBe("");
  });

  it("writes line breaks, tabs and backslashes as visible escapes", () => {
    expect(boundedEscapedExcerpt("a\nb\r\nc\td\\e")).toBe("a\\nb\\r\\nc\\td\\\\e");
  });

  it("escapes control characters, DEL, C1 controls, bidi controls and line separators", () => {
    const input = ["\u0007", "\u001b", "\u007f", "\u0085", "\u202e", "\u200b", "\u2028", "\ufeff"].join("");
    expect(boundedEscapedExcerpt(`x${input}y`)).toBe("x\\x07\\x1b\\x7f\\x85\\u{202e}\\u{200b}\\u{2028}\\u{feff}y");
  });

  it("escapes a lone surrogate and keeps a surrogate pair and ordinary non-ASCII text", () => {
    expect(boundedEscapedExcerpt(`a${String.fromCharCode(0xd83d)}b`)).toBe("a\\u{d83d}b");
    expect(boundedEscapedExcerpt(`ä${String.fromCodePoint(0x1f600)}`)).toBe(`ä${String.fromCodePoint(0x1f600)}`);
  });

  it("returns text of exactly the bound unchanged", () => {
    const text = "a".repeat(GIT_EXCERPT_MAX_CHARS);
    expect(boundedEscapedExcerpt(text)).toBe(text);
  });

  it("cuts text one character over the bound and marks the cut", () => {
    const cut = boundedEscapedExcerpt("a".repeat(GIT_EXCERPT_MAX_CHARS + 1));
    expect(cut).toBe(`${"a".repeat(GIT_EXCERPT_MAX_CHARS - 3)}...`);
    expect(cut).toHaveLength(GIT_EXCERPT_MAX_CHARS);
  });

  it("bounds the escaped text, not the input: 10 KiB of text and control characters", () => {
    const cut = boundedEscapedExcerpt(`${"\u001b".repeat(5000)}${"x".repeat(10 * 1024)}`);
    expect(cut.length).toBeLessThanOrEqual(GIT_EXCERPT_MAX_CHARS);
    expect(cut.endsWith("...")).toBe(true);
    expect(cut.slice(0, -3)).toMatch(/^(\\x1b)+$/);
  });

  it("never splits an escape at the cut", () => {
    // 197 plain characters leave room for 0 of the 4-character escape.
    const cut = boundedEscapedExcerpt(`${"a".repeat(GIT_EXCERPT_MAX_CHARS - 3)}\u001bzzz`);
    expect(cut).toBe(`${"a".repeat(GIT_EXCERPT_MAX_CHARS - 3)}...`);
  });

  it("honours another bound", () => {
    expect(boundedEscapedExcerpt("abcdefghij", 8)).toBe("abcde...");
    expect(boundedEscapedExcerpt("abcdefgh", 8)).toBe("abcdefgh");
  });

  it("returns one line whatever the input holds", () => {
    // eslint-disable-next-line no-control-regex
    expect(boundedEscapedExcerpt("a\nb\u001bc\u0000d\u2028e".repeat(100))).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/);
  });
});

describe("classifyGitFailure", () => {
  const dubious =
    "fatal: detected dubious ownership in repository at '/apps/x'\nTo add an exception for this directory, call:\n";

  const cases: Array<[string, Parameters<typeof classifyGitFailure>[0], string]> = [
    ["a timeout kill", { exitCode: 1, stderr: "", killReason: "timeout" }, "timeout"],
    ["a timeout kill that printed a known message", { exitCode: 128, stderr: dubious, killReason: "timeout" }, "timeout"],
    ["a buffer cap kill", { exitCode: 1, stderr: "", killReason: "maxbuffer" }, "other"],
    ["dubious ownership", { exitCode: 128, stderr: dubious }, "dubious-ownership"],
    [
      "not a repository",
      { exitCode: 128, stderr: "fatal: not a git repository (or any of the parent directories): .git\n" },
      "not-a-repository",
    ],
    [
      "a path the commit does not hold",
      { exitCode: 128, stderr: "fatal: path 'x' does not exist in '0123'\n" },
      "unknown-object",
    ],
    [
      "a path that only exists on disk",
      { exitCode: 128, stderr: "fatal: path 'x' exists on disk, but not in '0123'\n" },
      "unknown-object",
    ],
    ["an unknown message", { exitCode: 128, stderr: "fatal: something else\n" }, "other"],
    ["no message at all", { exitCode: 1, stderr: "" }, "other"],
  ];

  for (const [label, result, kind] of cases) {
    it(`${label} is ${kind}`, () => {
      expect(classifyGitFailure(result).kind).toBe(kind);
    });
  }

  it("carries the escaped excerpt", () => {
    expect(classifyGitFailure({ exitCode: 128, stderr: "fatal: a\nb\n" })).toEqual({
      kind: "other",
      excerpt: "fatal: a\\nb",
    });
  });
});

describe("describeGitFailure", () => {
  it("names the kind and appends the excerpt when there is one", () => {
    expect(describeGitFailure({ kind: "other", excerpt: "fatal: x" })).toBe("other (git failed); git said: fatal: x");
  });

  it("omits the excerpt when git printed nothing", () => {
    expect(describeGitFailure({ kind: "no-head", excerpt: "" })).toBe("no-head (the checkout has no commit yet)");
  });

  it("names the timeout in seconds", () => {
    expect(describeGitFailure({ kind: "timeout", excerpt: "" })).toBe(
      "timeout (git did not answer within 30 seconds)",
    );
  });
});
