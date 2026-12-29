// In-memory equivalent for the existing orchestration tests. The SQL
// isolation suite separately verifies the real transactions and RLS.
type Row = Record<string, unknown>;
export function fakeLeadRpc(tables: Record<string, Row[]>, leadUpdateLog: Row[] = []) {
  function insert(table: string, fields: Row) {
    const rows = (tables[table] ??= []);
    const id = table + "-rpc-" + (rows.length + 1);
    rows.push({ id, created_at: new Date().toISOString(), ...fields });
    return id;
  }
  return async (name: string, params: Row) => {
    const { org: organization_id, lead: lead_id } = params;
    if (name === "save_discovered_lead") {
      const common = { organization_id, campaign_id: params.campaign, lead_source_id: params.source_id };
      const prospect_id = insert("prospects", {
        ...common, company_name: params.company, email: params.contact_email, phone: params.contact_phone,
        website: params.site, raw_data: params.evidence,
      });
      const data = insert("leads", { ...common, prospect_id, status: "new", research_status: "pending", qualification_status: "pending" });
      return { data, error: null };
    }
    const lead = tables.leads?.find((l) => l.id === lead_id && l.organization_id === organization_id);
    if (!lead) return { error: { message: "Missing lead" } };
    if (name === "save_lead_research" && lead.research_status === "researching") {
      insert("lead_research", { organization_id, lead_id, summary: params.summary_text, findings: params.details, source: "ai" });
      const changes = { research_status: "completed", research_error: null };
      leadUpdateLog.push(changes);
      Object.assign(lead, changes);
    } else if (name === "save_lead_score") {
      insert("lead_scores", { organization_id, lead_id, score: params.points, reason: params.explanation, scored_by: "agent" });
      Object.assign(lead, { current_score: params.points, qualification_status: params.decision });
    } else {
      throw new Error("Invalid RPC or missing claim: " + name);
    }
    return { data: null, error: null };
  };
}
