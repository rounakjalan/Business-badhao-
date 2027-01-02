import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { runHermesCompletion, type HermesRequest } from "./hermes-service";
import { ExtractionResponseSchema, newTelemetry, REVIEW_MODELS, runFinalHermesValidation, validateReview } from "../agents/discovery";
import { parseAiJson } from "../schema";
import { resetRateLimitGuard } from "../rate-limit-guard";
import { inProviderSlot } from "../budget";
import { independentModels } from "../router/model-router";

const { complete, usage } = vi.hoisted(() => ({ complete: vi.fn(), usage: vi.fn() }));
vi.mock("@/lib/ai/tracking/agent-runs", () => ({ createAgentRun: async () => ({ id: "run" }), completeAgentRun: complete }));
vi.mock("@/lib/ai/tracking/model-usage", () => ({ recordModelUsage: usage }));

const http = vi.fn();
const example = { companyName: "Fixture", website: null, phone: null, email: null, location: null, businessType: null,
  industry: null, searchQuery: "test", evidenceSnippet: "Real synthetic evidence", sourceUrl: "https://example.test", matchedIcpCriteria: [] };
const criteria = { organizationId: "org", campaignName: "test", campaignObjective: null, icpCriteria: {}, businessContext: null };
const request: HermesRequest = { organizationId: "org", agentType: "lead_discovery_extraction", taskType: "LEAD_DISCOVERY",
  systemPrompt: "test", userPrompt: "synthetic", responseFormat: "json", modelByProvider: { openrouter: "nvidia/model:free" },
  validateOutput: (text) => parseAiJson(text, ExtractionResponseSchema).ok };
