import { AiError, parseRetryAfterMs } from "@/lib/ai/errors";
import type { AiCompletionRequest, AiCompletionResponse, AiProviderName, AiToolDefinition } from "@/lib/ai/types";

// OpenRouter, Hugging Face's Inference Providers router, and Groq all speak
// the same OpenAI-compatible chat-completions wire format. This module is
// the single place that talks HTTP and parses that format, so none of the
// three provider adapters duplicate request-building or error-mapping logic.

export type OpenAiCompatibleConfig = {
  providerName: AiProviderName;
  /** Full chat-completions URL, e.g. https://openrouter.ai/api/v1/chat/completions */
  baseUrl: string;
  apiKey: string;
  defaultModel: string;
  extraHeaders?: Record<string, string>;
  /** Extra provider-specific fields merged into the request body, e.g. OpenRouter's `reasoning` cap. */
  extraBody?: Record<string, unknown>;
};

type OpenAiCompatibleToolCall = {
  id: string;
  function?: { name?: string; arguments?: string };
};

type OpenAiCompatibleChatResponse = {
  id?: string;
  model?: string;
  choices?: {
    message?: { content?: string | null; tool_calls?: OpenAiCompatibleToolCall[] };
    finish_reason?: string | null;
  }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    cost?: number;
  };
  /**
   * OpenRouter (and providers behind it) sometimes report a failure this
   * way instead of a non-2xx HTTP status — e.g. HTTP 200 with body
   * {"error":{"message":"Upstream error from Nvidia: Service temporarily
   * overloaded","code":502}} when the underlying model host is down.
   * Checked explicitly below so this surfaces as the real error instead
   * of silently falling through to "empty completion".
   */
  error?: { message?: string; code?: number | string };
};

