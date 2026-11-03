import { describe, expect, it } from "vitest";
import { formatStylish } from "./report.js";
import type { LintSummary } from "./types.js";

const summary: LintSummary = {
  diagnostics: [
    {
      path: "src/routes/b.ts",
      slug: "route-rule",
      title: "Route holds business logic",
      docRef: "conventions.md §1",
      probability: 0.92,
      severity: "error",
    },
    {
      path: "src/routes/a.ts",
      slug: "side-rule",
      title: "Route emits side effects",
      docRef: undefined,
      probability: 0.7,
      severity: "warn",
    },
  ],
  skips: [{ path: "src/routes/c.ts", reason: "RATE_LIMIT: limited" }],
  filesLinted: 2,
  totalCostMillicents: 123,
  usage: { inputTokens: 10, outputTokens: 1 },
};

describe("formatStylish", () => {
  it("groups by path, lists skips, and closes with the cost footer", () => {
    const out = formatStylish(summary);
    const lines = out.split("\n");

    expect(lines[0]).toBe("src/routes/a.ts");
    expect(lines[1]).toContain("warn");
    expect(lines[1]).toContain("side-rule");
    // No docRef: the line ends after the title, with no dangling separator.
    expect(lines[1]?.trimEnd().endsWith("Route emits side effects")).toBe(true);
    expect(out).toContain("src/routes/b.ts");
    expect(out).toContain("conventions.md §1");
    expect(out).toContain("skipped: RATE_LIMIT: limited");
    expect(out).toContain(
      "2 files linted, 1 skipped, 2 diagnostics (1 error, 1 warn) — 0.1¢",
    );
  });
});
