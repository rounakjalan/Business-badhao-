import type { SupabaseClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import type { Database } from "@/types/database.types";

export async function recordModelUsage(params: {
  organizationId: string | null;
  agentRunId: string | null;
  provider: string;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd?: number | null;
  /**
   * Scheduled work has no signed-in user, so the default cookie-based
   * client's insert is silently rejected by RLS (model_usage's INSERT
   * policy requires role:authenticated + is_org_member) — every AI call
   * still succeeds, only its own usage row goes missing. Callers running
   * outside a request with a real session (the cron pipeline) must pass
   * their own service-role client here, the same one createAgentRun
   * already accepts for the same reason.
   */
  client?: SupabaseClient<Database>;
}): Promise<void> {
  if (!params.organizationId) return;

  try {
    const supabase = params.client ?? (await createClient());
    const { error } = await supabase.from("model_usage").insert({
      organization_id: params.organizationId,
      agent_run_id: params.agentRunId,
      provider: params.provider,
      model: params.model,
      input_tokens: params.inputTokens,
      output_tokens: params.outputTokens,
      cost_usd: params.costUsd ?? null,
      cost_source: params.costUsd == null ? "unknown" : "provider",
    });

    if (error) {
      console.error("[ai] failed to record model_usage");
    }
  } catch {
    console.error("[ai] failed to record model_usage");
  }
}
