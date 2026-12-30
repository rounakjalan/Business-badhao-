-- Existing active rows may have been launched by the old scheduler.
-- Preserve their status and preference without granting new authority.
set local lock_timeout = '4s';
alter table public.campaigns
  add column acquisition_authorized boolean not null default false,
  add column whatsapp_authorized boolean not null default false,
  alter column whatsapp_auto_outreach_enabled set default false,
  add constraint campaign_authorization check
    ((not acquisition_authorized or status='active') and
     (not whatsapp_authorized or whatsapp_auto_outreach_enabled));

alter table public.conversations add column ownership_version bigint not null default 0;
alter table public.messages add column inbound_at timestamptz;
-- Legacy null/failed status may mean a provider accepted a request before a crash.
alter table public.messages add column before_dispatch_guard boolean not null default true;
alter table public.messages alter column before_dispatch_guard set default false;
create unique index inbound_event_once on public.messages(organization_id,channel,external_id)
  where direction='inbound' and external_id is not null;
create index trusted_inbound on public.messages(organization_id,conversation_id,inbound_at desc)
  where inbound_at is not null;

-- Only provider ingestion may attest an inbound event. An ordinary message
-- insert is never sufficient to open a reply window.
create function public.protect_communication_state() returns trigger
language plpgsql security invoker set search_path='' as $$
declare member_can_manage boolean:=current_user<>'authenticated';
begin
  if tg_table_name='messages' then
    if current_user in ('authenticated','anon') and tg_op<>'INSERT' and old.before_dispatch_guard and old.direction='outbound' and pg_trigger_depth()=1 then
      raise insufficient_privilege using message='Legacy delivery evidence is read only';
    end if;
    if current_user in ('authenticated','anon') and
      ((tg_op<>'INSERT' and old.inbound_at is not null) or
       (tg_op<>'DELETE' and new.inbound_at is not null)) then
      raise insufficient_privilege using message='Provider evidence is read only';
    end if;
    if tg_op='DELETE' then return old; end if;
  elsif tg_table_name='conversations' then
    if tg_op='INSERT' then
      new.ownership_version:=0;
    else
      if (new.lead_id,new.channel,new.campaign_id) is distinct from (old.lead_id,old.channel,old.campaign_id)
         and current_user='authenticated' and pg_trigger_depth()=1 then
        raise insufficient_privilege using message='Conversation identity is fixed';
      end if;
      if new.owner='ai' and old.owner<>'ai' and current_user='authenticated' then
        if not public.is_org_admin(old.organization_id) then
          raise insufficient_privilege using message='Admin required to resume AI';
        end if;
      end if;
      new.ownership_version:=old.ownership_version+
        case when new.owner<>old.owner or new.status<>old.status then 1 else 0 end;
    end if;
  elsif tg_table_name='campaigns' then
    if current_user='authenticated' then
      if public.is_org_admin(new.organization_id) then
        member_can_manage:=true;
      end if;
    end if;
    if not member_can_manage then
      if (tg_op='INSERT' and (new.status not in ('draft','planning') or new.acquisition_authorized
          or new.whatsapp_authorized or new.whatsapp_auto_outreach_enabled)) or
         (tg_op='UPDATE' and
          (new.status,new.acquisition_authorized,new.whatsapp_authorized,new.whatsapp_auto_outreach_enabled,
           new.discovery_state,new.discovery_next_run_at,new.discovery_last_run_at,new.discovery_last_error,
           new.ideal_customer_profile_id) is distinct from
          (old.status,old.acquisition_authorized,old.whatsapp_authorized,old.whatsapp_auto_outreach_enabled,
           old.discovery_state,old.discovery_next_run_at,old.discovery_last_run_at,old.discovery_last_error,
           old.ideal_customer_profile_id)) then
        raise insufficient_privilege using message='Admin required for campaign automation';
      end if;
    end if;
    if new.status<>'active' then new.acquisition_authorized:=false; end if;
    if not new.whatsapp_auto_outreach_enabled then new.whatsapp_authorized:=false; end if;
  end if;
  return new;
end $$;
revoke all on function public.protect_communication_state() from public,anon,authenticated;
create trigger protect_inbound before insert or update or delete on public.messages
  for each row execute function public.protect_communication_state();
create trigger protect_owner before insert or update on public.conversations
  for each row execute function public.protect_communication_state();
create trigger protect_automation before insert or update on public.campaigns
  for each row execute function public.protect_communication_state();
create policy admin_thread_delete on public.conversations as restrictive for delete to authenticated
  using(public.is_org_admin(organization_id));
create policy admin_campaign_delete on public.campaigns as restrictive for delete to authenticated
  using(public.is_org_admin(organization_id));
