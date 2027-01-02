import { AsyncLocalStorage } from "node:async_hooks";
import { AiError } from "./errors";
import { remainingCooldown } from "./rate-limit-guard";
import type { AiProviderName } from "./types";

export const executionDeadline = new AsyncLocalStorage<number>();
const inFlight = new Map<AiProviderName, number>();

// Limit overlapping calls in one warm instance. Never hold a slot while
// waiting on a sibling's retry window or during tool execution.
export async function inProviderSlot<T>(provider: AiProviderName, deadline: number, send: (remaining: number) => Promise<T>): Promise<T> {
  for (;;) {
    const remaining = deadline - Date.now();
    const cooldown = remainingCooldown(provider);
    if (remaining < 250) throw new AiError({ code: "timeout", provider, message: "Budget exhausted" });
    if (cooldown > 3_000 || cooldown + 250 >= remaining) {
      throw new AiError({ code: "rate_limited", provider, message: "Provider cooling down", retryAfterMs: cooldown });
    }
    const active = inFlight.get(provider) ?? 0;
    if (!cooldown && active < 2) {
      inFlight.set(provider, active + 1);
      try {
        return await send(remaining);
      } finally {
        inFlight.set(provider, (inFlight.get(provider) ?? 1) - 1);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, cooldown || 30));
  }
}
