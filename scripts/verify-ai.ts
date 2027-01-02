import { createAdminClient } from "@/lib/supabase/admin";
import { getAiConfig } from "@/lib/ai/config";
import { runHermesCompletion, type HermesRequest } from "@/lib/ai/hermes/hermes-service";
import { DEFAULT_OPENROUTER_MODEL } from "@/lib/ai/providers/openrouter";
import { ExtractionResponseSchema, FinalValidationSchema, FINAL_VALIDATION_SYSTEM_PROMPT, REVIEW_MODELS, validateReview } from "@/lib/ai/agents/discovery";
import { parseAiJson } from "@/lib/ai/schema";
import type { AiUsage } from "@/lib/ai/types";

// Four fixed routes at most. No retry, search, organization, customer,
// automated workflow, provider switching or paid OpenRouter model.
export async function verify() {
  const claim = await createAdminClient()?.rpc("claim_phase4_probe");
  if (claim?.data !== true) return console.log("[phase4] gate closed");
  const config = getAiConfig();
  const groq = "openai/gpt-oss-120b";
  const safeModel = (model?: string) => model && [DEFAULT_OPENROUTER_MODEL, groq, ...REVIEW_MODELS]
    .some((id) => id.split(":")[0] === model.split(":")[0]) ? model : "other";
  const summary = (data: object) => console.log("[phase4] " + JSON.stringify(data));
  summary({ ...config, openrouter: safeModel(process.env.OPENROUTER_MODEL || DEFAULT_OPENROUTER_MODEL),
    groq: safeModel(process.env.GROQ_MODEL), huggingfaceConfigured: Boolean(process.env.HUGGINGFACE_MODEL && process.env.HUGGINGFACE_API_KEY) });
  process.env.AI_MAX_RETRIES = "0";
  const example = {
    companyName: "Orchid Example", industry: "Retail", businessType: "Bookshop", location: "Pune",
    website: null, email: null, phone: null, sourceUrl: "https://example.invalid/a",
    evidenceSnippet: "Orchid Example is a bookshop in Pune.", matchedIcpCriteria: ["Bookshop"], searchQuery: "Pune bookshops",
  };
  const start = Date.now();
  const call = async (label: string, args: Pick<HermesRequest, "model" | "systemPrompt" | "userPrompt" | "validateOutput" | "extractedBy" | "reviewerFallback">) => {
    const provider = label === "groq" ? "groq" : "openrouter";
    let usage: AiUsage | undefined;
    let submitted = 0;
    const before = Date.now();
    const response = await runHermesCompletion({
      ...args, organizationId: null, modelProviders: [provider], taskType: "LEAD_DISCOVERY",
      agentType: args.extractedBy ? "lead_discovery_hermes_review" : "lead_discovery_extraction",
      responseFormat: "json", temperature: 0.1, maxTokens: 1000, timeoutMs: 30000, deadlineMs: start + 110000,
      reasoningEffort: args.extractedBy ? "low" : "medium", onSubmit: () => { submitted++; }, onUsage: (value) => { usage = value; },
    });
    summary({ label, submitted, requested: args.model, ms: Date.now() - before, actual: response.ok ? safeModel(response.model) : null,
      status: response.ok ? "validated" : response.code, costUsd: usage?.costUsd ?? null, input: usage?.inputTokens, output: usage?.outputTokens });
    return response;
  };
  const extraction = {
    systemPrompt: "Extract the one synthetic business from the evidence. Return only a JSON object shaped exactly like the supplied example. Preserve the supplied fields.",
    userPrompt: example.evidenceSnippet + " JSON example " + JSON.stringify({ prospects: [example] }),
    validateOutput(text: string) {
      const parsed = parseAiJson(text, ExtractionResponseSchema);
      return parsed.ok && parsed.data.prospects.length === 1 && parsed.data.prospects[0].companyName === example.companyName;
    },
  };
  const primary = await call("nemotron", { ...extraction, model: DEFAULT_OPENROUTER_MODEL });
  const fallback = process.env.GROQ_MODEL?.trim() === groq ? await call("groq", { ...extraction, model: groq }) : null;
  const source = primary.ok && safeModel(primary.model) !== "other" ? primary : fallback;
  if (!source?.ok || safeModel(source.model) === "other") return;
  if (!primary.ok && ["invalid_api_key", "insufficient_credits", "rate_limited"].includes(primary.code)) return;
  const parsed = parseAiJson(source.text, ExtractionResponseSchema);
  if (!parsed.ok) return;
  const candidates = [...parsed.data.prospects, { ...example, companyName: "Unsupported Example", sourceUrl: "https://example.invalid/missing" }];
  for (const [index, model] of REVIEW_MODELS.entries()) {
    const result = await call(index ? "review-fallback" : "review", {
      model, extractedBy: source.model, reviewerFallback: index === 1, systemPrompt: FINAL_VALIDATION_SYSTEM_PROMPT,
      userPrompt: "ICP: Pune bookshops. Evidence: " + example.sourceUrl + " " + example.evidenceSnippet + "\nCandidates: " + JSON.stringify(candidates),
      validateOutput(text) {
        const accepted = parseAiJson(text, FinalValidationSchema);
        return validateReview(text, candidates) && accepted.ok && accepted.data.accepted.length === 1 &&
          accepted.data.accepted[0].companyName === example.companyName;
      },
    });
    if (!result.ok && ["invalid_api_key", "insufficient_credits", "invalid_request", "rate_limited"].includes(result.code)) break;
  }
}
