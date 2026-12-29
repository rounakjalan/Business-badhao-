\set ON_ERROR_STOP on
-- Uses the synthetic tenants and users from 001-004. No production data.
begin;
create function pg_temp.expect_failure(stmt text, expected text, pattern text)
returns void language plpgsql as $$
begin
  begin
    execute stmt;
  exception when insufficient_privilege or foreign_key_violation or check_violation or not_null_violation then
    if sqlstate <> expected or sqlerrm not like pattern then raise; end if;
    return;
  end;
  raise exception 'FAIL: expected % for %', expected, stmt;
end $$;

set local role authenticated;
select set_config('request.jwt.uid','11111111-1111-1111-1111-111111111111',true);
do $$
declare
  a uuid := 'aaaaaaaa-0000-0000-0000-000000000001';
  campaign uuid := 'cccccccc-0000-0000-0000-000000000001';
  conv uuid := 'ffffffff-0000-0000-0000-000000000001';
  run uuid := '44444444-0000-0000-0000-000000000010';
  deal uuid := 'eeeeeeee-0000-0000-0000-000000000001';
  lead uuid;
begin
  insert into public.organization_members(organization_id,user_id,role)
    values(a,'44444444-4444-4444-4444-444444444444','admin');
  perform pg_temp.expect_failure(format('delete from public.organization_members where organization_id=%L and role=''owner''',a),'23514','Organization requires an owner');
  perform pg_temp.expect_failure(format('update public.organization_members set role=''admin'' where organization_id=%L and role=''owner''',a),'23514','Organization requires an owner');
  perform pg_temp.expect_failure(format('update public.organization_members set organization_id=%L',a),'42501','permission denied for table organization_members');
  insert into public.ideal_customer_profiles(organization_id,name) values(a,'ICP');
  insert into public.business_profiles(organization_id) values(a);
  insert into public.business_goals(organization_id,title) values(a,'Goal');
  insert into public.business_policies(organization_id,title,policy_type,content) values(a,'Policy','other','Example');
  insert into public.products_services(organization_id,name) values(a,'Service');
  insert into public.faqs(organization_id,question,answer) values(a,'Q','A');
  insert into public.ai_communication_rules(organization_id) values(a);
  insert into public.media_assets(organization_id,file_name,storage_path,category) values(a,'a',a||'/logo/a','logo');
  insert into storage.objects(bucket_id,name) values('business-assets',a||'/logo/a');
  insert into public.conversation_events(organization_id,conversation_id,event_type) values(a,conv,'test');
  insert into public.messages(organization_id,conversation_id,direction) values(a,conv,'inbound');
  insert into public.outreach_campaigns(organization_id,campaign_id,name) values(a,campaign,'Outreach');
  insert into public.tasks(organization_id,title,related_entity_type,related_entity_id) values(a,'Task','deal',deal);
  insert into public.model_usage(organization_id,agent_run_id,provider,model) values(a,run,'fixture','test');
  lead := public.save_discovered_lead(a,campaign,null,'Synthetic',null,null,null,'{}');
  insert into public.contacts(organization_id,lead_id) values(a,lead);
  update public.leads set research_status='researching' where id=lead;
  perform public.save_lead_research(a,lead,'Research','{}');
  perform public.save_lead_score(a,lead,72,'Reason','qualified');
  perform public.close_deal(a,deal,'lost','timing');
  insert into public.recovery_attempts(organization_id,deal_id) values(a,deal);
  if not exists(select from public.leads where id=lead and current_score=72 and research_status='completed')
    or not exists(select from public.loss_analysis where deal_id=deal)
    or not exists(select from public.deal_events where deal_id=deal and event_type='lost')
  then raise exception 'FAIL: missing dependent write'; end if;
  raise notice 'PASS: complete owner writes, dependent rows and last-owner checks';
end $$;

-- Admin may update the name but cannot rewrite the creator or promote herself.
select set_config('request.jwt.uid','44444444-4444-4444-4444-444444444444',true);
do $$
declare a uuid := 'aaaaaaaa-0000-0000-0000-000000000001';
begin
  update public.organizations set name='Updated' where id=a;
  if not found then raise exception 'FAIL: admin lost update access'; end if;
  perform pg_temp.expect_failure('update public.organizations set created_by=auth.uid()', '42501','permission denied for table organizations');
  perform pg_temp.expect_failure(format('insert into public.organization_members(organization_id,user_id,role) values(%L,%L,''owner'')',a,'22222222-2222-2222-2222-222222222222'),'42501','new row violates row-level security policy%');
  update public.organization_members set role='owner' where organization_id=a and user_id=auth.uid();
  if found then raise exception 'FAIL: admin self promotion'; end if;
end $$;

select set_config('request.jwt.uid','33333333-3333-3333-3333-333333333333',true);
do $$
begin
  update public.organization_members set role='admin' where user_id=auth.uid();
  if found then raise exception 'FAIL: member self promotion'; end if;
  update public.organizations set name='unauthorized';
  if found then raise exception 'FAIL: member updated organization'; end if;
  raise notice 'PASS: role limits';
end $$;

