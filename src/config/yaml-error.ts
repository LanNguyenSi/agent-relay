import * as yaml from "js-yaml";

// js-yaml's message embeds a snippet of the document around the error, and
// its reason can quote part of it. These errors reach API callers, pre-flight
// reports and logs, and the documents (.relay.yml, compose files) can hold
// secret values, so callers name only the position.
//
// Returns " at line N, column M" (one-based), or "" when `err` is not a
// YAMLException or carries no position.
export function yamlErrorPosition(err: unknown): string {
  if (!(err instanceof yaml.YAMLException)) return "";
  const mark = err.mark as { line?: number; column?: number } | undefined;
  if (mark && typeof mark.line === "number" && typeof mark.column === "number") {
    return ` at line ${mark.line + 1}, column ${mark.column + 1}`;
  }
  return "";
}
