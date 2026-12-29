-- Phase 2. DDL only. Run in a single transaction. Bound lock waits on live tables.
set local lock_timeout = '3s';
set local statement_timeout = '45s';

-- No anonymous public-table access. Retain authenticated verbs only where
-- there is an application policy. Service credentials keep their DML grants.
revoke all on table
  public.agent_actions,
  public.agent_runs,
  public.ai_communication_rules,
  public.audit_logs,
  public.business_goals,
  public.business_policies,
  public.business_profiles,
  public.campaigns,
  public.contacts,
  public.conversation_events,
  public.conversations,
  public.deal_events,
  public.deals,
  public.email_accounts,
  public.faqs,
  public.ideal_customer_profiles,
  public.instagram_accounts,
  public.instagram_discovery_connections,
  public.instagram_discovery_jobs,
  public.lead_research,
  public.lead_scores,
  public.lead_sources,
  public.leads,
  public.loss_analysis,
  public.media_assets,
  public.messages,
  public.model_usage,
  public.organization_members,
  public.organizations,
  public.outreach_campaigns,
  public.products_services,
  public.profiles,
  public.prospects,
  public.recovery_attempts,
  public.tasks,
  public.whatsapp_accounts
from public, anon, authenticated;
grant insert, select on table
  public.agent_actions,
  public.conversation_events,
  public.deal_events,
  public.model_usage
to authenticated;
grant insert, select, update on table
  public.agent_runs,
  public.loss_analysis,
  public.profiles,
  public.recovery_attempts
to authenticated;
grant insert, delete, select, update on table
  public.ai_communication_rules,
  public.business_goals,
  public.business_policies,
  public.business_profiles,
  public.campaigns,
  public.contacts,
  public.conversations,
  public.deals,
  public.faqs,
  public.ideal_customer_profiles,
  public.lead_research,
  public.lead_sources,
  public.leads,
  public.messages,
  public.organization_members,
  public.organizations,
  public.outreach_campaigns,
  public.products_services,
  public.prospects,
  public.tasks
to authenticated;
grant select on table
  public.audit_logs
to authenticated;
grant insert, delete, select on table
  public.lead_scores,
  public.media_assets
to authenticated;
revoke update on public.organizations, public.organization_members from authenticated;
grant update (name) on public.organizations to authenticated;
grant update (role) on public.organization_members to authenticated;

-- A former creator cannot bootstrap again after leaving a populated org.
-- The old NOT EXISTS subquery could see zero members because of RLS.
create or replace function public.is_org_creator(target_org uuid)
returns boolean language sql stable security definer set search_path = ''
as $$
  select exists (
    select from public.organizations o
    where o.id = target_org and o.created_by = auth.uid()
      and not exists (select from public.organization_members m where m.organization_id = o.id)
  );
$$;

-- Only auth.uid()-bound membership helpers, bootstrap and invoker analytics
-- are callable by authenticated clients. Trigger functions need no API grant.
do $$
declare fn text;
begin
  foreach fn in array array[
    'is_org_member(uuid)', 'is_org_owner(uuid)', 'is_org_admin(uuid)',
    'is_org_creator(uuid)', 'current_org_role(uuid)', 'shares_org_with(uuid)',
    'create_organization_with_owner(text)', 'handle_new_user()', 'set_updated_at()',
    'analytics_campaign_performance(uuid)', 'analytics_lead_source_performance(uuid)',
    'analytics_overall_totals(uuid)'
  ] loop
    execute format('alter function public.%s set search_path = pg_catalog, public, pg_temp', fn);
    execute format('revoke all on function public.%s from public, anon, authenticated', fn);
    if fn not in ('handle_new_user()', 'set_updated_at()') then
      execute format('grant execute on function public.%s to authenticated', fn);
    end if;
  end loop;
end $$;

-- Check after the statement, locking remaining owners against concurrent
-- departures. Deleting the organization itself must still cascade.
create function public.require_remaining_owner() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if exists (select from public.organizations where id = old.organization_id) then
    perform 1 from public.organization_members
      where organization_id = old.organization_id and role = 'owner' for update;
    if not found then
      raise exception 'Organization requires an owner' using errcode = '23514', constraint = 'organization_requires_owner';
    end if;
  end if;
  return null;
