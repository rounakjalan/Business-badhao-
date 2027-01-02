import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_OPENROUTER_MODEL, OpenRouterProvider } from "@/lib/ai/providers/openrouter";
import type { AiCompletionRequest } from "@/lib/ai/types";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const baseRequest: AiCompletionRequest = {
  messages: [
    { role: "system", content: "system" },
    { role: "user", content: "hello" },
  ],
};

describe("OpenRouterProvider", () => {
  beforeEach(() => {
    process.env.OPENROUTER_API_KEY = "test-key";
    delete process.env.OPENROUTER_MODEL;
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_MODEL;
    vi.unstubAllGlobals();
  });

  it("is not configured without an API key", () => {
    delete process.env.OPENROUTER_API_KEY;
    expect(new OpenRouterProvider().isConfigured()).toBe(false);
  });

  it("throws not_configured instead of calling fetch when the API key is missing", async () => {
    delete process.env.OPENROUTER_API_KEY;
    const provider = new OpenRouterProvider();
    await expect(provider.complete(baseRequest)).rejects.toMatchObject({ code: "not_configured" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("uses the default Nemotron 3 Ultra free model when OPENROUTER_MODEL is unset", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse(200, {
        id: "req-1",
        model: DEFAULT_OPENROUTER_MODEL,
        choices: [{ message: { content: "hi there" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      })
    );

    const response = await new OpenRouterProvider().complete(baseRequest);

    expect(response.text).toBe("hi there");
    expect(response.provider).toBe("openrouter");
    expect(response.model).toBe(DEFAULT_OPENROUTER_MODEL);
    expect(response.usage).toEqual({ inputTokens: 10, outputTokens: 5, totalTokens: 15 });
    expect(response.requestId).toBe("req-1");

    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
    const sentBody = JSON.parse((init as RequestInit).body as string);
    expect(sentBody.model).toBe(DEFAULT_OPENROUTER_MODEL);
    expect(sentBody.stream).toBe(false);
  });

  it("caps reasoning effort so a reasoning model can't spend the whole token budget on reasoning", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse(200, { choices: [{ message: { content: "hi there" } }] }));

    await new OpenRouterProvider().complete(baseRequest);

    const [, init] = vi.mocked(fetch).mock.calls[0];
    const sentBody = JSON.parse((init as RequestInit).body as string);
    expect(sentBody.reasoning).toEqual({ effort: "low" });
  });

  it("respects a caller's explicit reasoningEffort override instead of the default 'low' — needed for a model whose published spec doesn't support 'low' (e.g. NVIDIA Nemotron 3 Ultra, which only supports 'medium'/'high')", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse(200, { choices: [{ message: { content: "hi there" } }] }));

    await new OpenRouterProvider().complete({ ...baseRequest, reasoningEffort: "medium" });

    const [, init] = vi.mocked(fetch).mock.calls[0];
    const sentBody = JSON.parse((init as RequestInit).body as string);
    expect(sentBody.reasoning).toEqual({ effort: "medium" });
  });

  it("respects an explicit OPENROUTER_MODEL override", async () => {
    process.env.OPENROUTER_MODEL = "nousresearch/hermes-3-llama-3.1-70b";
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse(200, { choices: [{ message: { content: "ok" } }] })
    );

    await new OpenRouterProvider().complete(baseRequest);

    const [, init] = vi.mocked(fetch).mock.calls[0];
    const sentBody = JSON.parse((init as RequestInit).body as string);
    expect(sentBody.model).toBe("nousresearch/hermes-3-llama-3.1-70b");
  });

  it.each([
    [401, "invalid_api_key"],
    [403, "access_denied"],
    [404, "model_not_found"],
    [429, "rate_limited"],
    [500, "provider_unavailable"],
    [503, "provider_unavailable"],
    [418, "invalid_request"],
  ] as const)("maps HTTP %i to AiError code %s", async (status, expectedCode) => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response("provider error body", { status }));

    await expect(new OpenRouterProvider().complete(baseRequest)).rejects.toMatchObject({
      code: expectedCode,
      provider: "openrouter",
    });
  });

  it("maps a network failure to network_error", async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new Error("fetch failed"));
    await expect(new OpenRouterProvider().complete(baseRequest)).rejects.toMatchObject({ code: "network_error" });
  });

  it("maps an AbortSignal timeout to a timeout error", async () => {
    const timeoutError = new Error("The operation was aborted due to timeout");
    timeoutError.name = "TimeoutError";
    vi.mocked(fetch).mockRejectedValueOnce(timeoutError);
    await expect(new OpenRouterProvider().complete(baseRequest)).rejects.toMatchObject({ code: "timeout" });
  });

  it("maps a body read aborted after headers arrive to a timeout error, not malformed_response", async () => {
    // Reproduces a real production failure: fetch() resolves with a 200 and
    // real headers before the AbortSignal fires, but reading the body then
    // aborts because the model was still generating. Previously this fell
    // through a bare catch to "", making JSON.parse("") throw and the whole
    // thing get reported as "malformed_response ... Raw body: (empty)" — a
    // real timeout disguised as a different failure with a fabricated body.
    const timeoutError = new Error("The operation was aborted due to timeout");
    timeoutError.name = "TimeoutError";
    const abortedBodyResponse = {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      text: vi.fn().mockRejectedValue(timeoutError),
    } as unknown as Response;
    vi.mocked(fetch).mockResolvedValueOnce(abortedBodyResponse);

    await expect(new OpenRouterProvider().complete(baseRequest)).rejects.toMatchObject({ code: "timeout" });
  });

  it("treats an empty completion as a malformed response", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse(200, { choices: [{ message: { content: "" } }] }));
    await expect(new OpenRouterProvider().complete(baseRequest)).rejects.toMatchObject({ code: "malformed_response" });
  });

  it("treats unparsable JSON as a malformed response, and preserves the raw evidence instead of discarding it", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response("<html>upstream error</html>", { status: 200, headers: { "content-type": "text/html" } })
    );

    await expect(new OpenRouterProvider().complete(baseRequest)).rejects.toMatchObject({
      code: "malformed_response",
      message: expect.stringContaining("HTTP 200"),
    });
  });

  it("captures status, content-type, requested model, without raw body in the malformed-response error message", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response("<html>upstream error</html>", { status: 200, headers: { "content-type": "text/html" } })
    );

    const error = await new OpenRouterProvider().complete(baseRequest).catch((e) => e);

    expect(error.message).toContain("HTTP 200");
    expect(error.message).toContain("content-type: text/html");
    expect(error.message).toContain(`model requested: ${DEFAULT_OPENROUTER_MODEL}`);
    expect(error.message).not.toContain("<html>upstream error</html>");
  });

  it("captures diagnostics for an empty completion too, not just unparsable JSON", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse(200, { choices: [{ message: { content: "" } }] })
    );

    const error = await new OpenRouterProvider().complete(baseRequest).catch((e) => e);

    expect(error.code).toBe("malformed_response");
    expect(error.message).toContain("HTTP 200");
    expect(error.message).toContain(`model requested: ${DEFAULT_OPENROUTER_MODEL}`);
  });

  it("classifies an upstream error embedded in an HTTP 200 body by its embedded code, instead of treating it as an empty completion", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse(200, { error: { message: "Upstream error from Nvidia: Service temporarily overloaded", code: 502 } })
    );

    const error = await new OpenRouterProvider().complete(baseRequest).catch((e) => e);

    expect(error.code).toBe("provider_unavailable");
    expect(error.message).toContain("HTTP 502");
    expect(error.message).not.toContain("Upstream error from Nvidia: Service temporarily overloaded");
  });

  it("falls back to unknown for an embedded error with a non-numeric code", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse(200, { error: { message: "insufficient_quota" } }));

    await expect(new OpenRouterProvider().complete(baseRequest)).rejects.toMatchObject({ code: "unknown" });
  });

  it("normalizes tool calls when the model returns them", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse(200, {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [{ id: "call_1", function: { name: "lookup_lead", arguments: '{"leadId":"123"}' } }],
            },
            finish_reason: "tool_calls",
          },
        ],
      })
    );

    const response = await new OpenRouterProvider().complete(baseRequest);
    expect(response.toolCalls).toEqual([{ id: "call_1", name: "lookup_lead", arguments: '{"leadId":"123"}' }]);
    expect(response.finishReason).toBe("tool_calls");
  });

  it("serializes a tool-call round-trip (assistant toolCalls + a tool-result message) in OpenAI wire format", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse(200, { choices: [{ message: { content: "done" } }] }));

    await new OpenRouterProvider().complete({
      messages: [
        { role: "system", content: "system" },
        { role: "user", content: "who should I follow up with?" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "call_1", name: "lookup_lead", arguments: '{"leadId":"lead-1"}' }],
        },
        { role: "tool", toolCallId: "call_1", content: '{"ok":true,"data":{"current_score":82}}' },
      ],
    });

    const [, init] = vi.mocked(fetch).mock.calls[0];
    const sentBody = JSON.parse((init as RequestInit).body as string);

    expect(sentBody.messages[2]).toEqual({
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup_lead", arguments: '{"leadId":"lead-1"}' } }],
    });
    expect(sentBody.messages[3]).toEqual({ role: "tool", tool_call_id: "call_1", content: '{"ok":true,"data":{"current_score":82}}' });
  });
});
