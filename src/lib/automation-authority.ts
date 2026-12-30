import type { CurrentOrg } from "@/lib/organizations";

export function canManageAutomation(org: CurrentOrg | null): org is CurrentOrg & { role: "admin" | "owner" } {
  return org?.role === "admin" || org?.role === "owner";
}