create policy admin_rules_insert on public.ai_communication_rules as restrictive for insert to authenticated
  with check(public.is_org_admin(organization_id));
create policy admin_rules_update on public.ai_communication_rules as restrictive for update to authenticated
  using(public.is_org_admin(organization_id)) with check(public.is_org_admin(organization_id));
create policy admin_rules_delete on public.ai_communication_rules as restrictive for delete to authenticated
  using(public.is_org_admin(organization_id));

create table public.communication_permissions (
  organization_id uuid not null references public.organizations(id) on delete cascade,
  channel text not null check(channel in ('email','whatsapp')),
  recipient text not null check(length(recipient) between 1 and 254),
  state text not null check(state in ('granted','withdrawn','suppressed','rejected')),
  source text not null check(source in ('admin','inbound')),
  evidence text not null check(length(btrim(evidence)) between 1 and 500),
  recorded_by uuid,
  recorded_at timestamptz not null default clock_timestamp(),
  withdrawn_at timestamptz,
  primary key(organization_id,channel,recipient),
  check(state<>'granted' or (recorded_by is not null and source='admin'))
);

-- Durable receipts survive lead/message deletion. IDs here are historical
-- snapshots, never dereferenced as authority. No tokens or message bodies.
create table public.communication_dispatches (
  organization_id uuid not null references public.organizations(id) on delete cascade,
  attempt uuid not null,
  lead_snapshot uuid not null,
  conversation_snapshot uuid not null,
  campaign_snapshot uuid,
  channel text not null check(channel in ('email','whatsapp')),
  recipient text not null,
  action text not null check(action in ('initial','template','reply','agent')),
  operation text not null,
  payload_hash text not null,
  approved_by uuid,
  claimed_at timestamptz not null default clock_timestamp(),
  outcome text not null default 'submitting' check(outcome in ('submitting','sent','uncertain','declined')),
  provider_id text,
  primary key(organization_id,attempt),
  check((approved_by is null)=(action in ('agent','template')))
);
create unique index dispatch_once on public.communication_dispatches(organization_id,channel,recipient,operation)
  where outcome<>'declined';
create unique index initial_once on public.communication_dispatches(organization_id,lead_snapshot)
  where action in ('initial','template') and outcome<>'declined';
alter table public.communication_permissions enable row level security;
alter table public.communication_dispatches enable row level security;
revoke all on public.communication_permissions,public.communication_dispatches from public,anon,authenticated,service_role;
grant select,insert,update on public.communication_permissions,public.communication_dispatches to service_role;
grant select(organization_id,channel,recipient,state,recorded_at) on public.communication_permissions to authenticated;
create policy admin_permission_read on public.communication_permissions for select to authenticated
  using(public.is_org_admin(organization_id));

create function public.communication_address(ch text, addr text) returns text
language sql immutable strict set search_path='' as $$
  select case
    when ch='email' and length(addr)<=254 and addr ~ '^[A-Za-z0-9_%+.-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$'
      and addr !~ '(^\.|\.\.|\.@|@\.|[[:space:]])' then lower(addr)
    when ch='whatsapp' and addr ~ '^\+?[0-9() .-]+$'
      and regexp_replace(addr,'[^0-9]','','g') ~ '^[1-9][0-9]{7,14}$'
      then regexp_replace(addr,'[^0-9]','','g')
  end
$$;
revoke all on function public.communication_address(text,text) from public,anon,authenticated;
grant execute on function public.communication_address(text,text) to service_role;

-- Invoked only by the server. The short transaction serializes permission
-- changes and final claims for a destination. Never hold locks over HTTP.
create function public.communication_guard(request jsonb) returns text
language plpgsql security invoker set search_path='' as $$
declare
  org uuid:=(request->>'org')::uuid;
  actor uuid:=(request->>'actor')::uuid;
  lead uuid:=(request->>'lead')::uuid;
  conv uuid:=(request->>'conversation')::uuid;
  msg uuid:=(request->>'attempt')::uuid;
  ch text:=request->>'channel';
  addr text:=public.communication_address(ch,request->>'recipient');
  mode text:=request->>'mode';
  kind text:=request->>'kind';
  decision text:=request->>'state';
  member_role text;
  op text;
  dest text;
  payload text;
  l public.leads;
  c public.conversations;
  camp public.campaigns;
  evidence public.lead_research;
  rating public.lead_scores;
  incoming public.messages;
  permission public.communication_permissions;
