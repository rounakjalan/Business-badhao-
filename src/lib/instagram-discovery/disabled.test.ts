import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  connectInstagramWithCredentialsAction,
  disconnectInstagramDiscoveryConnectionAction,
  requestInstagramDiscoveryConnectionAction,
  testInstagramDiscoveryConnectionAction,
} from "@/app/(dashboard)/settings/actions";
import { POST as claim } from "@/app/api/instagram-discovery/jobs/claim/route";
import { POST as complete } from "@/app/api/instagram-discovery/jobs/complete/route";
import { GET as status } from "@/app/api/instagram-discovery/jobs/status/route";
import { POST as report } from "@/app/api/instagram-discovery/session-report/route";
import { getCurrentOrg } from "@/lib/organizations";
import { createAdminClient } from "@/lib/supabase/admin";
import { Sandbox } from "@vercel/sandbox";
import * as connection from "./connection";
import { InstagramDiscoveryTool } from "./instagram-discovery-tool";
import * as jobs from "./jobs";
import { attemptSandboxCredentialLogin, isInstagramDiscoverySandboxHostingEnabled, wakeHermesSandboxRuntime } from "./sandbox-runtime";

vi.mock("@vercel/sandbox", () => ({ Sandbox: { getOrCreate: vi.fn() } }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));
vi.mock("@/lib/organizations", () => ({ getCurrentOrg: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: (url: string) => { throw new Error(url); } }));

describe("retired browser discovery with credentials still configured", () => {
  beforeEach(() => {
    vi.stubEnv("INSTAGRAM_DISCOVERY_RUNTIME_TOKEN", "retired-token");
    vi.stubEnv("INSTAGRAM_DISCOVERY_SANDBOX_DISABLED", "false");
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    try {
      expect(createAdminClient).not.toHaveBeenCalled();
      expect(Sandbox.getOrCreate).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.clearAllMocks();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("rejects all Settings actions before reading credentials, requesting connections or testing sessions", async () => {
    const form = new FormData();
    form.set("instagramUsername", "fixture");
    form.set("instagramPassword", "fixture-secret");
    const read = vi.spyOn(form, "get");
    for (const action of [
      requestInstagramDiscoveryConnectionAction,
      () => connectInstagramWithCredentialsAction(form),
      testInstagramDiscoveryConnectionAction,
      disconnectInstagramDiscoveryConnectionAction,
    ]) {
      await expect(action()).rejects.toThrow("/settings?tab=Integrations");
    }
    expect(read).not.toHaveBeenCalled();
    expect(getCurrentOrg).not.toHaveBeenCalled();
  });

  it.each([
    ["jobs/claim", claim],
    ["jobs/complete", complete],
    ["jobs/status", status],
    ["session-report", report],
  ] as const)("rejects direct %s requests even with the correct bearer token", async (path, handle) => {
    const request = new Request("https://example.invalid/api/instagram-discovery/" + path, {
      method: handle === status ? "GET" : "POST",
      headers: { authorization: "Bearer retired-token" },
      body: handle === status ? undefined : "{}",
    });
    const response = await handle(request);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ ok: false, error: "not_configured" });
    expect(request.bodyUsed).toBe(false);
  });

  it("cannot start the sandbox, sign in or dispatch a direct search", async () => {
    expect(connection.isInstagramDiscoveryRuntimeConfigured()).toBe(false);
    expect(isInstagramDiscoverySandboxHostingEnabled()).toBe(false);
    await wakeHermesSandboxRuntime();
    expect(await attemptSandboxCredentialLogin("org", "fixture", "fixture")).toMatchObject({ ok: false });
    expect(await new InstagramDiscoveryTool("org").search("fixture")).toMatchObject({ ok: false });
  });

  it("cannot use a stored profile or accept a new session report", async () => {
    expect(await connection.getInstagramDiscoveryConnectionStatus("org")).toMatchObject({ status: "not_connected" });
    expect(await connection.getUsableInstagramDiscoveryProfileRef("org")).toBeNull();
    expect(await connection.requestInstagramDiscoveryConnection("org", "user")).toEqual({ ok: false });
    expect(await connection.applyInstagramDiscoveryRuntimeReport({ organizationId: "org", status: "ready" })).toMatchObject({ ok: false });
  });

  it("cannot create, claim, continue or complete queue work, including previously claimed jobs", async () => {
    expect(await jobs.createInstagramDiscoveryJob("org", "fixture")).toBeNull();
    expect(await jobs.createInstagramDiscoveryVerificationJob("org")).toBeNull();
    expect(await jobs.reclaimStaleInstagramDiscoveryJobs()).toBe(0);
    expect(await jobs.claimNextInstagramDiscoveryJob()).toBeNull();
    expect(await jobs.completeInstagramDiscoveryJob({ jobId: "old-job", status: "completed" })).toMatchObject({ ok: false });
    expect(await jobs.pollInstagramDiscoveryJobResult("old-job", 1)).toMatchObject({ ok: false });
    expect(await jobs.getInstagramDiscoveryQueueStats()).toBeNull();
  });
});