end $$;
revoke all on function public.require_remaining_owner() from public, anon, authenticated;
create trigger require_remaining_owner after delete or update of role on public.organization_members
for each row when (old.role = 'owner') execute function public.require_remaining_owner();

-- Even a member of two tenants cannot move a record between them.
create function public.keep_organization_id() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.organization_id is distinct from old.organization_id then
    raise exception 'Organization cannot be changed' using errcode = '23514', constraint = 'organization_immutable';
  end if;
  return new;
end $$;
revoke all on function public.keep_organization_id() from public, anon, authenticated;
do $$
declare t text;
begin
  foreach t in array array[
    'agent_runs', 'ai_communication_rules', 'business_goals', 'business_policies', 'business_profiles', 'campaigns', 'contacts', 'conversations', 'deals', 'faqs', 'ideal_customer_profiles', 'lead_research', 'lead_sources', 'leads', 'loss_analysis', 'messages', 'organization_members', 'outreach_campaigns', 'products_services', 'prospects', 'recovery_attempts', 'tasks'
  ] loop
    execute format('create trigger keep_organization_id before update of organization_id on public.%I for each row execute function public.keep_organization_id()',t);
  end loop;
end $$;

-- Replace only single-column business FKs, maintaining relationship names,
-- cardinality and delete actions. Never clear the tenant on SET NULL.
create unique index agent_runs_org_id_key on public.agent_runs(organization_id, id);
create unique index business_goals_org_id_key on public.business_goals(organization_id, id);
create unique index campaigns_org_id_key on public.campaigns(organization_id, id);
create unique index contacts_org_id_key on public.contacts(organization_id, id);
create unique index conversations_org_id_key on public.conversations(organization_id, id);
create unique index deals_org_id_key on public.deals(organization_id, id);
create unique index ideal_customer_profiles_org_id_key on public.ideal_customer_profiles(organization_id, id);
create unique index lead_sources_org_id_key on public.lead_sources(organization_id, id);
create unique index leads_org_id_key on public.leads(organization_id, id);
create unique index loss_analysis_org_id_key on public.loss_analysis(organization_id, id);
create unique index outreach_campaigns_org_id_key on public.outreach_campaigns(organization_id, id);
create unique index products_services_org_id_key on public.products_services(organization_id, id);
create unique index prospects_org_id_key on public.prospects(organization_id, id);

alter table public.agent_actions drop constraint agent_actions_agent_run_id_fkey,
  add constraint agent_actions_agent_run_id_fkey foreign key (organization_id, agent_run_id)
  references public.agent_runs(organization_id, id) on delete cascade;
alter table public.campaigns drop constraint campaigns_business_goal_id_fkey,
  add constraint campaigns_business_goal_id_fkey foreign key (organization_id, business_goal_id)
  references public.business_goals(organization_id, id) on delete set null (business_goal_id);
alter table public.campaigns drop constraint campaigns_ideal_customer_profile_id_fkey,
  add constraint campaigns_ideal_customer_profile_id_fkey foreign key (organization_id, ideal_customer_profile_id)
  references public.ideal_customer_profiles(organization_id, id) on delete set null (ideal_customer_profile_id);
alter table public.contacts drop constraint contacts_lead_id_fkey,
  add constraint contacts_lead_id_fkey foreign key (organization_id, lead_id)
  references public.leads(organization_id, id) on delete cascade;
alter table public.conversation_events drop constraint conversation_events_conversation_id_fkey,
  add constraint conversation_events_conversation_id_fkey foreign key (organization_id, conversation_id)
  references public.conversations(organization_id, id) on delete cascade;
alter table public.conversations drop constraint conversations_campaign_id_fkey,
  add constraint conversations_campaign_id_fkey foreign key (organization_id, campaign_id)
  references public.campaigns(organization_id, id) on delete set null (campaign_id);
