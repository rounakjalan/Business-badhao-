import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));
vi.mock("@/lib/gmail/tokens", () => ({
  getValidAccessToken: vi.fn(),
  getLastHistoryId: vi.fn(),
  setLastHistoryId: vi.fn(),
}));
vi.mock("@/lib/outreach/conversation", () => ({ ensureConversation: vi.fn() }));
vi.mock("@/lib/conversation-agent/respond", () => ({ respondToConversation: vi.fn() }));

import { createAdminClient } from "@/lib/supabase/admin";
import { getLastHistoryId, getValidAccessToken, setLastHistoryId } from "@/lib/gmail/tokens";
import { ensureConversation } from "@/lib/outreach/conversation";
import { respondToConversation } from "@/lib/conversation-agent/respond";
import { checkForReplies, checkRepliesForAllConnectedOrganizations, extractEmailAddress, extractPlainTextBody, trustedReplySender } from "@/lib/gmail/replies";

it("rejects ambiguous senders, automated mail and missing or mismatched sender authentication", () => {
  const sender = "person@example.test";
  const from = { name: "From", value: sender };
  const auth = { name: "Authentication-Results", value: "mx.google.com; dmarc=pass header.from=example.test" };
  expect(trustedReplySender([from, auth], sender)).toBe(true);
  expect(trustedReplySender([from], sender)).toBe(false);
  expect(trustedReplySender([from, from, auth], sender)).toBe(false);
  expect(trustedReplySender([from, auth, { name: "Auto-Submitted", value: "auto-replied" }], sender)).toBe(false);
  expect(trustedReplySender([from, { ...auth, value: auth.value + ".invalid" }], sender)).toBe(false);
});

describe("extractEmailAddress", () => {
  it("pulls the address out of a display-name header", () => {
    expect(extractEmailAddress("Priya Sharma <priya@example.com>")).toBe("priya@example.com");
  });

  it("accepts a bare address with no display name", () => {
    expect(extractEmailAddress("priya@example.com")).toBe("priya@example.com");
  });

  it("lowercases the address", () => {
    expect(extractEmailAddress("Priya <Priya@Example.COM>")).toBe("priya@example.com");
  });

  it("returns null for a header with no valid address", () => {
    expect(extractEmailAddress("not an email header")).toBeNull();
  });
});

describe("extractPlainTextBody", () => {
  function b64url(text: string) {
    return Buffer.from(text, "utf-8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
  }

  it("decodes a single text/plain payload", () => {
    const body = extractPlainTextBody({ mimeType: "text/plain", body: { data: b64url("Sounds good, let's proceed.") } });
    expect(body).toBe("Sounds good, let's proceed.");
  });

  it("finds the text/plain part inside a multipart payload", () => {
    const body = extractPlainTextBody({
      mimeType: "multipart/alternative",
      parts: [
        { mimeType: "text/html", body: { data: b64url("<p>Sounds good</p>") } },
        { mimeType: "text/plain", body: { data: b64url("Sounds good") } },
      ],
    });
    expect(body).toBe("Sounds good");
  });

  it("recurses into nested multipart parts", () => {
    const body = extractPlainTextBody({
      mimeType: "multipart/mixed",
      parts: [{ mimeType: "multipart/alternative", parts: [{ mimeType: "text/plain", body: { data: b64url("Nested reply") } }] }],
    });
    expect(body).toBe("Nested reply");
  });
});

type Row = Record<string, unknown>;

function makeAdminClient(config: {
  contactMatch?: Row | null;
  prospectMatch?: Row | null;
  leadMatch?: Row | null;
  existingMessage?: Row | null;
}) {
  const inserted: Row[] = [];
  const updated: { table: string; values: Row }[] = [];

  const from = (table: string) => ({
    select: () => ({
      eq: () => ({
        eq: () => ({
          maybeSingle: async () => {
            if (table === "messages") return { data: config.existingMessage ?? null };
            if (table === "contacts") return { data: config.contactMatch ?? null };
            if (table === "prospects") return { data: config.prospectMatch ?? null };
            if (table === "leads") return { data: config.leadMatch ?? null };
            return { data: null };
          },
        }),
      }),
    }),
    insert: (values: Row) => {
      inserted.push(values);
      return Promise.resolve({ data: null, error: null });
    },
    update: (values: Row) => ({
      match: () => {
        updated.push({ table, values });
        return Promise.resolve({ data: null, error: null });
      },
    }),
  });

  return { from, __inserted: inserted, __updated: updated } as unknown as ReturnType<typeof createAdminClient> & {
    __inserted: Row[];
    __updated: { table: string; values: Row }[];
  };
}

function mockGmailFetch(responses: Record<string, { status: number; body: unknown }>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const match = Object.keys(responses).find((key) => url.includes(key));
      const response = match ? responses[match] : { status: 404, body: {} };
      return {
        ok: response.status >= 200 && response.status < 300,
        status: response.status,
        json: async () => response.body,
        text: async () => JSON.stringify(response.body),
      };
    })
  );
}

