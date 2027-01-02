import type { SupabaseClient } from "@supabase/supabase-js";
import { getAiConfig } from "@/lib/ai/config";
import { AiError, type AiErrorCode } from "@/lib/ai/errors";
import { syncProviderWindow } from "@/lib/ai/provider-windows";
import { executionDeadline, inProviderSlot } from "@/lib/ai/budget";
import { independentModels, sameModel } from "@/lib/ai/router/model-router";
import { createProvider } from "@/lib/ai/providers/registry";
import { recordProviderRateLimit, routeError } from "@/lib/ai/rate-limit-guard";
import { withRetry } from "@/lib/ai/retry";
import { resolveRouting } from "@/lib/ai/router/model-router";
import type { AiTaskType } from "@/lib/ai/router/task-types";
import { executeTool, HERMES_TOOL_DEFINITIONS } from "@/lib/ai/tools/registry";
import { completeAgentRun, createAgentRun } from "@/lib/ai/tracking/agent-runs";
import { recordModelUsage } from "@/lib/ai/tracking/model-usage";
import type { AiCompletionRequest, AiCompletionResponse, AiMessage, AiProviderName } from "@/lib/ai/types";
import type { Database, Json } from "@/types/database.types";

/** Hard cap on tool-augmented follow-up calls per Hermes invocation (bounds both latency and provider cost). */
const MAX_TOOL_ROUNDS = 2;


/**
 * When request.enableTools is set, lets the model call read-only,
 * organization-scoped tools (src/lib/ai/tools/registry.ts) before
 * producing its final answer. Bounded to MAX_TOOL_ROUNDS follow-up calls;
 * once that's exhausted (or the model stops requesting tools), whatever
 * response came back — with or without text — is returned as-is, same as
 * a normal (non-tool) completion.
 */
async function runWithTools(
  send: (input: AiCompletionRequest) => Promise<AiCompletionResponse>,
  baseRequest: AiCompletionRequest,
  organizationId: string,
  provider: AiProviderName
): Promise<AiCompletionResponse> {
  let messages = baseRequest.messages;

  for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
    const response = await send({ ...baseRequest, messages, tools: HERMES_TOOL_DEFINITIONS });

    if (response.toolCalls.length === 0 || round === MAX_TOOL_ROUNDS) {
      return response;
    }

    const toolResultMessages: AiMessage[] = [];
    for (const call of response.toolCalls) {
      const result = await executeTool(organizationId, call.name, call.arguments);
      toolResultMessages.push({ role: "tool", toolCallId: call.id, content: JSON.stringify(result) });
    }

    messages = [
      ...messages,
      { role: "assistant", content: response.text ?? "", toolCalls: response.toolCalls },
      ...toolResultMessages,
    ];
  }

  // Unreachable — the loop always returns by round === MAX_TOOL_ROUNDS — but keeps TypeScript satisfied.
  throw new AiError({ code: "malformed_response", provider, message: "tool round loop exited without a response" });
}

