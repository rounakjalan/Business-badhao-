import { revalidatePath } from "next/cache";
import { canManageAutomation } from "@/lib/automation-authority";
import { approvingUser, recordPermission } from "@/lib/communication-safety";
import { resolveLeadIdentity, type LeadIdentity } from "@/lib/lead-names";
import { getCurrentOrg } from "@/lib/organizations";
import { createClient } from "@/lib/supabase/server";
import { normalizePhoneNumber } from "@/lib/whatsapp/phone";

async function save(lead: string, channel: string, address: string, form: FormData) {
  "use server";
  const org = await getCurrentOrg();
  if (!canManageAutomation(org)) throw new Error("Owner or admin required.");
  const actor = await approvingUser();
  const identity = await resolveLeadIdentity(await createClient(), org.organizationId, lead);
  const recipient = channel === "email" ? identity.email : channel === "whatsapp" ? identity.phone : null;
  const state = String(form.get("state"));
  const evidence = String(form.get("evidence") ?? "").trim();
  if (!actor || !recipient || recipient !== address || !evidence || !["granted", "withdrawn", "suppressed", "rejected"].includes(state) ||
      !(await recordPermission(org.organizationId, actor, channel, recipient, state, evidence))) {
    throw new Error("Permission was not saved. Verify the address and evidence.");
  }
  revalidatePath("/leads/" + lead);
}

export async function CommunicationPermissions({ lead, identity }: { lead: string; identity: LeadIdentity }) {
  const org = await getCurrentOrg();
  if (!canManageAutomation(org)) return null;
  const db = await createClient();
  const forms = await Promise.all(["email", "whatsapp"].map(async (channel) => {
    const address = channel === "email" ? identity.email : identity.phone;
    if (!address) return null;
    const key = channel === "email" ? address.toLowerCase() : normalizePhoneNumber(address);
    const { data, error } = await db.from("communication_permissions").select("state, recorded_at")
      .eq("organization_id", org.organizationId).eq("channel", channel).eq("recipient", key).maybeSingle();
    return (
      <form key={channel} action={save.bind(null, lead, channel, address)} className="mt-3 flex flex-wrap items-center gap-2">
        <span>{channel} · {address} · {error ? "Unknown" : data ? data.state + " · " + data.recorded_at.slice(0, 10) : "No recorded permission"}</span>
        <select required name="state" defaultValue="" className="bg-bb-surface p-2" aria-label={"Permission for " + channel}>
          <option disabled value="">Choose change</option>
          <option value="suppressed">Suppress</option>
          <option value="withdrawn">Record opt-out</option>
          <option value="rejected">Record rejection</option>
          <option value="granted">Confirm new outreach permission</option>
        </select>
        <input required maxLength={500} name="evidence" aria-label="Evidence or reason" placeholder="Source, date and evidence or reason" className="w-72 rounded border border-bb-border bg-transparent p-2" />
        <button className="rounded border border-bb-border px-3 py-2">Save for workspace</button>
      </form>
    );
  }));
  return (
    <details className="mb-4 rounded-xl border border-bb-border p-4 text-sm text-bb-text-2">
      <summary className="cursor-pointer">Communication permissions · All campaigns in this workspace</summary>
      <p className="mt-2">Use documented consent for this channel. Public details alone do not count. A new grant lifts an existing block. Suppression also blocks replies.</p>
      {forms}
    </details>
  );
}