begin
  if mode='finish' then
    update public.communication_dispatches set outcome=request->>'outcome',provider_id=request->>'providerId'
      where organization_id=org and attempt=msg and outcome='submitting'
        and request->>'outcome' in ('sent','declined','uncertain');
    if found then return 'ok'; end if;
    return 'unknown_operation';
  end if;
  if org is null or addr is null then return 'invalid_recipient'; end if;
  perform pg_advisory_xact_lock(hashtextextended(org::text||ch||addr,0));
  if actor is not null then
    select role into member_role from public.organization_members where organization_id=org and user_id=actor for share;
    if not found then return 'unauthorized'; end if;
  end if;
  if mode in ('permission','optout') then
    if mode='permission' and coalesce(member_role,'') not in ('owner','admin') then return 'unauthorized'; end if;
    if mode='optout' and decision is distinct from 'withdrawn' and decision is distinct from 'rejected' then return 'unauthorized'; end if;
    insert into public.communication_permissions(organization_id,channel,recipient,state,source,evidence,recorded_by,withdrawn_at)
      values(org,ch,addr,decision,case when mode='optout' then 'inbound' else 'admin' end,
        request->>'evidence',actor,case when decision<>'granted' then clock_timestamp() end)
      on conflict(organization_id,channel,recipient) do update set state=excluded.state,source=excluded.source,
        evidence=excluded.evidence,recorded_by=excluded.recorded_by,recorded_at=excluded.recorded_at,
        withdrawn_at=coalesce(excluded.withdrawn_at,communication_permissions.withdrawn_at);
    return 'ok';
  end if;
  if mode is null or mode not in ('check','claim') or kind is null or kind not in ('initial','template','reply','agent')
    then return 'unsupported'; end if;
  if kind in ('initial','reply') then
    if member_role is null or request->>'approved' is distinct from 'true'
       or (kind='initial' and member_role not in ('owner','admin')) then return 'approval_required'; end if;
  elsif actor is not null then return 'unauthorized'; end if;

  select * into permission from public.communication_permissions
    where organization_id=org and channel=ch and recipient=addr for share;
  if found and permission.state<>'granted' then return permission.state; end if;
  select * into l from public.leads where organization_id=org and id=lead for update;
  if not found then return 'lead_missing'; end if;
  select * into c from public.conversations where organization_id=org and id=conv and lead_id=lead and channel=ch for update;
  if not found or c.status not in ('open','pending') or c.campaign_id is distinct from l.campaign_id then return 'conversation_invalid'; end if;
  if kind in ('template','agent') and (c.owner<>'ai' or c.ownership_version is distinct from (request->>'version')::bigint)
     then return 'ownership_changed'; end if;
  if kind='reply' and c.owner<>'human' then return 'human_required'; end if;
  if l.campaign_id is not null then
    select * into camp from public.campaigns where organization_id=org and id=l.campaign_id for share;
    if not found or camp.status<>'active' then return 'campaign_inactive'; end if;
  end if;
  if kind in ('agent','template') and camp.acquisition_authorized is not true then return 'automation_disabled'; end if;

  if (select count(*) from public.contacts where organization_id=org and lead_id=lead and is_primary)>1 then return 'ambiguous_recipient'; end if;
  select case when ch='email' then email else phone end into dest
    from public.contacts where organization_id=org and lead_id=lead and is_primary for share;
  if dest is null then
    select case when ch='email' then email else phone end into dest
      from public.prospects where organization_id=org and id=l.prospect_id for share;
  end if;
  if public.communication_address(ch,dest) is distinct from addr then return 'recipient_changed'; end if;
  if (l.status in ('lost','unqualified') or l.qualification_status='disqualified' or l.intent='NOT_INTERESTED' or c.intent='NOT_INTERESTED') and
     (kind<>'reply' or permission.state is distinct from 'granted' or permission.recorded_at<=l.updated_at)
     then return 'rejected'; end if;

  if exists(select 1 from public.messages m where m.organization_id=org and m.channel=ch
    and m.before_dispatch_guard and m.direction='outbound' and m.status is distinct from 'sent'
    and (m.lead_id=lead or public.communication_address(ch,m.to_address)=addr)) then return 'legacy_delivery_unresolved'; end if;
  if kind in ('initial','template') then
    if camp.acquisition_authorized is not true or camp.id is distinct from (request->>'campaign')::uuid then return 'activation_required'; end if;
    if permission.state is distinct from 'granted' then return 'permission_required'; end if;
    if (kind='initial' and ch<>'email') or (kind='template' and
       (ch<>'whatsapp' or not camp.whatsapp_authorized or not camp.whatsapp_auto_outreach_enabled))
        then return 'approval_required'; end if;
    if l.status not in ('new','qualified') or l.qualification_status<>'qualified'
      or l.research_status<>'completed' or coalesce(l.current_score,0)<=0 then return 'not_qualified'; end if;
    select * into evidence from public.lead_research where organization_id=org and lead_id=lead
      order by created_at desc,id desc limit 1 for share;
    if not found or nullif(btrim(evidence.summary),'') is null
       or coalesce(evidence.findings->>'confidence','') not in ('medium','high')
       or not exists(select 1 from jsonb_array_elements(evidence.findings->'verifiedInformation') v
          where jsonb_typeof(v)='string' and btrim(v#>>'{}')<>'') then return 'research_required'; end if;
    select * into rating from public.lead_scores where organization_id=org and lead_id=lead
      order by created_at desc,id desc limit 1 for share;
    if not found or rating.score is distinct from l.current_score or rating.created_at<evidence.created_at
       or nullif(btrim(rating.reason),'') is null then return 'score_required'; end if;
    if exists(select 1 from public.messages m where m.organization_id=org and
      (m.lead_id=lead or (m.channel=ch and public.communication_address(ch,m.to_address)=addr))
      and (m.status='sent' or m.inbound_at is not null or m.external_id is not null or
        (m.before_dispatch_guard and m.direction='outbound'))) then return 'already_contacted'; end if;
    op:='initial';
  else
    select * into incoming from public.messages where organization_id=org and conversation_id=conv
      and lead_id=lead and direction='inbound' and sender_type='lead' and channel=ch and inbound_at is not null
      order by inbound_at desc,created_at desc,id desc limit 1 for share;
    if not found or nullif(incoming.external_id,'') is null or nullif(btrim(incoming.body),'') is null
       or public.communication_address(ch,incoming.from_address) is distinct from addr
       or incoming.inbound_at>clock_timestamp() or incoming.inbound_at<=clock_timestamp()-interval '24 hours'
       or incoming.inbound_at<=permission.withdrawn_at
       or (kind='agent' and incoming.external_id is distinct from request->>'event')
       or (kind='reply' and incoming.id is distinct from (request->>'event')::uuid)
       then return 'inbound_required'; end if;
    op:='event:'||incoming.external_id;
    if kind='reply' then op:=op||':human:'||encode(sha256(convert_to(btrim(request->>'body'),'UTF8')),'hex'); end if;
  end if;
  if exists(select 1 from public.communication_dispatches d where d.organization_id=org and d.outcome<>'declined'
    and ((d.recipient=addr and d.channel=ch and d.operation=op)
      or (op='initial' and d.lead_snapshot=lead and d.operation='initial'))) then return 'duplicate'; end if;
  if kind='template' and mode='claim' and not exists(
    select 1 from public.whatsapp_accounts w where w.organization_id=org and w.template_name=request->>'template'
      and w.template_language=request->>'language' for share) then return 'template_changed'; end if;
  if mode='check' then return 'ok'; end if;

  if nullif(btrim(request->>'body'),'') is null or not exists(
    select 1 from public.messages m where m.organization_id=org and m.id=msg and m.lead_id=lead
      and m.conversation_id=conv and m.direction='outbound' and m.channel=ch and m.status is null
      and m.sender_type=case when actor is null then 'agent' else 'human' end
      and m.body=request->>'body' and coalesce(m.subject,'')=coalesce(request->>'subject','')
      and public.communication_address(ch,m.to_address)=addr for update)
    then return 'message_changed'; end if;
  payload:=encode(sha256(convert_to(jsonb_build_array(request->>'body',request->>'subject',request->>'template',
    request->>'language',request->>'event')::text,'UTF8')),'hex');
  insert into public.communication_dispatches(organization_id,attempt,lead_snapshot,conversation_snapshot,
    campaign_snapshot,channel,recipient,action,operation,payload_hash,approved_by)
    values(org,msg,lead,conv,l.campaign_id,ch,addr,kind,op,payload,actor)
    on conflict do nothing;
  if not found then return 'duplicate'; end if;
  return 'ok';
end $$;
revoke all on function public.communication_guard(jsonb) from public,anon,authenticated;
grant execute on function public.communication_guard(jsonb) to service_role;

-- Keep the Phase 2 transaction. Only the explicit Launch choice authorizes acquisition.
create or replace function public.save_campaign_with_icp(org uuid, campaign_name text, goal text,
  description_text text, audience text, launch boolean, icp jsonb)
returns uuid language plpgsql security invoker set search_path = '' as $$
declare profile_id uuid; campaign_id uuid;
begin
  if icp is not null then
    insert into public.ideal_customer_profiles(organization_id,name,description,criteria,created_by)
      values(org,campaign_name || ' — ICP',icp->>'targetCustomer',icp,auth.uid()) returning id into profile_id;
  end if;
  insert into public.campaigns(organization_id,ideal_customer_profile_id,name,objective,description,target_audience,status,acquisition_authorized,created_by)
    values(org,profile_id,campaign_name,goal,description_text,audience,
      case when launch then 'active' else 'draft' end,coalesce(launch,false),auth.uid()) returning id into campaign_id;
  return campaign_id;
end $$;