export type HermesRequest = {
  /** null for actions that can happen before onboarding (e.g. an unauthenticated preview) — tracking is skipped in that case. */
  organizationId: string | null;
  /** Free-form label for agent_runs.agent_type, e.g. "ask_ai_sidekick". */
  agentType: string;
  /**
   * Supabase client used to write this call's agent_runs/model_usage
   * telemetry. Omit for any request made inside a real user session (the
   * default cookie-based client — createClient() — satisfies RLS via that
   * session automatically, exactly as before). Scheduled/cron work has no
   * signed-in user, so its default client's telemetry writes are silently
   * rejected by RLS (agent_runs/model_usage both require role:authenticated
   * + is_org_member) — the AI call itself still succeeds, only its own
   * telemetry row goes missing. A caller running outside a request with a
   * real session (the cron pipeline) must pass its own service-role client
   * here, the same one it already passes to createAgentRun for the parent
   * lead_discovery row.
   */
  client?: SupabaseClient<Database>;
  /** Drives provider/model selection via the Model Router — see src/lib/ai/router. */
  taskType: AiTaskType;
  systemPrompt: string;
  userPrompt: string;
  /**
   * Forces a specific model, overriding whatever taskType's routing/the
   * provider's configured default would otherwise pick — passed straight
   * through to AiCompletionRequest.model (see types.ts), which every
   * provider adapter already honors ahead of its own default. Exists for
   * callers that need a genuinely different model to actually run, not
   * just a different prompt against the usual one — e.g. an independent
   * second opinion where using the same model that produced the thing
   * being reviewed would defeat the point.
   */
  model?: string;
  /**
   * When `model` is set, restricts which provider(s) may be asked to serve
   * it, tried in the given order — ignored when `model` is not set. A
   * forced model id is usually only valid on the one provider whose
   * catalog actually contains it (an OpenRouter-hosted model id is
   * meaningless to Groq's own catalog, say), so without this the normal
   * task-routing fallback chain would retry the *same* model string
   * against a provider that was never going to have it, guaranteeing a
   * second, wasted failure instead of a genuine fallback. Every other
   * caller leaves this unset and gets the normal routing-driven
   * providerOrder, completely unchanged.
   */
  modelProviders?: AiProviderName[];
  /**
   * Names an explicit model for specific provider(s) in the routing chain,
   * without touching what any other provider in that same chain requests.
   * Unlike `model` (passed to every provider the chain tries, which is why
   * a forced model also needs `modelProviders` to stop a doomed retry
   * against a provider that never had it — see above), a provider with no
   * entry here keeps using its own configured default. Exists for a stage
   * whose intended model lives on only one particular provider (e.g.
   * Nemotron, OpenRouter's own configured default) but that should still
   * get an honest, automatic fallback to whatever the next configured
   * provider's own default model is — never silently asked for the first
   * provider's model id and guaranteed to fail there too.
   */
  modelByProvider?: Partial<Record<AiProviderName, string>>;
  maxTokens?: number;
  temperature?: number;
  /**
   * Overrides config.timeoutMs (the platform default, 20s) for this call
   * only. Exists for callers forcing a specific, larger/slower model (see
   * `model` above) that legitimately needs more wall-clock time to finish
   * generating than the default is sized for — every other caller leaves
   * this unset and gets the normal platform-wide timeout, unchanged.
   */
  timeoutMs?: number;
  /**
   * OpenRouter-specific reasoning-effort cap, passed straight through to
   * AiCompletionRequest.reasoningEffort (see its own doc comment) — ignored
   * by every other provider. Only OpenRouterProvider reads this, so it's
   * safe to pass unconditionally regardless of which provider ends up
   * serving the call. Every other caller leaves this unset and gets
   * OpenRouterProvider's own default ("low"), unchanged.
   */
  reasoningEffort?: "low" | "medium" | "high";
  /** Set to "json" for agents that parse the result with src/lib/ai/schema.ts. */
  responseFormat?: "text" | "json";
  /**
   * Lets the model call read-only lookup tools (src/lib/ai/tools/registry.ts)
   * before answering — see runWithTools. Requires organizationId to be set
   * (tools are always org-scoped); ignored otherwise. Not used by any of
   * the structured-JSON agents — they parse response.text against a zod
   * schema and a tool-call round would produce a different shape.
   */
  enableTools?: boolean;
  deadlineMs?: number;
  onSubmit?: () => void;
  onUsage?: (usage: AiCompletionResponse["usage"]) => void;
  validateOutput?: (text: string) => boolean;
  extractedBy?: string;
  reviewerFallback?: boolean;
};

export type HermesSuccess = {
  ok: true;
  text: string;
  provider: AiProviderName;
  model: string;
};

export type HermesFailure = {
  ok: false;
  code: AiErrorCode;
  /** Safe to show to an end user — never a raw provider error or secret. */
  message: string;
};

export type HermesResult = HermesSuccess | HermesFailure;