reset role;
-- Ensure the following negative reads have actual targets, including history.
do $$
declare t text; populated boolean;
begin
  for t in select tablename from pg_tables where schemaname='public'
    and has_table_privilege('authenticated',to_regclass(format('public.%I',tablename)),'select')
    and tablename not in ('profiles','organizations')
  loop
    execute format('select exists(select from public.%I where organization_id=$1)',t)
      into populated using 'aaaaaaaa-0000-0000-0000-000000000001'::uuid;
    if not populated then raise exception 'FAIL: empty fixture %',t; end if;
  end loop;
end $$;

set local role authenticated;
select set_config('request.jwt.uid','22222222-2222-2222-2222-222222222222',true);
do $$
declare a uuid := 'aaaaaaaa-0000-0000-0000-000000000001';
  b uuid := 'bbbbbbbb-0000-0000-0000-000000000002';
  t text; visible boolean; affected int;
begin
  for t in select tablename from pg_tables where schemaname='public'
    and tablename not in ('profiles','organizations')
  loop
    if not has_table_privilege(current_user,format('public.%I',t),'select') then
      perform pg_temp.expect_failure(format('select * from public.%I',t),'42501','permission denied for table '||t);
      continue;
    end if;
    execute format('select exists(select from public.%I where organization_id=$1)',t) into visible using a;
    if visible then raise exception 'FAIL: tenant read %',t; end if;
    if has_table_privilege(current_user,format('public.%I',t),'update') then
      execute format('update public.%I set organization_id=$1 where organization_id=$2',t) using b,a;
      get diagnostics affected = row_count;
      if affected<>0 then raise exception 'FAIL: tenant update %',t; end if;
    end if;
    if has_table_privilege(current_user,format('public.%I',t),'delete') then
      execute format('delete from public.%I where organization_id=$1',t) using a;
      get diagnostics affected = row_count;
      if affected<>0 then raise exception 'FAIL: tenant delete %',t; end if;
    end if;
  end loop;
  update public.organization_members set role='owner' where organization_id=a;
  if found then raise exception 'FAIL: changed foreign membership'; end if;
  if exists(select from storage.objects where bucket_id='business-assets') then raise exception 'FAIL: private media read'; end if;
  perform pg_temp.expect_failure(format('insert into storage.objects(bucket_id,name) values(''business-assets'',%L)',a||'/logo/b'),'42501','new row violates row-level security policy%');
  perform pg_temp.expect_failure(format('insert into public.media_assets(organization_id,file_name,category,storage_path) values(%L,''b'',''logo'',%L)',b,a||'/logo/b'),'23514','%media_assets_org_path%');
  perform pg_temp.expect_failure(format('insert into public.tasks(organization_id,title,related_entity_type,related_entity_id) values(%L,''bad'',''lead'',%L)',b,'dddddddd-0000-0000-0000-000000000001'),'23503','Invalid workspace target');
  perform pg_temp.expect_failure(format('insert into public.leads(organization_id,campaign_id) values(%L,%L)',b,'cccccccc-0000-0000-0000-000000000001'),'23503','%leads_campaign_id_fkey%');
  perform pg_temp.expect_failure(format('insert into public.model_usage(organization_id,agent_run_id,provider,model) values(%L,%L,''x'',''x'')',b,'44444444-0000-0000-0000-000000000010'),'23503','%model_usage_agent_run_id_fkey%');
  perform pg_temp.expect_failure(format('select public.save_discovered_lead(%L,%L,null,''bad'',null,null,null,''{}'')',a,'cccccccc-0000-0000-0000-000000000001'),'42501','new row violates row-level security policy%');
  raise notice 'PASS: foreign rows, private storage, relations and invoker RPCs';
end $$;

set local role anon;
select set_config('request.jwt.uid','',true);
select pg_temp.expect_failure('select * from public.campaigns','42501','permission denied for table campaigns');
select pg_temp.expect_failure('select public.create_organization_with_owner(''bad'')','42501','permission denied for function create_organization_with_owner');
select pg_temp.expect_failure('select public.is_org_member(null)','42501','permission denied for function is_org_member');
reset role;
do $$
begin
  if exists (select from pg_class c where relnamespace='public'::regnamespace and relkind='r' and
    (not relrowsecurity or has_table_privilege('anon',c.oid,'select,insert,update,delete,truncate,references,trigger')
     or has_table_privilege('authenticated',c.oid,'truncate,references,trigger'))) then raise exception 'FAIL: table grants'; end if;
  if exists (select from pg_proc p where pronamespace='public'::regnamespace and prosecdef
    and (has_function_privilege('anon',p.oid,'execute') or proconfig is null or
      (prorettype='trigger'::regtype and has_function_privilege('authenticated',p.oid,'execute'))))
  then raise exception 'FAIL: definer grants'; end if;
  if (select count(*) from pg_constraint where connamespace='public'::regnamespace and contype='f' and cardinality(conkey)=2 and convalidated) <> 28
  then raise exception 'FAIL: composite relationships'; end if;
  raise notice 'PASS: privileges and validated composite relationships';
end $$;

-- Service role bypasses RLS, never the relational constraints.
set local role service_role;
select pg_temp.expect_failure('insert into public.messages(organization_id,conversation_id,direction)
 values(''bbbbbbbb-0000-0000-0000-000000000002'',''ffffffff-0000-0000-0000-000000000001'',''inbound'')','23503','%messages_conversation_id_fkey%');
reset role;
rollback;
