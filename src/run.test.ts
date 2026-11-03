import { describe, expect, it } from "vitest";
import { JudgeError } from "./judge.js";
import type { Judge, JudgeRequest, JudgeVerdict } from "./judge.js";
import { runLint } from "./run.js";
import type { Rule } from "./types.js";

const TRUNCATION_NOTE = "\n/* …truncated for lint… */";

const routeRule: Rule = {
  slug: "route-no-business-logic",
  title: "Route holds business logic",
  docRef: "conventions.md §1",
  appliesTo: (path) => path.startsWith("src/routes/") && path.endsWith(".ts"),
  question: (file) => `Does "${file.path}" hold business logic?`,
  floors: { error: 0.85, warn: 0.5 },
};

const sideRule: Rule = {
  slug: "route-no-side-effects",
  title: "Route emits side effects",
  docRef: "conventions.md §2",
  appliesTo: (path) => path.startsWith("src/routes/") && path.endsWith(".ts"),
  question: (file) => `Does "${file.path}" emit side effects?`,
  floors: { error: 0.9, warn: 0.6 },
};

/** A hand-rolled judge: full control over scores, throws and cost. */
function fakeJudge(
  handle: (request: JudgeRequest, call: number) => Record<string, number>,
  options?: {
    costPerCall?: number;
    usagePerCall?: { inputTokens: number; outputTokens: number };
    maxStateChars?: number;
  },
): Judge {
  let calls = 0;
  return {
    maxStateChars: options?.maxStateChars ?? 70_000,
    async judge(request: JudgeRequest): Promise<JudgeVerdict> {
      calls += 1;
      return {
        model: "fake",
        probabilities: handle(request, calls),
        usage: options?.usagePerCall ?? { inputTokens: 1, outputTokens: 0 },
        costMillicents: options?.costPerCall ?? 0,
      };
    },
  };
}

function answers(p: number): Record<string, number> {
  return { "route-no-business-logic": p };
}