const USER_SAFE_MESSAGES: Record<AiErrorCode, string> = {
  insufficient_credits: "The provider has insufficient credits.",
  access_denied: "This account cannot access the requested model.",
  invalid_request: "The provider does not support this request.",
  token_limit: "The request exceeds the provider token limit.",
  not_independent: "Independent review could not be verified.",
  not_configured: "The AI assistant isn't connected yet.",
  invalid_api_key: "The AI provider rejected the configured credentials.",
  rate_limited: "The AI provider is rate-limiting requests right now — try again shortly.",
  timeout: "The AI provider took too long to respond. Try again.",
  provider_unavailable: "The AI provider is temporarily unavailable.",
  model_not_found: "The configured AI model is unavailable.",
  malformed_response: "The AI provider returned an unexpected response.",
  network_error: "Couldn't reach the AI provider. Try again in a moment.",
  unknown: "Something went wrong talking to the AI provider.",
};

/**
 * The single entry point every AI feature in Business Badhao calls through
 * — never a provider directly. Routes the request to a provider via the
 * Model Router (src/lib/ai/router), handles the explicit opt-in fallback,
 * retries for transient errors, and best-effort agent_runs/model_usage
 * tracking.
 *
 * UI / Server Action -> runHermesCompletion -> Model Router -> provider abstraction -> model
 */
