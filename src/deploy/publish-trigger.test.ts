import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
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

type BuildStep = { uses?: string; with?: Record<string, unknown>; run?: string; name?: string };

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

// The sources of every COPY from the build context. This does not parse
// Dockerfile syntax: it accepts one plain form of each line and throws on the
// rest, so no line that reads from the context is skipped without a sign.
// Not seen: an ONBUILD COPY inside a base image. Every instruction stands on one line (no continuation, no heredoc, no
// parser directive), RUN takes no flag (`--mount` can read the context), and
// COPY takes unquoted plain paths, with at most `--from=` of an earlier stage.
const contextSources = (dockerfile: string): string[] => {
  const stages = new Set<string>();
  return dockerfile
    .split("\n")
    .flatMap((line): string[] => {
      const refuse = (): never => {
        throw new Error(`Dockerfile line in a form this test does not read, teach it first: ${line}`);
      };
      if (/^#\s*\w+\s*=/.test(line)) return refuse();
      if (line === "" || line.startsWith("#")) return [];
      if (/\\\s*$|<</.test(line)) return refuse();
      if (/^(WORKDIR|ARG|ENV|EXPOSE|HEALTHCHECK|ENTRYPOINT|CMD) |^RUN [a-z]/.test(line)) return [];
      const stage = /^FROM [^\s$]+(?: AS ([a-z]+))?$/.exec(line);
      if (stage) {
        if (stage[1]) stages.add(stage[1]);
        return [];
      }
      const copy = /^COPY (?:--from=([a-z]+) )?((?:[\w./][\w./*-]* )+)[\w./][\w./-]*$/.exec(line);
      if (!copy || (copy[1] && !stages.has(copy[1]))) return refuse();
      return copy[1] ? [] : copy[2].trim().split(" ");
    });
};

// The files that stand in for the context sources. A directory is stood in for
// by files directly in it, several levels down and with another extension, so
// only a pattern that reaches the whole tree covers it.
const contextInputs = (dockerfile = readFileSync(resolve(root, "Dockerfile"), "utf8")): string[] =>
  contextSources(dockerfile).flatMap((source) => {
    // The one wildcard in use: the lockfile, optional for the build.
    const path = source === "package-lock.json*" ? "package-lock.json" : source;
    if (/\*|\.\./.test(path)) throw new Error(`Dockerfile: COPY source with a wildcard or ..: ${source}`);
    const absolute = resolve(root, path);
    if (realpathSync(absolute) !== resolve(realpathSync(root), path)) {
      throw new Error(`Dockerfile: COPY source behind a symlink: ${source}`);
    }
    if (!statSync(absolute).isDirectory()) return [path];
    const directory = path.replace(/\/?$/, "/");
    return ["file.ts", "nested/deeper/file.ts", "nested/deeper/file.json"].map((file) => directory + file);
  });

// What a change to the image can come from.
const imageInputs = (): string[] => [...contextInputs(), "Dockerfile", ".dockerignore", WORKFLOW];

describe("publish workflow trigger", () => {
  it("starts a publish for every image input", () => {
    expect(imageInputs().filter((file) => !publishes(file))).toEqual([]);
  });

  it.each([
    "# escape=`",
    "ENV A=b\\\\",
    "COPY src/ \\",
    "RUN cat <<EOF",
    "RUN --mount=type=bind,source=README.md,target=/r true",
    'RUN --"mount"=type=bind,source=README.md,target=/r true',
    "ONBUILD COPY README.md ./",
    "ADD README.md ./",
    "copy README.md ./",
    'COPY src/."."/docs/ docs/',
    "COPY src/../docs/ docs/",
    "COPY Dockerfile* ./",
    "COPY --from=docs . docs/",
    "COPY README.md --from=builder",
  ])("refuses the Dockerfile line %s instead of skipping it", (line) => {
    expect(contextInputs("FROM node AS builder\nCOPY src/ src/\n")).toHaveLength(3);
    expect(() => contextInputs(`FROM node AS builder\n${line}\nCOPY src/ src/\n`)).toThrow(/^Dockerfile/);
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

  // A Dockerfile.dockerignore next to the Dockerfile replaces .dockerignore
  // for the build, so its presence is an image input the trigger does not
  // list and the build would read without a path filter for it.
  it("has no Dockerfile.dockerignore shadowing .dockerignore", () => {
    expect(existsSync(resolve(root, "Dockerfile.dockerignore"))).toBe(false);
  });

  // The build step's whole input set is pinned: a new key (file, target,
  // build-contexts, ...) or a changed value, including a second build
  // argument, is an input the trigger paths above do not see.
  it("pins the build step's inputs and build arguments", () => {
    const builds = Object.values(workflow().jobs)
      .flatMap((job) => job.steps)
      .filter((step) => step.uses?.startsWith("docker/build-push-action@"));
    expect(builds).toHaveLength(1);
    expect(builds[0].with).toEqual({
      context: ".",
      push: true,
      tags: "${{ steps.meta.outputs.tags }}",
      labels: "${{ steps.meta.outputs.labels }}",
      "build-args": "RELAY_REVISION=${{ github.sha }}",
      platforms: "linux/amd64",
      "cache-from": "type=gha",
      "cache-to": "type=gha,mode=max",
    });
  });

  // One publish job, with exactly its six steps: an added step is a new
  // input the trigger and the build pins above do not describe. Action
  // names only, not versions: Renovate moves the version behind `@`.
  it("has exactly one publish job with its six steps", () => {
    const jobs = workflow().jobs;
    expect(Object.keys(jobs)).toEqual(["build-and-push"]);
    expect(jobs["build-and-push"].steps.map((step) => (step.uses ? step.uses.split("@")[0] : "run"))).toEqual([
      "actions/checkout",
      "docker/setup-buildx-action",
      "docker/login-action",
      "docker/metadata-action",
      "docker/build-push-action",
      "run",
    ]);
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