alter table public.conversations drop constraint conversations_lead_id_fkey,
  add constraint conversations_lead_id_fkey foreign key (organization_id, lead_id)
  references public.leads(organization_id, id) on delete cascade;
alter table public.deal_events drop constraint deal_events_deal_id_fkey,
  add constraint deal_events_deal_id_fkey foreign key (organization_id, deal_id)
  references public.deals(organization_id, id) on delete cascade;
alter table public.deals drop constraint deals_campaign_id_fkey,
  add constraint deals_campaign_id_fkey foreign key (organization_id, campaign_id)
  references public.campaigns(organization_id, id) on delete set null (campaign_id);
alter table public.deals drop constraint deals_contact_id_fkey,
  add constraint deals_contact_id_fkey foreign key (organization_id, contact_id)
  references public.contacts(organization_id, id) on delete set null (contact_id);
alter table public.deals drop constraint deals_conversation_id_fkey,
  add constraint deals_conversation_id_fkey foreign key (organization_id, conversation_id)
  references public.conversations(organization_id, id) on delete set null (conversation_id);
alter table public.deals drop constraint deals_lead_id_fkey,
  add constraint deals_lead_id_fkey foreign key (organization_id, lead_id)
  references public.leads(organization_id, id) on delete set null (lead_id);
alter table public.lead_research drop constraint lead_research_lead_id_fkey,
  add constraint lead_research_lead_id_fkey foreign key (organization_id, lead_id)
  references public.leads(organization_id, id) on delete cascade;
alter table public.lead_scores drop constraint lead_scores_lead_id_fkey,
  add constraint lead_scores_lead_id_fkey foreign key (organization_id, lead_id)
  references public.leads(organization_id, id) on delete cascade;
alter table public.leads drop constraint leads_campaign_id_fkey,
  add constraint leads_campaign_id_fkey foreign key (organization_id, campaign_id)
  references public.campaigns(organization_id, id) on delete set null (campaign_id);
alter table public.leads drop constraint leads_lead_source_id_fkey,
  add constraint leads_lead_source_id_fkey foreign key (organization_id, lead_source_id)
  references public.lead_sources(organization_id, id) on delete set null (lead_source_id);
alter table public.leads drop constraint leads_prospect_id_fkey,
  add constraint leads_prospect_id_fkey foreign key (organization_id, prospect_id)
  references public.prospects(organization_id, id) on delete set null (prospect_id);
alter table public.loss_analysis drop constraint loss_analysis_deal_id_fkey,
  add constraint loss_analysis_deal_id_fkey foreign key (organization_id, deal_id)
  references public.deals(organization_id, id) on delete cascade;
alter table public.media_assets drop constraint media_assets_product_service_id_fkey,
  add constraint media_assets_product_service_id_fkey foreign key (organization_id, product_service_id)
  references public.products_services(organization_id, id) on delete set null (product_service_id);
alter table public.messages drop constraint messages_conversation_id_fkey,
  add constraint messages_conversation_id_fkey foreign key (organization_id, conversation_id)
  references public.conversations(organization_id, id) on delete cascade;
alter table public.messages drop constraint messages_lead_id_fkey,
  add constraint messages_lead_id_fkey foreign key (organization_id, lead_id)
  references public.leads(organization_id, id) on delete set null (lead_id);
alter table public.messages drop constraint messages_outreach_campaign_id_fkey,
  add constraint messages_outreach_campaign_id_fkey foreign key (organization_id, outreach_campaign_id)
  references public.outreach_campaigns(organization_id, id) on delete set null (outreach_campaign_id);
alter table public.model_usage drop constraint model_usage_agent_run_id_fkey,
  add constraint model_usage_agent_run_id_fkey foreign key (organization_id, agent_run_id)
  references public.agent_runs(organization_id, id) on delete set null (agent_run_id);
alter table public.outreach_campaigns drop constraint outreach_campaigns_campaign_id_fkey,
  add constraint outreach_campaigns_campaign_id_fkey foreign key (organization_id, campaign_id)
  references public.campaigns(organization_id, id) on delete cascade;
