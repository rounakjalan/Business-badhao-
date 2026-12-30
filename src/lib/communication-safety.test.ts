import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { checkCommunication, inboundTime, recordRefusal, type Dispatch } from "./communication-safety";
import { sendGmailMessage } from "./gmail/send";
import { sendWhatsAppTemplateMessage } from "./whatsapp/send";

const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc }) }));
vi.mock("@/lib/organizations", () => ({ getCurrentUser: vi.fn() }));
vi.mock("@/lib/gmail/tokens", () => ({ getValidAccessToken: async () => ({ ok: true, accessToken: "fake", emailAddress: "a@example.test" }) }));
vi.mock("@/lib/whatsapp/tokens", () => ({ getWhatsAppCredentials: async () => ({ ok: true, credentials: { accessToken: "fake", phoneNumberId: "test" } }) }));

const dispatch: Dispatch = { kind: "agent", channel: "email", recipient: "b@example.test", org: "o", conversation: "c", lead: "l", attempt: "a", event: "incoming", version: 2 };
const params = { dispatch, organizationId: "o", to: dispatch.recipient, body: "Reply", subject: "Re: question" };
const mockFetch = vi.fn();
beforeEach(() => {
  rpc.mockReset().mockResolvedValue({ data: "ok" });
  vi.stubGlobal("fetch", mockFetch.mockReset());
});
afterEach(() => vi.unstubAllGlobals());

it.each(["ownership_changed", "suppressed", "duplicate", "unauthorized", "approval_required", "campaign_inactive"])("does not submit after a final %s denial", async (reason) => {
  expect(await checkCommunication(dispatch)).toBeNull();
  rpc.mockResolvedValueOnce({ data: reason });
  expect((await sendGmailMessage(params)).ok).toBe(false);
  expect(mockFetch).not.toHaveBeenCalled();
  expect(rpc.mock.lastCall?.[1].request).toMatchObject({ mode: "claim", version: 2, event: "incoming", body: "Reply" });
});

it("fails closed on an unavailable policy service or changed target", async () => {
  rpc.mockRejectedValue(new Error("offline"));
  expect((await sendGmailMessage(params)).ok).toBe(false);
  expect((await sendGmailMessage({ ...params, to: "other@example.test" })).ok).toBe(false);
  expect(mockFetch).not.toHaveBeenCalled();
});

it("submits a reviewed human reply only with the signed-in actor and matching content", async () => {
  const human = { ...dispatch, kind: "reply" as const, actor: "member", approved: true as const, body: "Reviewed" };
  expect((await sendGmailMessage({ ...params, dispatch: human })).ok).toBe(false);
  expect(mockFetch).not.toHaveBeenCalled();
  mockFetch.mockResolvedValueOnce(Response.json({ id: "manual", threadId: "thread" }));
  expect((await sendGmailMessage({ ...params, dispatch: human, body: human.body })).ok).toBe(true);
  expect(rpc.mock.calls[0][1].request).toMatchObject({ actor: "member", approved: true, body: "Reviewed" });
});

it("records provider acceptance and the original external identifier", async () => {
  mockFetch.mockResolvedValueOnce(Response.json({ id: "gmail-accepted", threadId: "thread" }));
  expect((await sendGmailMessage(params)).ok).toBe(true);
  expect(rpc.mock.lastCall?.[1].request).toMatchObject({ mode: "finish", providerId: "gmail-accepted", outcome: "sent" });
});

it("quarantines a timeout and consults the ledger before retrying WhatsApp", async () => {
  const request = { dispatch: { ...dispatch, kind: "template" as const, campaign: "camp", channel: "whatsapp", recipient: "919876543210" },
    organizationId: "o", to: "919876543210", templateName: "example", templateLanguage: "en", bodyText: "Hello" };
  mockFetch.mockRejectedValueOnce(new Error("timeout after acceptance"));
  expect(await sendWhatsAppTemplateMessage(request)).toMatchObject({ ok: false, code: "network_error" });
  expect(rpc.mock.lastCall?.[1].request).toMatchObject({ mode: "finish", outcome: "uncertain" });
  rpc.mockResolvedValueOnce({ data: "duplicate" });
  expect((await sendWhatsAppTemplateMessage(request)).ok).toBe(false);
  expect(mockFetch).toHaveBeenCalledTimes(1);
});

it("keeps explicit provider refusals distinct from unknown outcomes", async () => {
  mockFetch.mockResolvedValueOnce(new Response("", { status: 429 }));
  await sendGmailMessage(params);
  expect(rpc.mock.lastCall?.[1].request.outcome).toBe("declined");
  mockFetch.mockResolvedValueOnce(new Response("", { status: 503 }));
  await sendGmailMessage(params);
  expect(rpc.mock.lastCall?.[1].request.outcome).toBe("uncertain");
});

it.each(["STOP", "Please unsubscribe", "Do not contact me", "No thanks", "Not interested"])("stores refusal before AI processing for %s", async (body) => {
  expect(await recordRefusal("o", "email", params.to, "evt", body)).toBe("blocked");
  expect(rpc.mock.calls[0][1].request).toMatchObject({ mode: "optout", recipient: params.to, evidence: "evt" });
});

it("never substitutes polling time for an unknown provider timestamp", () => {
  expect(inboundTime(Number.NaN)).toBeNull();
  expect(inboundTime(Date.now() + 60_000)).toBeNull();
  expect(inboundTime(1000)).toBe("1970-01-01T00:00:01.000Z");
});
