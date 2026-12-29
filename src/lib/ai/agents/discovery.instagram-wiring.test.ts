import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A saved browser session must never add a provider to web discovery.
vi.mock("@/lib/ai/hermes/hermes-service", () => ({ runHermesCompletion: vi.fn() }));
vi.mock("@/lib/instagram-discovery/connection", () => ({ getInstagramDiscoveryConnectionStatus: vi.fn() }));
vi.mock("@/lib/instagram-discovery/instagram-discovery-tool", () => ({ InstagramDiscoveryTool: vi.fn() }));

import { runHermesCompletion } from "@/lib/ai/hermes/hermes-service";
import { getInstagramDiscoveryConnectionStatus } from "@/lib/instagram-discovery/connection";
import { InstagramDiscoveryTool } from "@/lib/instagram-discovery/instagram-discovery-tool";
import { TavilyDiscoveryProvider, type DiscoveryCriteria } from "@/lib/ai/agents/discovery";

const baseCriteria: DiscoveryCriteria = {
  organizationId: "org-1",
  campaignName: "Jaipur Retail Push",
  campaignObjective: "Book demo calls with boutique owners",
  icpCriteria: { location: "Jaipur", industry: "Retail" },
  businessContext: null,
};

function queuePassthroughHermesCalls() {
  vi.mocked(runHermesCompletion)
    .mockResolvedValueOnce({ ok: true, text: JSON.stringify({ queries: ["retail stores in Jaipur"] }), provider: "openrouter", model: "m" })
    .mockResolvedValueOnce({ ok: true, text: JSON.stringify({ prospects: [] }), provider: "openrouter", model: "m" })
    .mockResolvedValue({ ok: true, text: JSON.stringify({ accepted: [] }), provider: "openrouter", model: "m" });
}

const ORIGINAL_TOKEN = process.env.INSTAGRAM_DISCOVERY_RUNTIME_TOKEN;
const ORIGINAL_TAVILY_KEY = process.env.TAVILY_API_KEY;

describe("TavilyDiscoveryProvider.discover — Instagram additionalSearchTools gating", () => {
  beforeEach(() => {
    process.env.TAVILY_API_KEY = "test-key";
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ results: [] }), { status: 200 })));
  });

  afterEach(() => {
    vi.resetAllMocks();
    vi.unstubAllGlobals();
    if (ORIGINAL_TOKEN === undefined) delete process.env.INSTAGRAM_DISCOVERY_RUNTIME_TOKEN;
    else process.env.INSTAGRAM_DISCOVERY_RUNTIME_TOKEN = ORIGINAL_TOKEN;
    if (ORIGINAL_TAVILY_KEY === undefined) delete process.env.TAVILY_API_KEY;
    else process.env.TAVILY_API_KEY = ORIGINAL_TAVILY_KEY;
  });

  it("never constructs InstagramDiscoveryTool or checks connection status when no runtime token is configured for this deployment", async () => {
    delete process.env.INSTAGRAM_DISCOVERY_RUNTIME_TOKEN;
    queuePassthroughHermesCalls();

    await new TavilyDiscoveryProvider().discover(baseCriteria);

    expect(getInstagramDiscoveryConnectionStatus).not.toHaveBeenCalled();
    expect(InstagramDiscoveryTool).not.toHaveBeenCalled();
  });

  it.each(["not_connected", "connected", "ready"] as const)("ignores a %s session even with the runtime token set", async (status) => {
    process.env.INSTAGRAM_DISCOVERY_RUNTIME_TOKEN = "runtime-secret";
    vi.mocked(getInstagramDiscoveryConnectionStatus).mockResolvedValue({
      status, connectedUsername: "biz_official", lastError: null, requestedAt: null, lastVerifiedAt: null,
    });
    queuePassthroughHermesCalls();

    await new TavilyDiscoveryProvider().discover(baseCriteria);

    expect(getInstagramDiscoveryConnectionStatus).not.toHaveBeenCalled();
    expect(InstagramDiscoveryTool).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledWith("https://api.tavily.com/search", expect.anything());
  });

  it("keeps Tavily results independent of an unavailable browser", async () => {
    process.env.INSTAGRAM_DISCOVERY_RUNTIME_TOKEN = "runtime-secret";
    vi.mocked(getInstagramDiscoveryConnectionStatus).mockResolvedValue({
      status: "connected",
      connectedUsername: "biz_official",
      lastError: null,
      requestedAt: null,
      lastVerifiedAt: null,
    });
    vi.mocked(InstagramDiscoveryTool).mockImplementation(function () {
      return { name: "instagram", search: vi.fn().mockResolvedValue({ ok: false, message: "runtime did not respond in time" }) } as never;
    } as never);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({ results: [{ title: "Sharma Boutique", url: "https://sharmaboutique.example/about", content: "A retail store in Jaipur." }] }),
          { status: 200 }
        )
      )
    );
    queuePassthroughHermesCalls();

    const result = await new TavilyDiscoveryProvider().discover(baseCriteria);

    expect(InstagramDiscoveryTool).not.toHaveBeenCalled();
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok result");
    expect(result.queriesFailed).toEqual([]);
  });
});