alter table public.prospects drop constraint prospects_campaign_id_fkey,
  add constraint prospects_campaign_id_fkey foreign key (organization_id, campaign_id)
  references public.campaigns(organization_id, id) on delete set null (campaign_id);
alter table public.prospects drop constraint prospects_lead_source_id_fkey,
  add constraint prospects_lead_source_id_fkey foreign key (organization_id, lead_source_id)
  references public.lead_sources(organization_id, id) on delete set null (lead_source_id);
alter table public.recovery_attempts drop constraint recovery_attempts_deal_id_fkey,
  add constraint recovery_attempts_deal_id_fkey foreign key (organization_id, deal_id)
  references public.deals(organization_id, id) on delete cascade;
alter table public.recovery_attempts drop constraint recovery_attempts_loss_analysis_id_fkey,
  add constraint recovery_attempts_loss_analysis_id_fkey foreign key (organization_id, loss_analysis_id)
  references public.loss_analysis(organization_id, id) on delete set null (loss_analysis_id);

alter table public.media_assets add constraint media_assets_org_path
  check (split_part(storage_path, '/', 1) = organization_id::text and position('/' in storage_path)>0);

-- Polymorphic quick tasks and agent actions have no single FK target.
create function public.check_workspace_target() returns trigger
language plpgsql set search_path = '' as $$
declare kind text; target uuid; valid boolean;
begin
  if tg_table_name = 'tasks' then
    if new.assigned_to is not null and not exists (
      select from public.organization_members where organization_id = new.organization_id and user_id = new.assigned_to
    ) then raise foreign_key_violation using message = 'Invalid task assignee'; end if;
    kind := new.related_entity_type;
    target := new.related_entity_id;
  else
    kind := new.target_entity_type;
    target := new.target_entity_id;
  end if;
  if target is null then return new; end if;
  case kind
    when 'lead' then select exists(select from public.leads where organization_id = new.organization_id and id=target) into valid;
    when 'conversation' then select exists(select from public.conversations where organization_id = new.organization_id and id=target) into valid;
    when 'deal' then select exists(select from public.deals where organization_id = new.organization_id and id=target) into valid;
    else valid := false;
  end case;
  if not valid then raise foreign_key_violation using message = 'Invalid workspace target'; end if;
  return new;
end $$;
revoke all on function public.check_workspace_target() from public, anon, authenticated;
create trigger tasks_workspace_target before insert or update of related_entity_type, related_entity_id, assigned_to
  on public.tasks for each row execute function public.check_workspace_target();
create trigger actions_workspace_target before insert on public.agent_actions
  for each row execute function public.check_workspace_target();

-- Each operation is an invoker transaction. RLS still applies, and a missing
-- scoped parent raises an error instead of acknowledging a zero-row change.
create function public.save_discovered_lead(
  org uuid, campaign uuid, source_id uuid, company text, contact_email text,
  contact_phone text, site text, evidence jsonb
) returns uuid language plpgsql security invoker set search_path = '' as $$
declare prospect uuid; lead uuid;
begin
  insert into public.prospects (organization_id,campaign_id,lead_source_id,company_name,email,phone,website,raw_data)
    values (org,campaign,source_id,company,contact_email,contact_phone,site,evidence)
    returning id into prospect;
  insert into public.leads (organization_id,prospect_id,campaign_id,lead_source_id,status,qualification_status)
    values (org,prospect,campaign,source_id,'new','pending') returning id into lead;
  return lead;
end $$;

create function public.save_lead_research(org uuid, lead uuid, summary_text text, details jsonb)
returns void language plpgsql security invoker set search_path = '' as $$
begin
  update public.leads set research_status='completed', research_error=null
    where id=lead and organization_id=org and research_status='researching';
  if not found then raise exception 'Lead research claim not found'; end if;
  insert into public.lead_research (organization_id,lead_id,summary,findings,source)
    values (org,lead,summary_text,details,'ai');
end $$;

