import { createAdminClient } from "@/lib/supabase/admin";
import { recordProviderRateLimit } from "./rate-limit-guard";
import type { AiProviderName } from "./types";

// Shared backpressure is best effort. A missing service client or database
// outage leaves the local gate in place. Never send prompts to the coordinator.
export async function syncProviderWindow(provider: AiProviderName, deadline: number, delay?: number) {
  const available = Math.floor(deadline - Date.now());
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY || available < 250) return;
  try {
    const db = createAdminClient();
    if (!db) return;
    const signal = AbortSignal.timeout(Math.min(available, 1000));
    if (delay !== undefined) {
      const until = new Date(Date.now() + Math.min(delay, 86_400_000)).toISOString();
      await db.from("ai_provider_windows").update({ until_at: until }).eq("route", provider)
        .lt("until_at", until).abortSignal(signal);
    } else {
      const { data } = await db.from("ai_provider_windows").select("until_at")
        .eq("route", provider).abortSignal(signal).maybeSingle();
      const remaining = Date.parse(data?.until_at ?? "") - Date.now();
      if (remaining > 0) recordProviderRateLimit(provider, remaining);
    }
  } catch {
    // The per-instance rate limiter still applies.
  }
}
