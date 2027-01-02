-- Old zeroes were defaults, not evidence of free service. Keep their values.
set local lock_timeout = '4s';
alter table public.model_usage
  add column cost_source text not null default 'legacy',
  alter column cost_usd type numeric,
  alter column cost_usd drop not null, alter column cost_usd drop default,
  alter column input_tokens drop not null, alter column input_tokens drop default,
  alter column output_tokens drop not null, alter column output_tokens drop default;
alter table public.model_usage alter column cost_source set default 'unknown',
  add constraint reported_cost_consistent check (cost_source='legacy' or
    (cost_source='provider' and cost_usd is not null and cost_usd>=0) or
    (cost_source='unknown' and cost_usd is null));

-- raw_data is member-editable. A claim in it is never dispatch authority.
alter table public.prospects add column review_verified boolean not null default false;
create function public.protect_review() returns trigger
language plpgsql security invoker set search_path='' as $$
begin
  if tg_op='INSERT' then
    new.review_verified:=false;
  elsif (new.company_name,new.website,new.email,new.phone,new.campaign_id,new.raw_data)
     is distinct from (old.company_name,old.website,old.email,old.phone,old.campaign_id,old.raw_data) then
    new.review_verified:=false;
  elsif new.review_verified and not old.review_verified and current_user<>'service_role' then
    raise insufficient_privilege using message='Server review required';
  end if;
  return new;
end $$;
revoke all on function public.protect_review() from public,anon,authenticated;
create trigger protect_review before insert or update on public.prospects
  for each row execute function public.protect_review();

-- The service binds the attestation to the exact evidence saved by the
-- existing tenant-aware RPC. A failed or stale attestation leaves it false.
create function public.attest_review(org uuid, lead uuid, campaign uuid, company text,
  site text, evidence jsonb) returns boolean language plpgsql security invoker set search_path='' as $$
declare report jsonb:=evidence->'independentReview';
begin
  if report->>'status' is distinct from 'verified' or
     coalesce(report->>'extractionModel','') in ('','unknown') or
     coalesce(report->>'reviewerModel','') in ('','unknown') or
     split_part(lower(report->>'extractionModel'),':',1)=split_part(lower(report->>'reviewerModel'),':',1)
     then return false; end if;
  update public.prospects p set review_verified=true from public.leads l
    where l.id=lead and l.organization_id=org and l.campaign_id=campaign and p.id=l.prospect_id
      and p.organization_id=org and p.campaign_id=campaign and p.company_name=company
      and p.website is not distinct from site and p.raw_data=evidence;
  return found;
end $$;
revoke all on function public.attest_review(uuid,uuid,uuid,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.attest_review(uuid,uuid,uuid,text,text,jsonb) to service_role;

-- Preserve the deployed Phase 3 guard verbatim except for this additional
-- preflight and final check. Abort on unexpected function drift.
do $$
declare
  original text:=pg_get_functiondef('public.communication_guard(jsonb)'::regprocedure);
  anchor text:='  if kind=''template'' and mode=''claim''';
  extra text:=$check$  if kind='template' and not exists(
    select 1 from public.prospects p where p.organization_id=org and p.id=l.prospect_id
      and p.campaign_id=l.campaign_id and p.review_verified for share)
    then return 'independent_review_required'; end if;
$check$;
begin
  if array_length(string_to_array(original,anchor),1)<>2 then raise exception 'Unexpected guard definition'; end if;
  execute replace(original,anchor,extra||anchor);
end $$;

-- Service-only coordination across concurrent Vercel instances. No tenant data.
create table public.ai_provider_windows (
  route text primary key check (route in ('groq','openrouter','huggingface','phase4_probe')),
  until_at timestamptz not null
);
alter table public.ai_provider_windows enable row level security;
revoke all on public.ai_provider_windows from public,anon,authenticated,service_role;
grant select, update on public.ai_provider_windows to service_role;
insert into public.ai_provider_windows(route,until_at) values
  ('groq','epoch'),('openrouter','epoch'),('huggingface','epoch'),
  ('phase4_probe',clock_timestamp()+interval '30 minutes');

-- One invocation during this release, even if the build is retried.
create function public.claim_phase4_probe() returns boolean
language plpgsql security invoker set search_path='' as $$
begin
  update public.ai_provider_windows set until_at='epoch'
    where route='phase4_probe' and until_at>clock_timestamp();
  return found;
end $$;
revoke all on function public.claim_phase4_probe() from public,anon,authenticated;
grant execute on function public.claim_phase4_probe() to service_role;