export async function runHermesCompletion(request: HermesRequest): Promise<HermesResult> {
  const config = getAiConfig();
  const routed = resolveRouting(request.taskType, config);
  // A caller-restricted provider list for a forced model (see HermesRequest.modelProviders)
  // replaces the normal task-routing chain entirely — it exists specifically to stop that
  // chain from retrying a provider-specific model id against a provider that never had it.
  const providerOrder = request.model && request.modelProviders?.length ? request.modelProviders : routed.providerOrder;
  const preferredProvider = request.model && request.modelProviders?.length ? request.modelProviders[0] : routed.preferredProvider;
  // What this call actually intends to ask the preferred provider for —
  // recorded on agent_runs regardless of which provider (or model) ends up
  // really serving it, so a fallback is never indistinguishable from the
  // thing it stood in for (see modelByProvider's own doc comment above).
  const requestedModel = request.modelByProvider?.[preferredProvider] ?? request.model ?? null;

  const messages: AiMessage[] = [
    { role: "system", content: request.systemPrompt },
    { role: "user", content: request.userPrompt },
  ];

  const startedAt = Date.now();
  const deadline = Math.min(request.deadlineMs ?? Infinity, executionDeadline.getStore() ?? Infinity,
    startedAt + Math.min(90_000, request.timeoutMs ?? config.timeoutMs));
  const agentRun = await createAgentRun(request.organizationId, request.agentType, {
    taskType: request.taskType, preferredProvider, providerOrder, fallbackProvider: config.fallbackProvider,
  }, request.client);
  const attempts: Json[] = [];
  let retries = 0;
  let lastError: AiError | undefined;
  let requested = requestedModel;
  const reviewer = request.agentType === "lead_discovery_hermes_review";
  const common = () => ({
    taskType: request.taskType, requestedProvider: preferredProvider, requestedModel: requested,
    durationMs: Date.now() - startedAt, retries, attempts, stage: "gateway",
  });

  for (const [index, providerName] of providerOrder.entries()) {
    const provider = createProvider(providerName);
    const override = request.modelByProvider?.[providerName] ?? request.model;
    const target = override ?? provider.model ?? null;
    if (index === 0) requested = target;
    const fallback = index > 0 || Boolean(request.reviewerFallback);
    if (!provider.isConfigured()) {
      attempts.push({ provider: providerName, requestedModel: target, code: "not_configured" });
      lastError ??= new AiError({ code: "not_configured", provider: providerName, message: "Provider unavailable" });
      continue;
    }
    const key = providerName + "/" + target;
    const held = routeError(key);
    if (held) {
      attempts.push({ provider: providerName, requestedModel: target, code: held, submitted: false });
      lastError = new AiError({ provider: providerName, code: held, message: USER_SAFE_MESSAGES[held] });
      continue;
    }
    // Leave part of the shared deadline for a different route after a slow primary.
    const reserve = index + 1 < providerOrder.length || (reviewer && !fallback) ? Math.max(0, Math.floor((deadline - Date.now()) / 3)) : 0;
    const routeDeadline = deadline - reserve;
    await syncProviderWindow(providerName, routeDeadline);
    let lastResponse: AiCompletionResponse | undefined;
    try {
      const completion: AiCompletionRequest = {
        messages, model: override, maxTokens: request.maxTokens ?? 200, temperature: request.temperature ?? 0.6,
        reasoningEffort: request.reasoningEffort, responseFormat: request.responseFormat,
      };
      const send = async (input: AiCompletionRequest) => {
        let call = 0;
        return withRetry(async () => {
          if (call++) retries++;
          const before = Date.now();
          let submitted = false;
          try {
            const response = await inProviderSlot(providerName, routeDeadline, async (remaining) => {
              submitted = true;
              request.onSubmit?.();
              try {
                return await provider.complete({ ...input, timeoutMs: remaining });
              } catch (error) {
                if (error instanceof AiError && error.code === "rate_limited") {
                  recordProviderRateLimit(providerName, error.retryAfterMs);
                  await syncProviderWindow(providerName, deadline, error.retryAfterMs ?? 1500);
                }
                throw error;
              }
            });
            lastResponse = response;
            request.onUsage?.(response.usage);
            const actual = response.reportedModel === false ? "unknown" : response.model;
            attempts.push({ provider: response.provider, requestedModel: target, model: actual, fallback,
              durationMs: Date.now() - before, finishReason: response.finishReason,
              inputTokens: response.usage.inputTokens, outputTokens: response.usage.outputTokens, costUsd: response.usage.costUsd ?? null });
            await recordModelUsage({ organizationId: request.organizationId, agentRunId: agentRun?.id ?? null,
              provider: response.provider, model: actual, inputTokens: response.usage.inputTokens,
              outputTokens: response.usage.outputTokens, costUsd: response.usage.costUsd ?? null, client: request.client });
            return response;
          } catch (error) {
            attempts.push({ provider: providerName, requestedModel: target, fallback, submitted,
              durationMs: Date.now() - before, code: error instanceof AiError ? error.code : "unknown" });
            throw error;
          }
        }, reviewer ? 0 : config.maxRetries, routeDeadline);
      };
      const response = request.enableTools && request.organizationId
        ? await runWithTools(send, completion, request.organizationId, providerName)
        : await send(completion);
      const actual = response.reportedModel === false ? "unknown" : response.model;
      if (!response.text?.trim() || ["length", "error", "content_filter"].includes(response.finishReason ?? "") ||
          (request.validateOutput && !request.validateOutput(response.text))) {
        attempts.push({ provider: providerName, model: actual, validation: "failed", code: "malformed_response" });
        throw new AiError({ provider: providerName, code: "malformed_response", message: "Invalid output" });
      }
      if (reviewer && (!request.extractedBy || !independentModels(request.extractedBy, actual) ||
          !sameModel(actual, override ?? ""))) {
        throw new AiError({ provider: providerName, code: "not_independent", message: "Reviewer identity not verified" });
      }
      await completeAgentRun(agentRun, "completed", {
        ...common(), provider: response.provider, model: actual, finishReason: response.finishReason,
        latencyMs: response.latencyMs, usedFallback: fallback, validation: request.validateOutput ? "passed" : "not_requested",
        ...(reviewer ? { review: "verified", extractionModel: request.extractedBy } : {}),
      }, request.client);
      return { ok: true, text: response.text, provider: response.provider, model: actual };
    } catch (error) {
      lastError = error instanceof AiError ? error : new AiError({ code: "unknown", provider: providerName, message: "Provider error" });
      routeError(key, lastError.code);
      if (lastResponse && lastError.code === "not_independent") attempts.push({ provider: providerName, code: lastError.code });
      if (Date.now() + 250 >= deadline) break;
    }
  }
  const code = lastError?.code ?? "unknown";
  await completeAgentRun(agentRun, "failed", {
    ...common(), code, message: USER_SAFE_MESSAGES[code],
    validation: code === "malformed_response" ? "failed" : "not_completed",
    ...(reviewer ? { review: "unverified", extractionModel: request.extractedBy, usedFallback: Boolean(request.reviewerFallback) } : {}),
  }, request.client);
  return { ok: false, code, message: USER_SAFE_MESSAGES[code] };
}
