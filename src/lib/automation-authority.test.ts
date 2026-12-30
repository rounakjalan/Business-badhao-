import { afterEach, expect, it, vi } from "vitest";
import { getCurrentOrg } from "./organizations";
import { disconnectGmailAction, disconnectWhatsAppAction, updateWhatsAppTemplateAction } from "@/app/(dashboard)/settings/actions";
import { GET as startGmail } from "@/app/api/gmail/oauth/start/route";
import { GET as finishGmail } from "@/app/api/gmail/oauth/callback/route";
import { GET as startInstagram } from "@/app/api/instagram/oauth/start/route";
import { GET as finishInstagram } from "@/app/api/instagram/oauth/callback/route";
import { handBackToAi } from "@/app/(dashboard)/conversations/actions";
import { resumeLeadDiscoveryAction, startLeadDiscoveryAction, toggleWhatsAppAutoOutreachAction, updateCampaignStatus } from "@/app/(dashboard)/campaigns/actions";

const { mutate, db } = vi.hoisted(() => ({ mutate: vi.fn(), db: vi.fn() }));
vi.mock("@/lib/organizations", () => ({ getCurrentOrg: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: db }));
vi.mock("@/lib/gmail/tokens", () => ({ disconnectAccount: mutate }));
vi.mock("@/lib/whatsapp/tokens", () => ({ disconnectWhatsAppAccount: mutate, updateWhatsAppTemplate: mutate }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw Error(path); } }));
vi.mock("next/headers", () => ({ cookies: async () => ({}) }));
const org = { organizationName: "test", organizationId: "org" };
afterEach(() => vi.clearAllMocks());

it("rejects direct member integration, hand-back and automation requests before mutation", async () => {
  vi.mocked(getCurrentOrg).mockResolvedValue({ ...org, role: "member" });
  await expect(disconnectGmailAction()).rejects.toThrow("/settings");
  await expect(disconnectWhatsAppAction()).rejects.toThrow("/settings");
  await expect(updateWhatsAppTemplateAction(new FormData())).rejects.toThrow("/settings");
  for (const route of [startGmail, finishGmail, startInstagram, finishInstagram]) {
    expect((await route(new Request("https://example.test/"))).status).toBe(403);
  }
  await handBackToAi("c");
  expect((await resumeLeadDiscoveryAction("c")).ok).toBe(false);
  expect((await startLeadDiscoveryAction("c")).ok).toBe(false);
  expect((await toggleWhatsAppAutoOutreachAction("c", true)).ok).toBe(false);
  expect((await updateCampaignStatus("c", "active")).ok).toBe(false);
  expect(db).not.toHaveBeenCalled();
  expect(mutate).not.toHaveBeenCalled();
});

it.each(["admin", "owner"] as const)("permits an authorized %s integration operation", async (role) => {
  vi.mocked(getCurrentOrg).mockResolvedValue({ ...org, role });
  await expect(disconnectWhatsAppAction()).rejects.toThrow("whatsapp=disconnected");
  expect(mutate).toHaveBeenCalledWith("org");
});