describe("runLint", () => {
  it("asks one call per file with question keys equal to rule slugs", async () => {
    const requests: JudgeRequest[] = [];
    const judge = fakeJudge((request) => {
      requests.push(request);
      return Object.fromEntries(Object.keys(request.questions).map((id) => [id, 0]));
    });

    const summary = await runLint({
      judge,
      rules: [routeRule, sideRule],
      files: [
        { path: "src/routes/label.ts", content: "export const x = 1;" },
        { path: "src/routes/jar.ts", content: "export const y = 2;" },
        { path: "src/db/index.ts", content: "export const z = 3;" },
      ],
    });

    expect(requests).toHaveLength(2);
    expect(summary.filesLinted).toBe(2);
    expect(requests.map((r) => r.state.path).sort()).toEqual([
      "src/routes/jar.ts",
      "src/routes/label.ts",
    ]);
    for (const request of requests) {
      expect(Object.keys(request.questions).sort()).toEqual([
        "route-no-business-logic",
        "route-no-side-effects",
      ]);
    }
  });

  it("maps p=0.95 to error, 0.8 to warn, 0.4 to silence", async () => {
    const byPath: Record<string, number> = {
      "src/routes/high.ts": 0.95,
      "src/routes/mid.ts": 0.8,
      "src/routes/low.ts": 0.4,
    };
    const judge = fakeJudge((request) => answers(byPath[request.state.path] ?? 0));

    const summary = await runLint({
      judge,
      rules: [routeRule],
      files: Object.keys(byPath).map((path) => ({ path, content: "1" })),
    });

    const sorted = summary.diagnostics
      .map((d) => [d.path, d.severity])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    expect(sorted).toEqual([
      ["src/routes/high.ts", "error"],
      ["src/routes/mid.ts", "warn"],
    ]);
  });

  it("floor override beats rule floors", async () => {
    const judge = fakeJudge(() => answers(0.95));

    const summary = await runLint({
      judge,
      rules: [routeRule],
      files: [{ path: "src/routes/x.ts", content: "1" }],
      floorsOverride: { error: 0.99, warn: 0.9 },
    });

    expect(summary.diagnostics).toHaveLength(1);
    expect(summary.diagnostics[0]?.severity).toBe("warn");
  });

  describe("confirmNearFloor", () => {
    // routeRule floors are 0.85/0.5, so 0.88 is inside the ±0.1 band.
    it("re-asks a borderline score once, in one call, and keeps the lower", async () => {
      const secondQuestions: Record<string, string>[] = [];
      const judge = fakeJudge((request, call) => {
        if (call === 2) secondQuestions.push(request.questions);
        return answers(call === 2 ? 0.6 : 0.88);
      });

      const summary = await runLint({
        judge,
        rules: [routeRule],
        files: [{ path: "src/routes/x.ts", content: "1" }],
      });

      expect(secondQuestions[0]).toEqual({
        "route-no-business-logic": routeRule.question({
          path: "src/routes/x.ts",
          content: "1",
        }),
      });
      expect(summary.diagnostics).toEqual([
        expect.objectContaining({ probability: 0.6, severity: "warn" }),
      ]);
    });

    it("leaves a far-from-floor score unconfirmed", async () => {
      let calls = 0;
      const judge = fakeJudge(() => {
        calls += 1;
        return answers(0.99);
      });

      const summary = await runLint({
        judge,
        rules: [routeRule],
        files: [{ path: "src/routes/x.ts", content: "1" }],
      });

      expect(calls).toBe(1);
      expect(summary.diagnostics[0]).toEqual(
        expect.objectContaining({ probability: 0.99, severity: "error" }),
      );
    });

    it("keeps the first score when the confirm call fails", async () => {
      let calls = 0;
      const judge: Judge = {
        maxStateChars: 70_000,
        async judge() {
          calls += 1;
          if (calls === 2) throw new JudgeError("OVERLOADED", "busy", 529, 0);
          return {
            model: "fake",
            probabilities: answers(0.88),
            usage: { inputTokens: 1, outputTokens: 0 },
            costMillicents: 0,
          };
        },
      };

      const summary = await runLint({
        judge,
        rules: [routeRule],
        files: [{ path: "src/routes/x.ts", content: "1" }],
      });

      expect(calls).toBe(2);
      expect(summary.diagnostics).toEqual([
        expect.objectContaining({ probability: 0.88, severity: "error" }),
      ]);
      expect(summary.skips).toEqual([]);
    });

    it("opts out with confirmNearFloor: false", async () => {
      let calls = 0;
      const judge = fakeJudge(() => {
        calls += 1;
        return answers(0.88);
      });

      const summary = await runLint({
        judge,
        rules: [routeRule],
        files: [{ path: "src/routes/x.ts", content: "1" }],
        confirmNearFloor: false,
      });

      expect(calls).toBe(1);
      expect(summary.diagnostics[0]?.severity).toBe("error");
    });

    it("accounts the confirm call's usage and cost", async () => {
      const judge = fakeJudge(() => answers(0.88), {
        costPerCall: 3,
        usagePerCall: { inputTokens: 10, outputTokens: 2 },
      });

      const summary = await runLint({
        judge,
        rules: [routeRule],
        files: [{ path: "src/routes/x.ts", content: "1" }],
      });

      expect(summary.usage).toEqual({ inputTokens: 20, outputTokens: 4 });
      expect(summary.totalCostMillicents).toBe(6);
    });
  });

  it("truncates content past the judge's maxStateChars and notes it", async () => {
    const states: { path: string; content: string }[] = [];
    const judge = fakeJudge(
      (request) => {
        states.push({ path: request.state.path, content: request.state.content });
        return answers(0);
      },
      { maxStateChars: 1_000 },
    );

    await runLint({
      judge,
      rules: [routeRule],
      files: [{ path: "src/routes/big.ts", content: "a".repeat(5_000) }],
    });

    const capped = states[0]?.content ?? "";
    expect(capped.endsWith(TRUNCATION_NOTE)).toBe(true);
    expect(capped.length).toBe(1_000 + TRUNCATION_NOTE.length);
  });

  it("retries RATE_LIMIT once then skips", async () => {
    let calls = 0;
    const judge: Judge = {
      maxStateChars: 70_000,
      async judge() {
        calls += 1;
        throw new JudgeError("RATE_LIMIT", "limited", 429, 0);
      },
    };

    const summary = await runLint({
      judge,
      rules: [routeRule],
      files: [{ path: "src/routes/x.ts", content: "1" }],
    });

    expect(calls).toBe(2);
    expect(summary.filesLinted).toBe(0);
    expect(summary.skips).toEqual([
      { path: "src/routes/x.ts", reason: "RATE_LIMIT: limited" },
    ]);
  });

  it("skips immediately on AUTH", async () => {
    let calls = 0;
    const judge: Judge = {
      maxStateChars: 70_000,
      async judge() {
        calls += 1;
        throw new JudgeError("AUTH", "bad key", 401);
      },
    };

    const summary = await runLint({
      judge,
      rules: [routeRule],
      files: [{ path: "src/routes/x.ts", content: "1" }],
    });

    expect(calls).toBe(1);
    expect(summary.skips[0]?.reason).toBe("AUTH: bad key");
  });

  it("wraps a non-JudgeError throw into an UNKNOWN skip", async () => {
    const judge: Judge = {
      maxStateChars: 70_000,
      async judge() {
        throw new Error("exploded");
      },
    };

    const summary = await runLint({
      judge,
      rules: [routeRule],
      files: [{ path: "src/routes/x.ts", content: "1" }],
    });

    expect(summary.skips).toEqual([
      { path: "src/routes/x.ts", reason: "UNKNOWN: exploded" },
    ]);
  });

  it("sums usage and cost across calls", async () => {
    const judge = fakeJudge(() => answers(0), {
      costPerCall: 7,
      usagePerCall: { inputTokens: 100, outputTokens: 5 },
    });

    const summary = await runLint({
      judge,
      rules: [routeRule],
      files: [
        { path: "src/routes/a.ts", content: "1" },
        { path: "src/routes/b.ts", content: "2" },
      ],
    });

    expect(summary.usage).toEqual({ inputTokens: 200, outputTokens: 10 });
    expect(summary.totalCostMillicents).toBe(14);
  });

  it("leaves a rule unscored when the judge omits its id", async () => {
    const judge = fakeJudge(() => ({ "route-no-side-effects": 0.99 }));

    const summary = await runLint({
      judge,
      rules: [routeRule, sideRule],
      files: [{ path: "src/routes/x.ts", content: "1" }],
    });

    expect(summary.diagnostics).toEqual([
      expect.objectContaining({ slug: "route-no-side-effects", severity: "error" }),
    ]);
  });

  it("files with no applicable rules are not counted", async () => {
    const judge: Judge = {
      maxStateChars: 70_000,
      async judge() {
        throw new Error("must not be called");
      },
    };

    const summary = await runLint({
      judge,
      rules: [routeRule],
      files: [{ path: "src/db/schema.ts", content: "1" }],
    });

    expect(summary.filesLinted).toBe(0);
    expect(summary.diagnostics).toEqual([]);
    expect(summary.skips).toEqual([]);
  });

  describe("gathers", () => {
    const gatheringRule: Rule = {
      slug: "gathering-rule",
      title: "gathers related files",
      appliesTo: (path) => path.startsWith("src/entries/") && path.endsWith("-entry.tsx"),
      question: (file) => `Does ${file.path} drift?`,
      gathers: (path) => [path.replace(/-entry\.tsx$/, "-brief.ts")],
      floors: { error: 0.9, warn: 0.5 },
    };

    it("includes gathered files in state as related, capped at 3 and 8_000 chars", async () => {
      const states: JudgeRequest["state"][] = [];
      const judge = fakeJudge((request) => {
        states.push(request.state);
        return { "gathering-rule": 0 };
      });
      const entryPath = "src/entries/self-entry.tsx";
      const chattyRule: Rule = {
        ...gatheringRule,
        gathers: () => [
          "a-brief.ts",
          "a-brief.ts", // deduped
          entryPath, // the file itself: filtered out
          "b-brief.ts",
          "c-brief.ts",
          "d-brief.ts", // beyond the 3-file cap
        ],
      };

      await runLint({
        judge,
        rules: [chattyRule],
        files: [{ path: entryPath, content: "entry" }],
        readRelated: async (p) => "x".repeat(9_000) + `:${p}`,
      });

      const related = states[0]?.related;
      expect(related).toHaveLength(3);
      expect(related?.map((r) => r.path)).toEqual([
        "a-brief.ts",
        "b-brief.ts",
        "c-brief.ts",
      ]);
      for (const file of related ?? []) {
        expect(file.content).toHaveLength(8_000);
        expect(file.content).toBe("x".repeat(8_000));
      }
    });

    it("omits related when readRelated misses", async () => {
      const states: JudgeRequest["state"][] = [];
      const judge = fakeJudge((request) => {
        states.push(request.state);
        return { "gathering-rule": 0 };
      });

      await runLint({
        judge,
        rules: [gatheringRule],
        files: [{ path: "src/entries/runway-entry.tsx", content: "entry" }],
        readRelated: async () => undefined,
      });

      expect(states[0]).toEqual({
        path: "src/entries/runway-entry.tsx",
        content: "entry",
      });
    });

    it("state shape is unchanged when no rule gathers", async () => {
      const states: JudgeRequest["state"][] = [];
      const judge = fakeJudge((request) => {
        states.push(request.state);
        return answers(0);
      });

      await runLint({
        judge,
        rules: [routeRule],
        files: [{ path: "src/routes/plain.ts", content: "1" }],
        readRelated: async () => "never consulted for a rule without gathers",
      });

      // Byte-equal to the no-gathers shape: no `related` key at all.
      expect(JSON.stringify(states[0])).toBe(
        JSON.stringify({ path: "src/routes/plain.ts", content: "1" }),
      );
    });
  });
});