describe("checkForReplies", () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("reports not_connected without calling Gmail at all", async () => {
    vi.mocked(getValidAccessToken).mockResolvedValue({ ok: false, code: "not_connected", message: "No Gmail account is connected." });
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const result = await checkForReplies("org-1");
    expect(result).toEqual({ ok: false, code: "not_connected", message: "No Gmail account is connected." });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("on the first-ever check, baselines the history cursor and reports zero replies without scanning history", async () => {
    vi.mocked(getValidAccessToken).mockResolvedValue({ ok: true, accessToken: "at", emailAddress: "studio@example.com" });
    vi.mocked(getLastHistoryId).mockResolvedValue(null);
    vi.mocked(createAdminClient).mockReturnValue(makeAdminClient({}));
    mockGmailFetch({ "/profile": { status: 200, body: { emailAddress: "studio@example.com", historyId: "1000" } } });

    const result = await checkForReplies("org-1");
    expect(result).toEqual({ ok: true, newReplies: 0, matchedLeadIds: [], unmatchedSenders: [] });
    expect(setLastHistoryId).toHaveBeenCalledWith("org-1", "1000");
  });

  it("matches a reply from a known contact's email and stores it against that lead's conversation", async () => {
    vi.mocked(getValidAccessToken).mockResolvedValue({ ok: true, accessToken: "at", emailAddress: "studio@example.com" });
    vi.mocked(getLastHistoryId).mockResolvedValue("900");
    vi.mocked(ensureConversation).mockResolvedValue({ ok: true, conversationId: "conv-1" });
    const admin = makeAdminClient({ contactMatch: { lead_id: "lead-1" } });
    vi.mocked(createAdminClient).mockReturnValue(admin);

    mockGmailFetch({
      "/profile": { status: 200, body: { emailAddress: "studio@example.com", historyId: "1000" } },
      "/history": {
        status: 200,
        body: { history: [{ messagesAdded: [{ message: { id: "gm-1", labelIds: ["INBOX"] } }] }], historyId: "1000" },
      },
      "/messages/gm-1": {
        status: 200,
        body: {
          id: "gm-1",
          internalDate: String(Date.now() - 1000),
          threadId: "thread-1",
          payload: {
            headers: [
              { name: "From", value: "Priya Sharma <priya@example.com>" },
              { name: "Subject", value: "Re: Website proposal" },
            ],
            mimeType: "text/plain",
            body: { data: Buffer.from("Sounds good, let's proceed.").toString("base64") },
          },
        },
      },
    });

    const result = await checkForReplies("org-1");
    expect(result).toEqual({ ok: true, newReplies: 1, matchedLeadIds: ["lead-1"], unmatchedSenders: [] });
    expect(admin.__inserted).toHaveLength(1);
    expect(admin.__inserted[0]).toMatchObject({ direction: "inbound", sender_type: "lead", lead_id: "lead-1", conversation_id: "conv-1" });
  });

  it("triggers the AI conversation agent for the matched lead's conversation after storing the inbound message", async () => {
    vi.mocked(getValidAccessToken).mockResolvedValue({ ok: true, accessToken: "at", emailAddress: "studio@example.com" });
    vi.mocked(getLastHistoryId).mockResolvedValue("900");
    vi.mocked(ensureConversation).mockResolvedValue({ ok: true, conversationId: "conv-1" });
    vi.mocked(respondToConversation).mockResolvedValue({ ok: true, replied: true, messageId: "wamid-or-gmail-id" });
    vi.mocked(createAdminClient).mockReturnValue(makeAdminClient({ contactMatch: { lead_id: "lead-1" } }));

    mockGmailFetch({
      "/profile": { status: 200, body: { emailAddress: "studio@example.com", historyId: "1000" } },
      "/history": { status: 200, body: { history: [{ messagesAdded: [{ message: { id: "gm-1", labelIds: ["INBOX"] } }] }], historyId: "1000" } },
      "/messages/gm-1": {
        status: 200,
        body: {
          id: "gm-1",
          internalDate: String(Date.now() - 1000),
          threadId: "thread-1",
          payload: { headers: [{ name: "From", value: "priya@example.com" }, { name: "Authentication-Results", value: "mx.google.com; dmarc=pass header.from=example.com" }], mimeType: "text/plain", body: { data: Buffer.from("Tell me more").toString("base64") } },
        },
      },
    });

    await checkForReplies("org-1");

    expect(respondToConversation).toHaveBeenCalledWith(expect.anything(), { event: "gm-1", organizationId: "org-1", conversationId: "conv-1", leadId: "lead-1" });
  });

  it("still records the inbound message even when the AI conversation agent does not reply (e.g. the conversation is human-owned)", async () => {
    vi.mocked(getValidAccessToken).mockResolvedValue({ ok: true, accessToken: "at", emailAddress: "studio@example.com" });
    vi.mocked(getLastHistoryId).mockResolvedValue("900");
    vi.mocked(ensureConversation).mockResolvedValue({ ok: true, conversationId: "conv-1" });
    vi.mocked(respondToConversation).mockResolvedValue({ ok: true, replied: false, reason: "human_owned" });
    const admin = makeAdminClient({ contactMatch: { lead_id: "lead-1" } });
    vi.mocked(createAdminClient).mockReturnValue(admin);

    mockGmailFetch({
      "/profile": { status: 200, body: { emailAddress: "studio@example.com", historyId: "1000" } },
      "/history": { status: 200, body: { history: [{ messagesAdded: [{ message: { id: "gm-1", labelIds: ["INBOX"] } }] }], historyId: "1000" } },
      "/messages/gm-1": {
        status: 200,
        body: {
          id: "gm-1",
          internalDate: String(Date.now() - 1000),
          threadId: "thread-1",
          payload: { headers: [{ name: "From", value: "priya@example.com" }, { name: "Authentication-Results", value: "mx.google.com; dmarc=pass header.from=example.com" }], mimeType: "text/plain", body: { data: Buffer.from("Tell me more").toString("base64") } },
        },
      },
    });

    const result = await checkForReplies("org-1");
    expect(result).toEqual({ ok: true, newReplies: 1, matchedLeadIds: ["lead-1"], unmatchedSenders: [] });
    expect(admin.__inserted).toHaveLength(1);
  });

  it("skips a sender that matches no known contact or prospect, without fabricating a lead association", async () => {
    vi.mocked(getValidAccessToken).mockResolvedValue({ ok: true, accessToken: "at", emailAddress: "studio@example.com" });
    vi.mocked(getLastHistoryId).mockResolvedValue("900");
    const admin = makeAdminClient({ contactMatch: null, prospectMatch: null });
    vi.mocked(createAdminClient).mockReturnValue(admin);

    mockGmailFetch({
      "/profile": { status: 200, body: { emailAddress: "studio@example.com", historyId: "1000" } },
      "/history": {
        status: 200,
        body: { history: [{ messagesAdded: [{ message: { id: "gm-2", labelIds: ["INBOX"] } }] }], historyId: "1000" },
      },
      "/messages/gm-2": {
        status: 200,
        body: { id: "gm-2", threadId: "thread-2", payload: { headers: [{ name: "From", value: "stranger@example.com" }] } },
      },
    });

    const result = await checkForReplies("org-1");
    expect(result).toEqual({ ok: true, newReplies: 0, matchedLeadIds: [], unmatchedSenders: ["stranger@example.com"] });
    expect(admin.__inserted).toHaveLength(0);
    expect(ensureConversation).not.toHaveBeenCalled();
  });

  it("re-baselines instead of failing when Gmail reports the history cursor is stale (404)", async () => {
    vi.mocked(getValidAccessToken).mockResolvedValue({ ok: true, accessToken: "at", emailAddress: "studio@example.com" });
    vi.mocked(getLastHistoryId).mockResolvedValue("very-old-id");
    vi.mocked(createAdminClient).mockReturnValue(makeAdminClient({}));

    mockGmailFetch({
      "/profile": { status: 200, body: { emailAddress: "studio@example.com", historyId: "5000" } },
      "/history": { status: 404, body: { error: "startHistoryId too old" } },
    });

    const result = await checkForReplies("org-1");
    expect(result).toEqual({ ok: true, newReplies: 0, matchedLeadIds: [], unmatchedSenders: [] });
    expect(setLastHistoryId).toHaveBeenCalledWith("org-1", "5000");
  });
});

/**
 * checkRepliesForAllConnectedOrganizations orchestrates checkForReplies per
 * organization — it does not re-implement any of checkForReplies' own
 * matching/storage logic (that's fully covered above), so these tests only
 * exercise the orchestration: summing results across organizations, letting
 * one organization's failure not stop the sweep, and respecting the time
 * budget. checkForReplies is not mocked at the module level here — a
 * same-file internal call cannot be intercepted that way — instead these
 * drive it through a real, multi-org-aware admin client and fetch stub, the
 * same way checkForReplies' own tests do above.
 */
describe("checkRepliesForAllConnectedOrganizations", () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  function makeMultiOrgAdminClient(config: { accounts: Row[] | null; contactsByOrg?: Record<string, Row | null> }) {
    const from = (table: string) => {
      if (table === "email_accounts") {
        return { select: () => Promise.resolve({ data: config.accounts }) };
      }
      return {
        select: () => ({
          eq: (_col: string, orgId: string) => ({
            eq: () => ({
              maybeSingle: async () => {
                if (table === "contacts") return { data: config.contactsByOrg?.[orgId] ?? null };
                return { data: null };
              },
            }),
          }),
        }),
        insert: () => Promise.resolve({ data: null, error: null }),
        update: () => ({ match: () => Promise.resolve({ data: null, error: null }) }),
      };
    };
    return { from } as unknown as ReturnType<typeof createAdminClient>;
  }

  // Both organizations hit identical relative Gmail paths (/profile,
  // /history, /messages/{id}) — only the bearer token, which comes from
  // each organization's own getValidAccessToken result, tells them apart.
  function stubMultiOrgGmailFetch(byToken: Record<string, Record<string, { status: number; body: unknown }>>) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
        const token = (init?.headers?.Authorization ?? "").replace("Bearer ", "");
        const responses = byToken[token] ?? {};
        const match = Object.keys(responses).find((key) => url.includes(key));
        const response = match ? responses[match] : { status: 404, body: {} };
        return {
          ok: response.status >= 200 && response.status < 300,
          status: response.status,
          json: async () => response.body,
          text: async () => JSON.stringify(response.body),
        };
      })
    );
  }

  it("sums replies found across every connected organization", async () => {
    vi.mocked(getValidAccessToken).mockImplementation(async (orgId: string) =>
      orgId === "org-a"
        ? { ok: true, accessToken: "token-a", emailAddress: "a@example.com" }
        : { ok: true, accessToken: "token-b", emailAddress: "b@example.com" }
    );
    vi.mocked(getLastHistoryId).mockResolvedValue("900");
    vi.mocked(ensureConversation).mockResolvedValue({ ok: true, conversationId: "conv-x" });
    vi.mocked(createAdminClient).mockReturnValue(
      makeMultiOrgAdminClient({
        accounts: [{ organization_id: "org-a" }, { organization_id: "org-b" }],
        contactsByOrg: { "org-a": { lead_id: "lead-a" }, "org-b": { lead_id: "lead-b" } },
      })
    );

    const historyBody = (messageId: string) => ({
      status: 200,
      body: { history: [{ messagesAdded: [{ message: { id: messageId, labelIds: ["INBOX"] } }] }], historyId: "1000" },
    });
    const messageBody = (messageId: string, from: string) => ({
      status: 200,
      body: {
        id: messageId,
        threadId: `thread-${messageId}`,
        payload: { headers: [{ name: "From", value: from }], mimeType: "text/plain", body: { data: Buffer.from("Hi").toString("base64") } },
      },
    });
    stubMultiOrgGmailFetch({
      "token-a": {
        "/profile": { status: 200, body: { emailAddress: "a@example.com", historyId: "1000" } },
        "/history": historyBody("gm-a"),
        "/messages/gm-a": messageBody("gm-a", "customer-a@example.com"),
      },
      "token-b": {
        "/profile": { status: 200, body: { emailAddress: "b@example.com", historyId: "1000" } },
        "/history": historyBody("gm-b"),
        "/messages/gm-b": messageBody("gm-b", "customer-b@example.com"),
      },
    });

    const summary = await checkRepliesForAllConnectedOrganizations(Date.now(), 60_000);

    expect(summary).toEqual({ organizationsChecked: 2, newReplies: 2, failed: [] });
  });

  it("records one organization's failure without dropping another organization's successful result", async () => {
    vi.mocked(getValidAccessToken).mockImplementation(async (orgId: string) =>
      orgId === "org-a"
        ? { ok: true, accessToken: "token-a", emailAddress: "a@example.com" }
        : { ok: false, code: "refresh_failed", message: "Gmail access was revoked; reconnect required." }
    );
    vi.mocked(getLastHistoryId).mockResolvedValue("900");
    vi.mocked(ensureConversation).mockResolvedValue({ ok: true, conversationId: "conv-a" });
    vi.mocked(createAdminClient).mockReturnValue(
      makeMultiOrgAdminClient({
        accounts: [{ organization_id: "org-a" }, { organization_id: "org-b" }],
        contactsByOrg: { "org-a": { lead_id: "lead-a" } },
      })
    );
    stubMultiOrgGmailFetch({
      "token-a": {
        "/profile": { status: 200, body: { emailAddress: "a@example.com", historyId: "1000" } },
        "/history": { status: 200, body: { history: [{ messagesAdded: [{ message: { id: "gm-a", labelIds: ["INBOX"] } }] }], historyId: "1000" } },
        "/messages/gm-a": {
          status: 200,
          body: {
            id: "gm-a",
            threadId: "thread-a",
            payload: { headers: [{ name: "From", value: "customer-a@example.com" }], mimeType: "text/plain", body: { data: Buffer.from("Hi").toString("base64") } },
          },
        },
      },
    });

    const summary = await checkRepliesForAllConnectedOrganizations(Date.now(), 60_000);

    expect(summary.organizationsChecked).toBe(2);
    expect(summary.newReplies).toBe(1);
    expect(summary.failed).toEqual([{ organizationId: "org-b", code: "reauth_required" }]);
  });

  it("stops processing further organizations once the time budget is spent, without losing what was already collected", async () => {
    vi.mocked(getValidAccessToken).mockImplementation(async (orgId: string) =>
      orgId === "org-a"
        ? { ok: true, accessToken: "token-a", emailAddress: "a@example.com" }
        : { ok: true, accessToken: "token-b", emailAddress: "b@example.com" }
    );
    vi.mocked(getLastHistoryId).mockResolvedValue("900");
    vi.mocked(createAdminClient).mockReturnValue(
      makeMultiOrgAdminClient({ accounts: [{ organization_id: "org-a" }, { organization_id: "org-b" }] })
    );
    stubMultiOrgGmailFetch({
      "token-a": {
        "/profile": { status: 200, body: { emailAddress: "a@example.com", historyId: "1000" } },
        "/history": { status: 200, body: { history: [], historyId: "1000" } },
      },
    });

    const startedAtMs = 1_000_000;
    const nowSpy = vi.spyOn(Date, "now");
    // First budget check (before org-a) reads as within budget; every check
    // after that reads as already over budget, so org-b is never reached.
    nowSpy.mockReturnValueOnce(startedAtMs + 100).mockReturnValue(startedAtMs + 999_999);

    const summary = await checkRepliesForAllConnectedOrganizations(startedAtMs, 5_000);

    expect(summary.organizationsChecked).toBe(1);
    expect(getValidAccessToken).toHaveBeenCalledTimes(1);
    expect(getValidAccessToken).toHaveBeenCalledWith("org-a");

    nowSpy.mockRestore();
  });

  it("reports a zeroed summary when no organization has a connected Gmail account", async () => {
    vi.mocked(createAdminClient).mockReturnValue(makeMultiOrgAdminClient({ accounts: [] }));

    const summary = await checkRepliesForAllConnectedOrganizations(Date.now(), 60_000);

    expect(summary).toEqual({ organizationsChecked: 0, newReplies: 0, failed: [] });
    expect(getValidAccessToken).not.toHaveBeenCalled();
  });
});