create function public.save_lead_score(org uuid, lead uuid, points integer, explanation text, decision text)
returns void language plpgsql security invoker set search_path = '' as $$
begin
  update public.leads set current_score=points,qualification_status=decision
    where id=lead and organization_id=org;
  if not found then raise exception 'Lead not found'; end if;
  insert into public.lead_scores (organization_id,lead_id,score,reason,scored_by)
    values (org,lead,points,explanation,'agent');
end $$;

create function public.close_deal(org uuid, deal uuid, outcome text, reason text)
returns void language plpgsql security invoker set search_path = '' as $$
begin
  if outcome is null or outcome not in ('won','lost') or
    (outcome='lost' and nullif(btrim(reason),'') is null) then
    raise exception 'Invalid closing decision';
  end if;
  update public.deals set status=outcome,
    lost_at=case when outcome='lost' then now() end,
    won_at=case when outcome='won' then now() end,
    loss_reason=case when outcome='lost' then reason end
    where organization_id=org and id=deal and status not in ('won','lost');
  if not found then raise exception 'Deal not found or already closed'; end if;
  insert into public.deal_events(organization_id,deal_id,event_type) values(org,deal,outcome);
  if outcome='lost' then
    insert into public.loss_analysis(organization_id,deal_id,reason_category) values(org,deal,reason);
  end if;
end $$;

revoke all on function public.save_discovered_lead(uuid,uuid,uuid,text,text,text,text,jsonb),
  public.save_lead_research(uuid,uuid,text,jsonb), public.save_lead_score(uuid,uuid,integer,text,text),
  public.close_deal(uuid,uuid,text,text) from public, anon;
grant execute on function public.save_discovered_lead(uuid,uuid,uuid,text,text,text,text,jsonb),
  public.save_lead_research(uuid,uuid,text,jsonb), public.save_lead_score(uuid,uuid,integer,text,text),
  public.close_deal(uuid,uuid,text,text) to authenticated, service_role;


-- Keep legitimate membership churn possible. Validate attribution at write
-- time without making historical creators permanent members.
create function public.check_workspace_creator() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'UPDATE' and new.created_by is not distinct from old.created_by then return new; end if;
  if new.created_by is not null and (
    (auth.uid() is not null and new.created_by <> auth.uid())
    or not exists (select from public.organization_members
      where organization_id = new.organization_id and user_id = new.created_by)
  ) then
    raise foreign_key_violation using message = 'Invalid workspace creator';
  end if;
  return new;
end $$;
revoke all on function public.check_workspace_creator() from public, anon, authenticated;
do $$
declare t text;
begin
  foreach t in array array[
    'ai_communication_rules', 'business_goals', 'business_policies', 'business_profiles', 'campaigns', 'faqs', 'ideal_customer_profiles', 'media_assets', 'products_services'
  ] loop
    execute format('create trigger check_workspace_creator before insert or update of created_by on public.%I for each row execute function public.check_workspace_creator()',t);
  end loop;
end $$;

-- The optional ICP and its campaign must succeed together.
create function public.save_campaign_with_icp(org uuid, campaign_name text, goal text,
  description_text text, audience text, launch boolean, icp jsonb)
returns uuid language plpgsql security invoker set search_path = '' as $$
declare profile_id uuid; campaign_id uuid;
begin
  if icp is not null then
    insert into public.ideal_customer_profiles(organization_id,name,description,criteria,created_by)
      values(org,campaign_name || ' — ICP',icp->>'targetCustomer',icp,auth.uid()) returning id into profile_id;
  end if;
  insert into public.campaigns(organization_id,ideal_customer_profile_id,name,objective,description,target_audience,status,created_by)
    values(org,profile_id,campaign_name,goal,description_text,audience,
      case when launch then 'active' else 'draft' end,auth.uid()) returning id into campaign_id;
  return campaign_id;
end $$;
revoke all on function public.save_campaign_with_icp(uuid,text,text,text,text,boolean,jsonb) from public, anon;
grant execute on function public.save_campaign_with_icp(uuid,text,text,text,text,boolean,jsonb) to authenticated;
