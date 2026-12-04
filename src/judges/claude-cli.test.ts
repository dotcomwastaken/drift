import { describe, expect, it } from "vitest";
import { JudgeError } from "../judge.js";
import type { JudgeRequest } from "../judge.js";
import { createClaudeCliJudge } from "./claude-cli.js";
import type { ClaudeCliRunner } from "./claude-cli.js";

const request: JudgeRequest = {
  state: { path: "src/a.ts", content: "export const a = 1;" },
  questions: { "rule-one": "Does it export a?", "rule-two": "Does it throw?" },
};

function answering(result: string, extra: Record<string, unknown> = {}): ClaudeCliRunner {
  return async () => JSON.stringify({ result, ...extra });
}

describe("the claude CLI judge", () => {
  it("reads one clamped probability per question out of the CLI's result", async () => {
    const judge = createClaudeCliJudge({
      run: answering('```json\n{"rule-one": 0.9, "rule-two": 1.4}\n```', {
        usage: { input_tokens: 10, cache_creation_input_tokens: 5, output_tokens: 7 },
        modelUsage: { "claude-sonnet-x": {} },
      }),
    });

    const verdict = await judge.judge(request);

    expect(verdict.probabilities).toEqual({ "rule-one": 0.9, "rule-two": 1 });
    expect(verdict.model).toBe("claude-cli:claude-sonnet-x");
    expect(verdict.usage).toEqual({ inputTokens: 15, outputTokens: 7 });
    expect(verdict.costMillicents).toBe(0);
  });

  it("sends the file and every question on stdin, with no tools and no settings", async () => {
    let seen: Parameters<ClaudeCliRunner>[0] | undefined;
    const judge = createClaudeCliJudge({
      model: "haiku",
      run: async (invocation) => {
        seen = invocation;
        return JSON.stringify({ result: '{"rule-one": 0, "rule-two": 0}' });
      },
    });

    await judge.judge(request);

    expect(seen?.stdin).toContain("export const a = 1;");
    expect(seen?.stdin).toContain('"rule-two": Does it throw?');
    const args = seen?.args ?? [];
    expect(args[args.indexOf("--model") + 1]).toBe("haiku");
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("");
    expect(args).toContain("--no-session-persistence");
  });

  it("refuses an answer that skips a question", async () => {
    const judge = createClaudeCliJudge({ run: answering('{"rule-one": 0.2}') });

    await expect(judge.judge(request)).rejects.toMatchObject({
      name: "JudgeError",
      code: "BAD_RESPONSE",
    });
  });

  it("reports the CLI's own error as unavailable, not as a verdict", async () => {
    const judge = createClaudeCliJudge({
      run: answering("Not logged in", { is_error: true }),
    });

    const error = await judge.judge(request).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(JudgeError);
    expect((error as JudgeError).code).toBe("UNAVAILABLE");
  });

  it("refuses output that is not JSON", async () => {
    const judge = createClaudeCliJudge({ run: async () => "Execution error" });

    await expect(judge.judge(request)).rejects.toMatchObject({ code: "BAD_RESPONSE" });
  });
});
