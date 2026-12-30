import "server-only";
import { getCurrentUser } from "@/lib/organizations";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Json } from "@/types/database.types";

type Intent = {
  org: string;
  lead: string;
  conversation: string;
  channel: string;
  recipient: string;
} & (
  | { kind: "agent"; version: number; event: string }
  | { kind: "template"; version: number; campaign: string }
  | { kind: "initial"; approved: true; actor: string; campaign: string }
  | { kind: "reply"; approved: true; actor: string; event: string; body: string }
);

export type Dispatch = Intent & { attempt: string };

export async function approvingUser() {
  return (await getCurrentUser())?.id;
}

// Only server-constructed requests cross this boundary. Never pass form data
// or model output as a policy object.
async function guard(request: Json): Promise<string> {
  try {
    const db = createAdminClient();
    if (db) {
      const { data, error } = await db.rpc("communication_guard", { request });
      if (!error && data) return data;
    }
  } catch {
    // Includes unavailable credentials and transport failures.
  }
  return "verification_unavailable";
}

export async function checkCommunication(intent: Intent): Promise<string | null> {
  const reason = await guard({ ...intent, mode: "check" });
  return reason === "ok" ? null : "Communication blocked — " + reason.replaceAll("_", " ") + ".";
}

export async function recordPermission(org: string, actor: string, channel: string, recipient: string, state: string, evidence: string) {
  return (await guard({ mode: "permission", org, actor, channel, recipient, state, evidence })) === "ok";
}

export async function recordRefusal(org: string, channel: string, recipient: string, event: string, text: string, rejectedIntent = false) {
  const withdrawal = /\b(stop|unsubscribe|opt[\s-]?out|remove me|cancel subscription|don['’]?t (?:contact|email|message|text)|do not (?:contact|email|message|text)|no more (?:messages|emails)|leave me alone)\b/i.test(text);
  const rejected = rejectedIntent || /\b(not interested|no thanks|no thank you|no longer interested|wrong number|not for me)\b/i.test(text) || /^\s*no[.!]?\s*$/i.test(text);
  if (!withdrawal && !rejected) return "continue";
  const result = await guard({ mode: "optout", org, channel, recipient, evidence: event, state: withdrawal ? "withdrawn" : "rejected" });
  return result === "ok" ? "blocked" : "error";
}

export function inboundTime(milliseconds: number) {
  return Number.isFinite(milliseconds) && milliseconds > 0 && milliseconds <= Date.now() ? new Date(milliseconds).toISOString() : null;
}

type Result = { ok: true; messageId: string } | { ok: false; code: string; message: string };
type Block = { ok: false; code: "send_failed"; message: string };

// Called after credential lookup, immediately before fetch. A crash after
// claim leaves a non-retryable submitting receipt, even if finalization fails.
export async function guardedSend<T extends Result>(
  dispatch: Dispatch,
  target: { organizationId: string; to: string; channel: "email" | "whatsapp"; body: string; subject?: string; template?: string; language?: string },
  submit: () => Promise<T>
): Promise<T | Block> {
  if (!dispatch || dispatch.org !== target.organizationId || dispatch.channel !== target.channel ||
      dispatch.recipient !== target.to || (dispatch.kind === "template") !== Boolean(target.template) ||
      (dispatch.kind === "reply" && dispatch.body !== target.body)) {
    return { ok: false, code: "send_failed", message: "Communication target changed." };
  }
  const reason = await guard({ ...dispatch, body: target.body, subject: target.subject, template: target.template, language: target.language, mode: "claim" });
  if (reason !== "ok") return { ok: false, code: "send_failed", message: "Communication blocked — " + reason.replaceAll("_", " ") + "." };

  let result: T | Block;
  try {
    result = await submit();
  } catch {
    result = { ok: false, code: "send_failed", message: "Delivery could not be confirmed." };
  }
  const outcome = result.ok ? "sent" :
    ["outside_window", "invalid_recipient", "reauth_required", "rate_limited"].includes(result.code) ? "declined" : "uncertain";
  await guard({ mode: "finish", org: dispatch.org, attempt: dispatch.attempt, outcome, providerId: result.ok ? result.messageId : null });
  if (outcome === "uncertain") {
    return { ...result, message: "Delivery is uncertain. Check the provider before any retry." };
  }
  return result;
}
