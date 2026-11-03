import { afterEach, describe, expect, it, vi } from "vitest";
import { JudgeError } from "../judge.js";
import { createChatJudge } from "./chat.js";

const request = {
  state: {
    path: "src/routes/x.ts",
    content: "export {}",
    related: [{ path: "src/routes/x-spec.md", content: "the spec" }],
  },
  questions: { "route-rule": "Does it drift?", "side-rule": "Side effects?" },
};

function completion(content: string, overrides?: Record<string, unknown>) {
  return {
    model: "answered-model",
    choices: [{ message: { content } }],
    usage: { prompt_tokens: 100, completion_tokens: 10 },
    ...overrides,
  };
}

function stubFetch(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
) {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> });
    return handler(url, init);
  });
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createChatJudge", () => {
  it("prompts with the file, related files and every question, at temperature 0", async () => {
    const calls = stubFetch(() =>
      Response.json(completion('{"route-rule": 0.3, "side-rule": 0.9}')),
    );
    const judge = createChatJudge({ apiKey: "k", model: "some/model" });

    const verdict = await judge.judge(request);

    const body = calls[0]?.body;
    expect(calls[0]?.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(body?.["model"]).toBe("some/model");
    expect(body?.["temperature"]).toBe(0);
    const prompt = (body?.["messages"] as { content: string }[])[0]?.content ?? "";
    expect(prompt).toContain("FILE: src/routes/x.ts");
    expect(prompt).toContain("RELATED FILE: src/routes/x-spec.md");
    expect(prompt).toContain('"route-rule": Does it drift?');
    expect(verdict.probabilities).toEqual({ "route-rule": 0.3, "side-rule": 0.9 });
    expect(verdict.model).toBe("answered-model");
    expect(verdict.usage).toEqual({ inputTokens: 100, outputTokens: 10 });
  });

  it("asks OpenRouter to price the call, and no other host", async () => {
    const openRouterCalls = stubFetch(() =>
      Response.json(completion('{"route-rule": 0, "side-rule": 0}')),
    );
    await createChatJudge({ apiKey: "k", model: "m" }).judge(request);
    expect(openRouterCalls[0]?.body["usage"]).toEqual({ include: true });

    vi.unstubAllGlobals();
    const otherCalls = stubFetch(() =>
      Response.json(completion('{"route-rule": 0, "side-rule": 0}')),
    );
    await createChatJudge({
      apiKey: "k",
      model: "m",
      baseUrl: "https://api.example.com/v1",
    }).judge(request);
    expect(otherCalls[0]?.body["usage"]).toBeUndefined();
  });

  it("tolerates a fenced or prose-wrapped JSON answer and clamps to [0, 1]", async () => {
    stubFetch(() =>
      Response.json(
        completion('Here you go:\n```json\n{"route-rule": 1.4, "side-rule": -0.2}\n```'),
      ),
    );
    const judge = createChatJudge({ apiKey: "k", model: "m" });

    const verdict = await judge.judge(request);
    expect(verdict.probabilities).toEqual({ "route-rule": 1, "side-rule": 0 });
  });

  it("refuses a completion that skips a question — a silent miss would unscore a rule", async () => {
    stubFetch(() => Response.json(completion('{"route-rule": 0.5}')));
    const judge = createChatJudge({ apiKey: "k", model: "m" });

    const error = await judge.judge(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JudgeError);
    expect((error as JudgeError).code).toBe("BAD_RESPONSE");
  });

  it("prices from the gateway figure, then config rates, then admits 0 (unknown)", async () => {
    stubFetch(() =>
      Response.json(
        completion('{"route-rule": 0, "side-rule": 0}', {
          usage: { prompt_tokens: 100, completion_tokens: 10, cost: 0.001 },
        }),
      ),
    );
    const gateway = await createChatJudge({ apiKey: "k", model: "m" }).judge(request);
    expect(gateway.costMillicents).toBe(100);

    vi.unstubAllGlobals();
    stubFetch(() =>
      Response.json(completion('{"route-rule": 0, "side-rule": 0}')),
    );
    // 100 prompt tokens at $3/MTok + 10 completion at $15/MTok ≈ $0.00045 → 45 mc.
    const configured = await createChatJudge({
      apiKey: "k",
      model: "m",
      usdPerMtokInput: 3,
      usdPerMtokOutput: 15,
    }).judge(request);
    expect(configured.costMillicents).toBe(45);

    vi.unstubAllGlobals();
    stubFetch(() =>
      Response.json(completion('{"route-rule": 0, "side-rule": 0}')),
    );
    const unknown = await createChatJudge({ apiKey: "k", model: "m" }).judge(request);
    expect(unknown.costMillicents).toBe(0);
  });
});
