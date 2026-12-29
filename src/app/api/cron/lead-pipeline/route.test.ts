import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "./route";

const work = vi.hoisted(() => ({
  createAdminClient: vi.fn(),
  checkRepliesForAllConnectedOrganizations: vi.fn(),
  findEligibleCampaigns: vi.fn(),
  runDiscoveryForCampaign: vi.fn(),
  finishPendingLeads: vi.fn(),
  researchLead: vi.fn(),
  qualifyLead: vi.fn(),
  sendAutomaticWhatsAppOutreach: vi.fn(),
}));

vi.mock("@/lib/supabase/admin", () => work);
vi.mock("@/lib/gmail/replies", () => work);
vi.mock("@/lib/pipeline/scheduled-pipeline", () => work);
vi.mock("@/lib/pipeline/lead-pipeline", () => work);

function request(authorization?: string, query = "") {
  const headers = new Headers({ "user-agent": "vercel-cron/1.0" });
  if (authorization) headers.set("authorization", authorization);
  return GET(new Request("https://example.invalid/api/cron/lead-pipeline" + query, { headers }));
}

describe("scheduled lead pipeline containment", () => {
  beforeEach(() => {
    vi.stubEnv("CRON_SECRET", "fixture-only");
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    try {
      for (const fn of Object.values(work)) expect(fn).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.clearAllMocks();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it("keeps the missing-secret failure closed", async () => {
    vi.stubEnv("CRON_SECRET", undefined);
    const res = await request("Bearer fixture-only");
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, error: "not_configured" });
  });

  it.each([undefined, "Bearer incorrect", "fixture-only"])("rejects invalid authorization (%s) before returning pause status", async (auth) => {
    const res = await request(auth);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: "unauthorized" });
  });

  it.each(["", "?paused=false&force=true&resume=1"])("acknowledges authenticated requests without starting any work (%s)", async (query) => {
    const res = await request("Bearer fixture-only", query);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ ok: true, paused: true });
  });
});