function toOpenAiToolSchema(tools: AiToolDefinition[]) {
  return tools.map((tool) => ({
    type: "function" as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

/**
 * Maps our provider-agnostic AiMessage onto the OpenAI-compatible wire
 * format. Only role:"tool" and an assistant message carrying toolCalls need
 * special shaping — everything else passes through as {role, content}.
 */
function toWireMessage(message: AiCompletionRequest["messages"][number]) {
  if (message.role === "tool") {
    return { role: "tool" as const, tool_call_id: message.toolCallId, content: message.content };
  }
  if (message.role === "assistant" && message.toolCalls && message.toolCalls.length > 0) {
    return {
      role: "assistant" as const,
      content: message.content || null,
      tool_calls: message.toolCalls.map((call) => ({
        id: call.id,
        type: "function" as const,
        function: { name: call.name, arguments: call.arguments },
      })),
    };
  }
  return { role: message.role, content: message.content };
}

/** Shared by both a real non-2xx HTTP status and an error code embedded in an HTTP-200 body. */
function mapErrorCodeToAiError(provider: AiProviderName, code: number, message: string): AiError {
  const details = message;
  message = provider + " HTTP " + code;
  if (code === 402 || /insufficient (?:funds|credits)|more credits|credit balance/i.test(details)) return new AiError({ code: "insufficient_credits", provider, message, statusCode: code });
  if (code === 403) return new AiError({ code: "access_denied", provider, message, statusCode: code });
  if (code === 401) {
    return new AiError({ code: "invalid_api_key", provider, message, statusCode: code });
  }
  if (code === 404 || (code === 400 && /model.*(unavailable|not found|not a valid|does not exist)|invalid model/i.test(details))) {
    return new AiError({ code: "model_not_found", provider, message, statusCode: code });
  }
  if (code === 413 || (code === 429 && /request too large|exceeds (the )?(maximum|limit)/i.test(details)) || (code === 400 && /context length|token limit/i.test(details))) return new AiError({ code: "token_limit", provider, message, statusCode: code });
  if (code === 408) return new AiError({ code: "timeout", provider, message, statusCode: code });
  if (code === 429) {
    return new AiError({
      code: "rate_limited",
      provider,
      message,
      statusCode: code,
      retryAfterMs: parseRetryAfterMs(details),
    });
  }
  if (code >= 500) {
    return new AiError({ code: "provider_unavailable", provider, message, statusCode: code });
  }
  return new AiError({ code: code >= 400 ? "invalid_request" : "unknown", provider, message, statusCode: code });
}

/**
 * Providers enforcing JSON mode server-side reject the *request* when the
 * model fails to close a valid JSON document — Groq returns HTTP 400 with
 * code "json_validate_failed" and a failed_generation of "max completion
 * tokens reached before generating a valid document". A plain 400 maps to
 * `unknown`, which is not retryable, so a single such hiccup permanently
 * failed the whole run (observed killing real Lead Discovery runs). It is
 * really the same transient generation problem as an empty completion, so
 * it maps to malformed_response, which the existing retry path covers.
 */
function isTransientJsonGenerationFailure(status: number, bodyText: string): boolean {
  return status === 400 && /json_validate_failed|failed to generate json/i.test(bodyText);
}

function mapHttpErrorToAiError(provider: AiProviderName, status: number, bodyText: string): AiError {
  const snippet = bodyText.slice(0, 1500);
  const message = `${provider} returned HTTP ${status}: ${snippet}`;

  if (isTransientJsonGenerationFailure(status, bodyText)) {
    return new AiError({ code: "malformed_response", provider, message: provider + " JSON generation failed", statusCode: status });
  }

  return mapErrorCodeToAiError(provider, status, message);
}

/**
 * Reads the response body as text exactly once. The same AbortSignal that
 * guards the initial fetch() call keeps governing the response afterward —
 * it can still fire while we're reading a body that's slow to fully arrive
 * (e.g. a large/reasoning model still generating), even though fetch()
 * itself already resolved with a 200 and real headers. That aborted read
 * previously fell through to a bare catch-and-return-"", which is
 * indistinguishable from a genuinely empty body: JSON.parse("") then throws
 * and the caller reports "malformed_response ... (empty)" — a real timeout
 * misreported as a different failure, with a body snippet that's a lie
 * (empty because the read was cut off, not because the response was empty).
 * Detected here and re-thrown as the same `timeout` AiError the pre-body
 * abort path already produces, so telemetry names the real cause. Any other
 * read failure (e.g. a connection reset mid-body) still degrades to "" —
 * there's nothing more specific to report for that.
 */
async function readResponseBody(response: Response, provider: AiProviderName, timeoutMs: number): Promise<string> {
  try {
    return await response.text();
  } catch (cause) {
    if (cause instanceof Error && cause.name === "TimeoutError") {
      throw new AiError({
        code: "timeout",
        provider,
        message: `${provider} request timed out after ${timeoutMs}ms while reading the response body`,
        cause,
      });
    }
    return "";
  }
}

export async function callOpenAiCompatibleChat(
  cfg: OpenAiCompatibleConfig,
  request: AiCompletionRequest
): Promise<AiCompletionResponse> {
  const model = request.model ?? cfg.defaultModel;
  const timeoutMs = Math.max(1, Math.floor(request.timeoutMs ?? 20_000));
  const startedAt = Date.now();

  let response: Response;
  try {
    response = await fetch(cfg.baseUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json",
        ...cfg.extraHeaders,
      },
      body: JSON.stringify({
        model,
        messages: request.messages.map(toWireMessage),
        max_tokens: request.maxTokens ?? 200,
        temperature: request.temperature ?? 0.6,
        // Explicit, not just relying on the provider's default — this
        // module only ever reads the body as a single JSON object
        // (see below), so a streamed (SSE) response would already fail
        // to parse. Forcing this off removes streaming as a variable
        // when diagnosing a malformed_response failure.
        stream: false,
        ...(request.tools && request.tools.length > 0 ? { tools: toOpenAiToolSchema(request.tools) } : {}),
        ...(request.responseFormat === "json" && model !== "nvidia/nemotron-3-ultra-550b-a55b:free" ? { response_format: { type: "json_object" } } : {}),
        ...cfg.extraBody,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (cause) {
    const isTimeout = cause instanceof Error && cause.name === "TimeoutError";
    throw new AiError({
      code: isTimeout ? "timeout" : "network_error",
      provider: cfg.providerName,
      message: isTimeout
        ? `${cfg.providerName} request timed out after ${timeoutMs}ms`
        : `${cfg.providerName} could not be reached`,
      cause,
    });
  }

  const rawBody = await readResponseBody(response, cfg.providerName, timeoutMs);
  const latencyMs = Date.now() - startedAt;
  const contentType = response.headers.get("content-type")?.split(";")[0] ?? "unknown";
  const diagnostics = "HTTP " + response.status + ", content-type: " + contentType + ", model requested: " + model;
  function withHeaders(error: AiError) {
    const value = response.headers.get("retry-after");
    if (!value || !error.retryable) return error;
    const wait = /^\d+(\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
    if (!Number.isFinite(wait) || wait < 0) return error;
    return new AiError({ code: error.code, provider: error.provider, statusCode: error.statusCode, message: error.message, retryAfterMs: Math.ceil(wait) });
  }
  if (!response.ok) throw withHeaders(mapHttpErrorToAiError(cfg.providerName, response.status, rawBody));
  let data: OpenAiCompatibleChatResponse;
  try {
    data = JSON.parse(rawBody);
    if (!data || typeof data !== "object") throw Error();
  } catch {
    throw new AiError({ code: "malformed_response", provider: cfg.providerName, message: diagnostics });
  }
  if (data.error) {
    const code = Number(data.error.code);
    throw withHeaders(mapErrorCodeToAiError(cfg.providerName, Number.isInteger(code) ? code : 0, data.error.message ?? ""));
  }
  const choice = data.choices?.[0];
  const text = typeof choice?.message?.content === "string" ? choice.message.content.trim() || null : null;
  const toolCalls = (Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls : []).filter((call) => call && typeof call.id === "string").map((call) => ({
    id: call.id,
    name: call.function?.name ?? "",
    arguments: call.function?.arguments ?? "{}",
  }));

  if (!text && toolCalls.length === 0) {
    // Never expose upstream bodies, including echoed prompts and credentials.
    throw new AiError({
      code: "malformed_response",
      provider: cfg.providerName,
      message: `${cfg.providerName} returned an empty completion. ${diagnostics}`,
    });
  }

  const actual = typeof data.model === "string" && /^[a-z0-9._~:/-]{1,180}$/i.test(data.model.trim()) ? data.model.trim() : null;
  const tokens = (value?: number) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
  return {
    text,
    provider: cfg.providerName,
    model: actual ?? model,
    reportedModel: actual !== null,
    finishReason: choice?.finish_reason ?? null,
    usage: {
      ...(typeof data.usage?.cost === "number" && Number.isFinite(data.usage.cost) && data.usage.cost >= 0 ? { costUsd: data.usage.cost } : {}),
      inputTokens: tokens(data.usage?.prompt_tokens),
      outputTokens: tokens(data.usage?.completion_tokens),
      totalTokens: tokens(data.usage?.total_tokens),
    },
    toolCalls,
    requestId: data.id ?? null,
    latencyMs,
  };
}
