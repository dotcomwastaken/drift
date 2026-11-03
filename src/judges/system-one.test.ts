import { afterEach, describe, expect, it, vi } from "vitest";
import { JudgeError } from "../judge.js";
import { createSystemOneJudge } from "./system-one.js";

const request = {
  state: { path: "src/routes/x.ts", content: "export {}" },
  questions: { "route-rule": "Does it drift?" },
};

function okPayload(overrides?: Record<string, unknown>) {
  return {
    model: "typesafe/jev-1.13-20260917",
    usage: { input_tokens: 10_000, output_tokens: 0 },
    answers: { "route-rule": { type: "noul", noul: 0.42 } },
    ...overrides,
  };
}

function stubFetch(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
) {
  const calls: { url: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    return handler(url, init);
  });
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createSystemOneJudge", () => {
  it("wraps questions as nouls and maps answers to probabilities", async () => {
    const calls = stubFetch(() => Response.json(okPayload()));
    const judge = createSystemOneJudge({ apiKey: "k" });

    const verdict = await judge.judge(request);

    expect(calls[0]?.url).toBe("https://openrouter.ai/api/v1/systemone");
    expect(calls[0]?.body).toEqual({
      model: "jev-1.13",
      state: request.state,
      questions: { "route-rule": { type: "noul", instructions: "Does it drift?" } },
    });
    expect(verdict.model).toBe("typesafe/jev-1.13-20260917");
    expect(verdict.probabilities).toEqual({ "route-rule": 0.42 });
    expect(verdict.usage).toEqual({ inputTokens: 10_000, outputTokens: 0 });
  });

  it("prefers the gateway's own cost figure, ceiled to the millicent", async () => {
    stubFetch(() =>
      Response.json(okPayload({ usage: { input_tokens: 10, output_tokens: 0, cost: 0.0002 } })),
    );
    const judge = createSystemOneJudge({ apiKey: "k" });

    const verdict = await judge.judge(request);
    expect(verdict.costMillicents).toBe(20);
  });

  it("falls back to the rate table when the gateway does not price", async () => {
    stubFetch(() => Response.json(okPayload()));
    const judge = createSystemOneJudge({ apiKey: "k" });

    // 10_000 input tokens at $42/BTok = 42 millicents.
    const verdict = await judge.judge(request);
    expect(verdict.costMillicents).toBe(42);
  });

  it("classifies a 429 with retry-after into a retryable JudgeError", async () => {
    stubFetch(
      () =>
        new Response("slow down", {
          status: 429,
          headers: { "retry-after": "2" },
        }),
    );
    const judge = createSystemOneJudge({ apiKey: "k" });

    const error = await judge.judge(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JudgeError);
    expect((error as JudgeError).code).toBe("RATE_LIMIT");
    expect((error as JudgeError).retryAfterMs).toBe(2_000);
  });

  it("turns a thrown fetch into NETWORK", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("socket reset");
    });
    const judge = createSystemOneJudge({ apiKey: "k" });

    const error = await judge.judge(request).catch((e: unknown) => e);
    expect((error as JudgeError).code).toBe("NETWORK");
  });

  it("refuses an oversized state locally, before any call", async () => {
    let fetched = false;
    vi.stubGlobal("fetch", async () => {
      fetched = true;
      return Response.json(okPayload());
    });
    const judge = createSystemOneJudge({ apiKey: "k" });

    const error = await judge
      .judge({ ...request, state: { path: "x.ts", content: "a".repeat(95_000) } })
      .catch((e: unknown) => e);

    expect((error as JudgeError).code).toBe("BAD_REQUEST");
    expect(fetched).toBe(false);
  });

  it("rejects an answer set missing an asked id", async () => {
    stubFetch(() => Response.json(okPayload({ answers: {} })));
    const judge = createSystemOneJudge({ apiKey: "k" });

    const error = await judge.judge(request).catch((e: unknown) => e);
    expect((error as JudgeError).code).toBe("BAD_RESPONSE");
  });
});
