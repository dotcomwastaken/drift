import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { loadRules } from "./load.js";

const RULE_MD = `---
title: Repository contains business logic
docRef: conventions.md §8
include:
  - "**/repository.ts"
  - "**/repository/**"
exclude:
  - "**/*.test.ts"
floors:
  error: 0.9
  warn: 0.7
canonicalPath: "src/labels/{stem}/repository.ts"
gathers:
  - "{dir}/{stem}-schema.ts"
  - find: "-entry\\\\.tsx$"
    replace: "-brief.ts"
---

A repository contains queries only. No business logic: no DTO mapping, no
unit conversion, no domain branching.

## Question

Does the repository in file "{path}" contain business logic beyond plain
query construction?
`;

async function writeRule(root: string, slug: string, content: string): Promise<void> {
  const dir = join(root, slug);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "rule.md"), content);
}

describe("loadRules", () => {
  let root: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "drift-rules-"));
    await writeRule(root, "repository-no-logic", RULE_MD);
  });

  it("parses frontmatter, context and question", async () => {
    const [rule] = await loadRules(root);
    expect(rule).toBeDefined();
    expect(rule?.slug).toBe("repository-no-logic");
    expect(rule?.title).toBe("Repository contains business logic");
    expect(rule?.docRef).toBe("conventions.md §8");
    expect(rule?.floors).toEqual({ error: 0.9, warn: 0.7 });
    expect(rule?.context).toContain("queries only");
    expect(rule?.context).not.toContain("## Question");
  });

  it("appliesTo honors include and exclude globs", async () => {
    const [rule] = await loadRules(root);
    expect(rule?.appliesTo("src/labels/create/repository.ts")).toBe(true);
    expect(rule?.appliesTo("src/labels/repository/find-user.ts")).toBe(true);
    expect(rule?.appliesTo("src/labels/create/repository.test.ts")).toBe(false);
    expect(rule?.appliesTo("src/labels/create/index.ts")).toBe(false);
  });

  it("substitutes {path} into the question", async () => {
    const [rule] = await loadRules(root);
    const question = rule?.question({ path: "src/a/repository.ts", content: "" });
    expect(question).toContain('file "src/a/repository.ts"');
    expect(question).not.toContain("{path}");
  });

  it("builds canonicalPath from its {stem} template", async () => {
    const [rule] = await loadRules(root);
    expect(rule?.canonicalPath?.("plain-select")).toBe(
      "src/labels/plain-select/repository.ts",
    );
  });

  it("builds gathers from token templates and find/replace rewrites", async () => {
    const [rule] = await loadRules(root);
    expect(rule?.gathers?.("src/labels/x/repository.ts")).toEqual([
      "src/labels/x/repository-schema.ts",
      "src/labels/x/repository.ts", // find missed: unchanged, engine filters self out
    ]);
    expect(rule?.gathers?.("src/entries/runway-entry.tsx")?.[1]).toBe(
      "src/entries/runway-brief.ts",
    );
  });

  it("refuses a body without a ## Question section", async () => {
    const bad = await mkdtemp(join(tmpdir(), "drift-rules-"));
    await writeRule(bad, "no-question", RULE_MD.replace("## Question", "## Prompt"));
    await expect(loadRules(bad)).rejects.toThrow(/## Question/);
  });

  it("refuses floors outside 0 < warn <= error <= 1", async () => {
    const bad = await mkdtemp(join(tmpdir(), "drift-rules-"));
    await writeRule(bad, "bad-floors", RULE_MD.replace("warn: 0.7", "warn: 0.95"));
    await expect(loadRules(bad)).rejects.toThrow(/floors/);
  });

  it("refuses a rule directory that is not kebab-case", async () => {
    const bad = await mkdtemp(join(tmpdir(), "drift-rules-"));
    await writeRule(bad, "BadSlug", RULE_MD);
    await expect(loadRules(bad)).rejects.toThrow(/kebab-case/);
  });

  it("refuses a canonicalPath its own globs would not lint", async () => {
    const bad = await mkdtemp(join(tmpdir(), "drift-rules-"));
    await writeRule(
      bad,
      "mismatched",
      RULE_MD.replace('canonicalPath: "src/labels/{stem}/repository.ts"', 'canonicalPath: "src/{stem}/index.ts"'),
    );
    await expect(loadRules(bad)).rejects.toThrow(/canonicalPath/);
  });

  it("refuses unclosed frontmatter", async () => {
    const bad = await mkdtemp(join(tmpdir(), "drift-rules-"));
    await writeRule(bad, "unclosed", "---\ntitle: x\n\n## Question\nq");
    await expect(loadRules(bad)).rejects.toThrow(/frontmatter/);
  });

  it("a ---- horizontal rule in the body does not close the frontmatter", async () => {
    const root2 = await mkdtemp(join(tmpdir(), "drift-rules-"));
    await writeRule(
      root2,
      "with-hr",
      RULE_MD.replace("## Question", "----\n\n## Question"),
    );
    const [rule] = await loadRules(root2);
    expect(rule?.title).toBe("Repository contains business logic");
    expect(rule?.context).toContain("----");
  });

  it("a file ending exactly at the closing --- is a missing body, not swallowed frontmatter", async () => {
    const bad = await mkdtemp(join(tmpdir(), "drift-rules-"));
    const frontmatterOnly = RULE_MD.slice(0, RULE_MD.indexOf("\n---\n") + 4);
    await writeRule(bad, "no-body", frontmatterOnly);
    await expect(loadRules(bad)).rejects.toThrow(/## Question/);
  });
});
