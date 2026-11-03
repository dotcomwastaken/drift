import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { JudgeRequest } from "../judge.js";
import { createStubJudge } from "../judges/stub.js";
import type { Rule } from "../types.js";
import { EvalError, runEval } from "./run-eval.js";

const rule: Rule = {
  slug: "repo-no-logic",
  title: "Repository contains business logic",
  appliesTo: (path) => path.startsWith("src/labels/") && path.endsWith("/repository.ts"),
  question: (file) => `Does "${file.path}" hold logic?`,
  canonicalPath: (stem) => `src/labels/${stem}/repository.ts`,
  floors: { error: 0.9, warn: 0.7 },
};

async function writeFixtures(entries: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "drift-eval-"));
  for (const [rel, content] of Object.entries(entries)) {
    const full = join(dir, rel);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, content);
  }
  return dir;
}

/** Scores by the stem the canonical path carries: bad-* high, good-* low. */
const scoreByStem = (request: JudgeRequest) =>
  Object.fromEntries(
    Object.keys(request.questions).map((id) => [
      id,
      request.state.path.includes("/bad-") ? 0.95 : 0.1,
    ]),
  );

describe("runEval", () => {
  it("measures precision and recall across the sweep and proposes a floor", async () => {
    const dir = await writeFixtures({
      "violating/bad-mapping.ts": "const dto = toDto(row);",
      "violating/bad-branching.ts": "if (user.plan) …",
      "compliant/good-select.ts": "db.select()",
    });

    const summary = await runEval({
      judge: createStubJudge(scoreByStem),
      rules: [rule],
      fixturesDir: () => dir,
    });

    expect(summary.belowBar).toBe(false);
    const report = summary.perRule[0];
    expect(report?.fixtureCount).toBe(3);
    expect(report?.atErrorFloor).toEqual({ floor: 0.9, precision: 1, recall: 1 });
    const at95 = report?.sweep.find((row) => row.floor === 0.95);
    expect(at95).toEqual({ floor: 0.95, precision: 1, recall: 1 });
    // The proposal is the highest clean floor with the best recall.
    expect(report?.proposal?.floor).toBe(0.95);
  });

  it("flags belowBar when precision at the configured error floor collapses", async () => {
    const dir = await writeFixtures({
      "violating/bad-mapping.ts": "const dto = toDto(row);",
      "compliant/good-select.ts": "db.select()",
    });

    // Scores inverted: the compliant fixture fires, the violating one is silent.
    const summary = await runEval({
      judge: createStubJudge((request) =>
        Object.fromEntries(
          Object.keys(request.questions).map((id) => [
            id,
            request.state.path.includes("/bad-") ? 0.1 : 0.95,
          ]),
        ),
      ),
      rules: [rule],
      fixturesDir: () => dir,
    });

    expect(summary.belowBar).toBe(true);
    expect(summary.perRule[0]?.atErrorFloor.precision).toBe(0);
  });

  it("exempts a warn-only rule (error floor 1) from the precision bar", async () => {
    const dir = await writeFixtures({
      "violating/bad-x.ts": "x",
      "compliant/good-y.ts": "y",
    });

    const summary = await runEval({
      judge: createStubJudge(() => ({ "repo-no-logic": 0 })),
      rules: [{ ...rule, floors: { error: 1, warn: 0.7 } }],
      fixturesDir: () => dir,
    });

    expect(summary.belowBar).toBe(false);
  });

  it("serves a related sibling fixture through the rule's gathers", async () => {
    const dir = await writeFixtures({
      "violating/bad-entry.ts": "entry",
      "violating/bad-entry-related.ts": "the gathered brief",
    });
    const gathering: Rule = {
      ...rule,
      gathers: (path) => [path.replace(/\/repository\.ts$/, "/brief.ts")],
    };

    const states: JudgeRequest["state"][] = [];
    await runEval({
      judge: createStubJudge((request) => {
        states.push(request.state);
        return scoreByStem(request);
      }),
      rules: [gathering],
      fixturesDir: () => dir,
    });

    expect(states[0]?.related).toEqual([
      { path: "src/labels/bad-entry/brief.ts", content: "the gathered brief" },
    ]);
  });

  it("throws EvalError when fixtures exist but the rule has no canonicalPath", async () => {
    const dir = await writeFixtures({ "violating/bad-x.ts": "x" });
    const bare: Rule = { ...rule };
    delete (bare as { canonicalPath?: unknown }).canonicalPath;

    await expect(
      runEval({
        judge: createStubJudge(),
        rules: [bare],
        fixturesDir: () => dir,
      }),
    ).rejects.toThrow(EvalError);
  });

  it("throws EvalError when a canonical path no longer matches appliesTo", async () => {
    const dir = await writeFixtures({ "violating/bad-x.ts": "x" });
    const drifted: Rule = {
      ...rule,
      canonicalPath: (stem) => `src/elsewhere/${stem}.ts`,
    };

    await expect(
      runEval({
        judge: createStubJudge(),
        rules: [drifted],
        fixturesDir: () => dir,
      }),
    ).rejects.toThrow(/no longer match appliesTo/);
  });

  it("ignores non-fixture files when fixtureExtensions is set", async () => {
    const dir = await writeFixtures({
      "violating/bad-mapping.ts": "const dto = toDto(row);",
      "violating/README.md": "notes that must not be scored as a fixture",
      "compliant/good-select.ts": "db.select()",
    });

    const summary = await runEval({
      judge: createStubJudge(scoreByStem),
      rules: [rule],
      fixturesDir: () => dir,
      fixtureExtensions: [".ts", ".tsx", ".txt"],
    });

    expect(summary.perRule[0]?.fixtureCount).toBe(2);
  });

  it("skips a rule with no fixtures", async () => {
    const dir = await mkdtemp(join(tmpdir(), "drift-eval-empty-"));
    const summary = await runEval({
      judge: createStubJudge(),
      rules: [rule],
      fixturesDir: () => dir,
    });
    expect(summary.perRule).toEqual([]);
    expect(summary.belowBar).toBe(false);
  });
});
