import type { AiProviderName } from "@/lib/ai/types";

import type { AiErrorCode } from "./errors";

const unavailable = new Map<string, { until: number; code: AiErrorCode }>();

export function routeError(key: string, code?: AiErrorCode) {
  if (code && ["model_not_found", "invalid_api_key", "access_denied", "insufficient_credits"].includes(code)) {
    unavailable.set(key, { until: Date.now() + 60_000, code });
  }
  const cached = unavailable.get(key);
  if (cached && cached.until > Date.now()) return cached.code;
  unavailable.delete(key);
}

const cooldownUntilMs = new Map<AiProviderName, number>();

/** A short wait is local. Longer windows remain in force and skip the provider. */
const MAX_COOLDOWN_WAIT_MS = 3000;
/** Used when a rate-limited failure didn't carry a provider-stated wait. */
const DEFAULT_COOLDOWN_MS = 1500;

/** Call when a provider call has just failed with AiErrorCode "rate_limited". */
export function recordProviderRateLimit(provider: AiProviderName, retryAfterMs?: number): void {
  const wait = retryAfterMs && retryAfterMs > 0 ? retryAfterMs : DEFAULT_COOLDOWN_MS;
  const until = Date.now() + wait;
  const existing = cooldownUntilMs.get(provider) ?? 0;
  // Only ever extends an existing cooldown, never shortens one a more
  // specific (or more recent) failure already set.
  if (until > existing) cooldownUntilMs.set(provider, until);
}

/** How long (ms, >= 0) a caller about to hit this provider should wait first. 0 means no known active cooldown. */
export function getProviderCooldownMs(provider: AiProviderName): number {
  const until = cooldownUntilMs.get(provider);
  if (!until) return 0;
  return Math.min(MAX_COOLDOWN_WAIT_MS, Math.max(0, until - Date.now()));
}

/** Test-only: clears all recorded cooldowns so one test's rate-limit scenario never leaks into the next. */
export function resetRateLimitGuard(): void {
  cooldownUntilMs.clear();
  unavailable.clear();
}

export function remainingCooldown(provider: AiProviderName) {
  return Math.max(0, (cooldownUntilMs.get(provider) ?? 0) - Date.now());
}