const text = JSON.stringify({ prospects: [example] });
const reviewed = JSON.stringify({ accepted: [example] });
function reply(model: string | undefined, content: string, finish = "stop", cost?: number) {
  return Response.json({ model, choices: [{ message: { content }, finish_reason: finish }], usage: { prompt_tokens: 13, completion_tokens: 7, cost } });
}
beforeEach(() => {
  vi.clearAllMocks();
  http.mockReset();
  resetRateLimitGuard();
  vi.stubGlobal("fetch", http);
  for (const [key, value] of Object.entries({ AI_PROVIDER: "openrouter", AI_FALLBACK_PROVIDER: "groq", OPENROUTER_API_KEY: "mock",
    GROQ_API_KEY: "mock", GROQ_MODEL: "openai/gpt-oss-120b", AI_MAX_RETRIES: "0", SUPABASE_SERVICE_ROLE_KEY: "" })) vi.stubEnv(key, value);
});
afterEach(() => {
  resetRateLimitGuard();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("validates the fallback extraction and reviews against its executing model", async () => {
  http.mockResolvedValueOnce(new Response("", { status: 404 }))
    .mockResolvedValueOnce(reply("openai/gpt-oss-120b", text))
    .mockResolvedValueOnce(reply("gpt-oss-120b", reviewed))
    .mockResolvedValueOnce(reply(REVIEW_MODELS[1], reviewed, "stop", 0));
  const result = await runHermesCompletion(request);
  if (!result.ok) throw Error("Expected fallback extraction");
  expect(result.model).toBe("openai/gpt-oss-120b");
  const telemetry = { ...newTelemetry(), extractionModel: result.model };
  const review = await runFinalHermesValidation(criteria, [example], new Map(), telemetry);
  expect(review.reviewerStatus).toBe("ok");
  expect(telemetry.reviewerModel).toBe(REVIEW_MODELS[1]);
  expect(complete.mock.calls[0][2]).toMatchObject({ requestedModel: "nvidia/model:free", provider: "groq", validation: "passed", usedFallback: true });
  expect(complete.mock.calls[1][2]).toMatchObject({ code: "not_independent" });
  expect(complete.mock.calls[2][2]).toMatchObject({ review: "verified", usedFallback: true, extractionModel: result.model });
  expect(usage.mock.calls[0][0].costUsd).toBeNull();
  expect(usage.mock.calls[2][0].costUsd).toBe(0);
});

it("skips a matching reviewer before billing and never reports unverified identity", async () => {
  const t = { ...newTelemetry(), extractionModel: REVIEW_MODELS[0].replace(":free", "") };
  http.mockResolvedValueOnce(reply(undefined, reviewed));
  const result = await runFinalHermesValidation(criteria, [example], new Map(), t);
  expect(JSON.parse(http.mock.calls[0][1].body).model).toBe(REVIEW_MODELS[1]);
  expect(result).toMatchObject({ reviewerStatus: "failed", candidates: [example] });
  expect(t.reviewedCount).toBe(0);
  expect(independentModels("unknown", REVIEW_MODELS[1])).toBe(false);
});

it("preserves unreviewed candidates after invalid and fabricated responses", async () => {
  const t = { ...newTelemetry(), extractionModel: "example/extractor" };
  const fake = JSON.stringify({ accepted: [{ ...example, companyName: "Other" }] });
  expect(validateReview(fake, [example])).toBe(false);
  http.mockResolvedValueOnce(reply(REVIEW_MODELS[0], "{}")).mockResolvedValueOnce(reply(REVIEW_MODELS[1], fake));
  expect(await runFinalHermesValidation(criteria, [example], new Map(), t)).toMatchObject({ reviewerStatus: "failed", candidates: [example] });
  expect(complete.mock.calls.map(([, status]) => status)).toEqual(["failed", "failed"]);
});

it.each([[402, "insufficient_credits"], [401, "invalid_api_key"], [400, "invalid_request"], [413, "token_limit"], [429, "rate_limited"]] as const)(
  "stops both reviewer routes on nonrecoverable HTTP %i", async (status, code) => {
    vi.stubEnv("AI_MAX_RETRIES", "3");
    http.mockResolvedValueOnce(new Response("sensitive response text", { status, headers: { "retry-after": "60" } }));
    const t = { ...newTelemetry(), extractionModel: "example/extractor" };
    expect((await runFinalHermesValidation(criteria, [example], new Map(), t)).reviewerStatus).toBe("failed");
    expect(http).toHaveBeenCalledOnce();
    expect(complete.mock.lastCall?.[2].code).toBe(code);
    expect(JSON.stringify(complete.mock.calls)).not.toContain("sensitive response text");
  }
);

it.each([["", "stop"], ["bad JSON", "stop"], ["{}", "stop"], [text, "length"], ['{"prospects":[{"website":7}]}', "stop"]])(
  "does not treat a malformed or truncated 200 as success (%s)", async (content, finish) => {
    vi.stubEnv("AI_FALLBACK_PROVIDER", "");
    http.mockResolvedValueOnce(reply("nvidia/model", content, finish));
    expect(await runHermesCompletion(request)).toMatchObject({ ok: false, code: "malformed_response" });
    expect(complete.mock.lastCall?.[1]).toBe("failed");
  }
);

it("counts a transient retry and preserves fractional reported charges", async () => {
  vi.stubEnv("AI_MAX_RETRIES", "1");
  http.mockResolvedValueOnce(new Response("", { status: 503 })).mockResolvedValueOnce(reply("nvidia/model", text, "stop", 0.000000023));
  expect((await runHermesCompletion(request)).ok).toBe(true);
  expect(complete.mock.lastCall?.[2].retries).toBe(1);
  expect(usage.mock.lastCall?.[0].costUsd).toBe(0.000000023);
});

it("respects long Retry-After, routes to fallback and skips a cooling provider on the next request", async () => {
  vi.stubEnv("AI_MAX_RETRIES", "2");
  http.mockResolvedValueOnce(new Response("", { status: 429, headers: { "retry-after": "45" } }))
    .mockResolvedValueOnce(reply("openai/gpt-oss-120b", text)).mockResolvedValueOnce(reply("openai/gpt-oss-120b", text));
  for (let i = 0; i < 2; i++) expect(await runHermesCompletion(request)).toMatchObject({ ok: true, provider: "groq" });
  expect(http.mock.calls.filter(([url]) => url.includes("openrouter"))).toHaveLength(1);
});

it("never submits when the parent operation has exhausted its execution budget", async () => {
  expect(await runHermesCompletion({ ...request, deadlineMs: Date.now() + 100 })).toMatchObject({ ok: false, code: "timeout" });
  expect(http).not.toHaveBeenCalled();
});

it("bounds concurrent requests for the same provider", async () => {
  let active = 0, peak = 0;
  await Promise.all(Array.from({ length: 6 }, () => inProviderSlot("groq", Date.now() + 2000, async () => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active--;
  })));
  expect(peak).toBe(2);
});

it("does not immediately retry an unavailable model for a sibling task", async () => {
  vi.stubEnv("AI_FALLBACK_PROVIDER", "");
  http.mockResolvedValueOnce(new Response("", { status: 404 }));
  for (let i = 0; i < 2; i++) {
    expect(await runHermesCompletion(request)).toMatchObject({ ok: false, code: "model_not_found" });
  }
  expect(http).toHaveBeenCalledOnce();
});

it("reserves fallback time and never grants a fresh budget on provider switch", async () => {
  const started = Date.now();
  const timeouts: number[] = [];
  const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation((duration) => {
    timeouts.push(duration);
    return new AbortController().signal;
  });
  try {
    http.mockResolvedValueOnce(new Response("", { status: 503 })).mockResolvedValueOnce(reply("openai/gpt-oss-120b", text));
    expect((await runHermesCompletion({ ...request, deadlineMs: started + 3000 })).ok).toBe(true);
    expect(timeouts).toHaveLength(2);
    expect(timeouts[0]).toBeLessThanOrEqual(2001);
    expect(timeouts[1]).toBeLessThanOrEqual(3000);
  } finally {
    spy.mockRestore();
  }
});
