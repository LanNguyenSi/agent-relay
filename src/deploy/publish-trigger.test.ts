import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";

// Pins the Publish workflow's push trigger: a push to main publishes a new
// :latest image only when it changes something the image build reads, and tag
// releases and manual starts still publish. The inputs are read from the
// Dockerfile, so a new COPY without a matching path fails here.
const root = resolve(__dirname, "../..");
const WORKFLOW = ".github/workflows/publish.yml";

type PushTrigger = { branches?: string[]; tags?: string[]; "paths-ignore"?: string[]; paths?: string[] };

type BuildStep = { uses?: string; with?: Record<string, unknown> };

type PublishWorkflow = {
  on: { push: PushTrigger; workflow_dispatch?: unknown };
  jobs: Record<string, { steps: BuildStep[] }>;
  concurrency?: { group?: string; "cancel-in-progress"?: boolean };
};

const workflow = (): PublishWorkflow =>
  load(readFileSync(resolve(root, WORKFLOW), "utf8")) as PublishWorkflow;

const trigger = (): PushTrigger => workflow().on.push;

// GitHub path filter globs, as far as the list uses them: `*` does not cross
// `/`, `**` does. Everything else is literal.
const matches = (pattern: string, file: string): boolean => {
  const source = pattern
    .split(/(\*\*|\*)/)
    .map((part) => (part === "**" ? ".*" : part === "*" ? "[^/]*" : part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`^${source}$`).test(file);
};
const publishes = (file: string): boolean => (trigger().paths ?? []).some((pattern) => matches(pattern, file));

// The parser below reads only the Dockerfile forms it is sure about. Any other
// form fails the test, so that no source is skipped without a sign.
const unsupported = (what: string, line: string): never => {
  throw new Error(`Dockerfile: ${what}, teach this test before using it: ${line}`);
};
const INSTRUCTIONS = /^(FROM|RUN|COPY|ADD|WORKDIR|ENV|ARG|EXPOSE|HEALTHCHECK|ENTRYPOINT|CMD)$/i;

// The sources of every COPY or ADD from the build context (`--from=` of a
// stage is not one of them).
const contextSources = (): string[] => {
  const text = readFileSync(resolve(root, "Dockerfile"), "utf8");
  const directive = /^\s*#\s*(?:escape|syntax)\s*=.*$/im.exec(text);
  if (directive) unsupported("parser directive", directive[0]);

  const stages = new Set<string>();
  // Docker drops comment and blank lines before it joins continued lines, and
  // allows blanks after the backslash.
  return text
    .split(/\r?\n/)
    .filter((line) => !/^\s*(#|$)/.test(line))
    .join("\n")
    .replace(/\\[ \t]*\n/g, " ")
    .split("\n")
    .flatMap((line) => {
      const [, instruction, args = ""] = /^\s*(\S+)\s*(.*?)\s*$/.exec(line) ?? [];
      if (!INSTRUCTIONS.test(instruction ?? "")) unsupported("unknown instruction", line);
      if (args.includes("<<")) unsupported("heredoc", line);
      if (/^RUN$/i.test(instruction) && /(^|\s)--mount\b/.test(args)) unsupported("RUN --mount", line);
      if (/^FROM$/i.test(instruction)) {
        const stage = /\sAS\s+(\S+)$/i.exec(args)?.[1];
        if (stage) stages.add(stage.toLowerCase());
      }
      if (!/^(COPY|ADD)$/i.test(instruction)) return [];

      const from = /(?:^|\s)--from=(\S+)/.exec(args)?.[1];
      if (from !== undefined) {
        return stages.has(from.toLowerCase()) ? [] : unsupported("--from that names no stage", line);
      }
      const rest = args.replace(/^(?:--\S+\s+)*/, "");
      const words = rest.startsWith("[") ? (JSON.parse(rest) as string[]) : rest.split(/\s+/);
      if (words.length < 2) unsupported("COPY or ADD without source and target", line);
      const sources = words.slice(0, -1);
      if (sources.some((source) => /\.\.|\$|:/.test(source))) unsupported("source with .., a variable or a URL", line);
      return sources;
    });
};

// The files that stand in for the context sources. A directory is stood in for
// by files directly in it, several levels down and with another extension, so
// only a pattern that reaches the whole tree covers it.
const contextInputs = (): string[] =>
  contextSources().flatMap((source) => {
    // `package-lock.json*` is the lockfile, optional for the build.
    const path = source.replace(/^\.?\//, "").replace(/\*$/, "");
    const isDirectory = path === "" || path.endsWith("/") || statSync(resolve(root, path)).isDirectory();
    if (!isDirectory) return [path];
    const directory = path.replace(/\/?$/, "/");
    return ["file.ts", "nested/deeper/file.ts", "nested/deeper/file.json"].map((file) => directory + file);
  });

// What a change to the image can come from.
const imageInputs = (): string[] => [...contextInputs(), "Dockerfile", ".dockerignore", WORKFLOW];

describe("publish workflow trigger", () => {
  it("starts a publish for every image input", () => {
    expect(imageInputs().filter((file) => !publishes(file))).toEqual([]);
  });

  it("lists no path that covers none of the image inputs", () => {
    const inputs = imageInputs();
    const idle = (trigger().paths ?? []).filter((pattern) => !inputs.some((file) => matches(pattern, file)));
    expect(idle).toEqual([]);
  });

  it.each(["install.sh", "test/install.test.sh", "docs/operations.md", "docs/okf/log.md", "README.md"])(
    "does not publish for %s, which never reaches the image",
    (file) => {
      expect(publishes(file)).toBe(false);
    },
  );

  // Another context, Dockerfile or named context would be an image input that
  // the Dockerfile checks above do not see.
  it("builds from the repository root and its Dockerfile only", () => {
    const builds = Object.values(workflow().jobs)
      .flatMap((job) => job.steps)
      .filter((step) => step.uses?.startsWith("docker/build-push-action@"))
      .map((step) => [step.with?.context, step.with?.file, step.with?.["build-contexts"]]);
    expect(builds).toEqual([[".", undefined, undefined]]);
  });

  it("does not use paths-ignore next to the paths filter", () => {
    expect(trigger()["paths-ignore"]).toBeUndefined();
  });

  it("keeps main and v* tag pushes and the manual start as triggers", () => {
    expect(trigger().branches).toEqual(["main"]);
    expect(trigger().tags).toEqual(["v*"]);
    expect(Object.keys(workflow().on)).toContain("workflow_dispatch");
  });
});

// Pins how the Publish workflow keeps `:latest` on main's newest build: runs
// are serialized per ref, and only the default branch pushes `:latest`, so a
// v* tag build that finishes after a newer main build cannot roll it back,
// and no run of one ref can supersede a queued run of another.
type MetaStep = { id?: string; with?: { tags?: string; flavor?: string } };
const metaStep = (): MetaStep | undefined => {
  const wf = load(readFileSync(resolve(root, ".github/workflows/publish.yml"), "utf8")) as {
    jobs: Record<string, { steps: MetaStep[] }>;
  };
  return Object.values(wf.jobs)
    .flatMap((job) => job.steps)
    .find((s) => s.id === "meta");
};
const metadataTags = (): string[] =>
  (metaStep()?.with?.tags ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));

describe("publish workflow :latest ownership", () => {
  it("serializes runs per ref and never cancels a running publish", () => {
    expect(workflow().concurrency?.group).toBe("publish-${{ github.ref }}");
    expect(workflow().concurrency?.["cancel-in-progress"]).toBe(false);
  });

  it("pushes :latest only from the default branch", () => {
    const latest = metadataTags().filter((line) => /value=latest\b/.test(line));
    expect(latest).toEqual(["type=raw,value=latest,enable={{is_default_branch}}"]);
  });

  it("turns off metadata-action's automatic latest for semver tags", () => {
    const flavor = (metaStep()?.with?.flavor ?? "").split("\n").map((line) => line.trim());
    expect(flavor).toContain("latest=false");
  });

  it("still pushes the semver tags for a v* tag build", () => {
    const tags = metadataTags();
    expect(tags).toContain("type=semver,pattern={{version}}");
    expect(tags).toContain("type=semver,pattern={{major}}.{{minor}}");
  });
});
