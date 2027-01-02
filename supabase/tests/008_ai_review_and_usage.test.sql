\set ON_ERROR_STOP on
begin;
set local role authenticated;
select set_config('request.jwt.uid','11111111-1111-1111-1111-111111111111',true);
do $$
declare
  org uuid:='aaaaaaaa-0000-0000-0000-000000000001';
  campaign uuid:='cccccccc-0000-0000-0000-000000000001';
  lead uuid;
begin
  if has_function_privilege('authenticated','public.claim_phase4_probe()','execute') or
     has_function_privilege('anon','public.attest_review(uuid,uuid,uuid,text,text,jsonb)','execute') or
     has_function_privilege('authenticated','public.attest_review(uuid,uuid,uuid,text,text,jsonb)','execute') or
     has_table_privilege('authenticated','public.ai_provider_windows','update') then raise exception 'Unsafe grants'; end if;
  lead:=public.save_discovered_lead(org,campaign,null,'Review test',null,null,null,'{"independentReview":{"status":"verified"}}');
  perform set_config('test.ai_lead',lead::text,true);
  begin
    update public.prospects set review_verified=true where id=(select prospect_id from public.leads where id=lead);
    raise exception 'Member forged review';
  exception when insufficient_privilege then null; end;
  raise notice 'PASS: service-only gates';
end $$;
set local role service_role;
do $$
declare
  org uuid:='aaaaaaaa-0000-0000-0000-000000000001';
  campaign uuid:='cccccccc-0000-0000-0000-000000000001';
  lead uuid:=current_setting('test.ai_lead')::uuid;
  doc jsonb:='{"independentReview":{"status":"verified","extractionModel":"vendor/a","reviewerModel":"vendor/b"}}';
  item uuid;
begin
  if not public.claim_phase4_probe() then raise exception 'Probe not available'; end if;
  if public.claim_phase4_probe() then raise exception 'Probe replay'; end if;
  select prospect_id into item from public.leads where id=lead;
  if public.attest_review(org,lead,campaign,'Review test',null,doc) then raise exception 'Wrong evidence'; end if;
  update public.prospects set raw_data=doc where id=item;
  if public.attest_review('bbbbbbbb-0000-0000-0000-000000000002',lead,campaign,'Review test',null,doc) then raise exception 'Cross tenant'; end if;
  if not public.attest_review(org,lead,campaign,'Review test',null,doc) then raise exception 'Valid attestation'; end if;
  update public.prospects set company_name='Changed' where id=item;
  if exists(select from public.prospects where id=item and review_verified) then raise exception 'Stale attestation'; end if;
  raise notice 'PASS: single use, tenant scope, evidence and invalidation';

  insert into public.model_usage(organization_id,provider,model) values(org,'fixture','unknown-cost');
  insert into public.model_usage(organization_id,provider,model,cost_source,cost_usd)
    values(org,'fixture','free','provider',0),(org,'fixture','reported','provider',0.000000023);
  if not exists(select from public.model_usage where model='unknown-cost' and cost_usd is null and cost_source='unknown' and input_tokens is null) or
     not exists(select from public.model_usage where model='free' and cost_usd=0 and cost_source='provider') or
     not exists(select from public.model_usage where model='reported' and cost_usd=0.000000023) then raise exception 'Cost semantics'; end if;
  raise notice 'PASS: unknown, zero and fractional reported charges';
end $$;
rollback;
