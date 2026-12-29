\set ON_ERROR_STOP on
-- Extra fixtures on top of 001-004. Roll back even the injected failures.
begin;
set local role authenticated;
select set_config('request.jwt.uid','11111111-1111-1111-1111-111111111111',true);
insert into public.organization_members(organization_id,user_id,role)
values('aaaaaaaa-0000-0000-0000-000000000001','22222222-2222-2222-2222-222222222222','owner');

select set_config('request.jwt.uid','22222222-2222-2222-2222-222222222222',true);
do $$
begin
  begin
    update public.campaigns set created_by='44444444-4444-4444-4444-444444444444'
      where id='cccccccc-0000-0000-0000-000000000001';
    raise exception 'FAIL: campaign attribution forgery';
  exception when foreign_key_violation then
    if sqlerrm <> 'Invalid workspace creator' then raise; end if;
  end;
  begin
    update public.campaigns set organization_id='bbbbbbbb-0000-0000-0000-000000000002'
      where id='cccccccc-0000-0000-0000-000000000001';
    raise exception 'FAIL: moved campaign between tenants';
  exception when check_violation then
    if sqlerrm <> 'Organization cannot be changed' then raise; end if;
  end;
  delete from public.organization_members
    where organization_id='aaaaaaaa-0000-0000-0000-000000000001' and user_id='11111111-1111-1111-1111-111111111111';
  if not found then raise exception 'FAIL: legitimate owner succession'; end if;
end $$;
select set_config('request.jwt.uid','11111111-1111-1111-1111-111111111111',true);
do $$
begin
  begin
    insert into public.organization_members(organization_id,user_id,role)
      values('aaaaaaaa-0000-0000-0000-000000000001',auth.uid(),'owner');
    raise exception 'FAIL: departed creator regained owner';
  exception when insufficient_privilege then
    if sqlerrm not like 'new row violates row-level security policy%' then raise; end if;
  end;
  raise notice 'PASS: dual membership, ownership transfer and former creator isolation';
end $$;
reset role;

create function pg_temp.reject_dependent_write() returns trigger language plpgsql as $$
begin
  raise check_violation using message = 'simulated dependent write failure';
end $$;
create trigger fail_lead before insert on public.leads for each row execute function pg_temp.reject_dependent_write();
create trigger fail_research before insert on public.lead_research for each row execute function pg_temp.reject_dependent_write();
create trigger fail_score before insert on public.lead_scores for each row execute function pg_temp.reject_dependent_write();
create trigger fail_loss before insert on public.loss_analysis for each row execute function pg_temp.reject_dependent_write();

set local role authenticated;
select set_config('request.jwt.uid','22222222-2222-2222-2222-222222222222',true);
do $$
declare
  a uuid := 'aaaaaaaa-0000-0000-0000-000000000001';
  campaign uuid := 'cccccccc-0000-0000-0000-000000000001';
  lead uuid := 'dddddddd-0000-0000-0000-000000000001';
  deal uuid := 'eeeeeeee-0000-0000-0000-000000000001';
begin
  update public.leads set research_status='researching' where id=lead;
  begin
    perform public.save_campaign_with_icp(a,'',null,null,null,false,'{"targetCustomer":"rollback target"}');
    raise exception 'FAIL: blank campaign accepted';
  exception when check_violation then
    if sqlerrm not like '%campaigns_name_check%' then raise; end if;
  end;
  if exists (select from public.ideal_customer_profiles where description='rollback target') then
    raise exception 'FAIL: orphaned ICP';
  end if;
  if public.save_campaign_with_icp(a,'Test draft',null,null,null,false,'{"targetCustomer":"synthetic"}') is null
    then raise exception 'FAIL: campaign creation'; end if;
  for operation in 1..4 loop
    begin
      case operation
        when 1 then perform public.save_discovered_lead(a,campaign,null,'Rollback fixture',null,null,null,'{}');
        when 2 then perform public.save_lead_research(a,lead,'Rollback','{}');
        when 3 then perform public.save_lead_score(a,lead,73,null,'qualified');
        when 4 then perform public.close_deal(a,deal,'lost','test');
      end case;
      raise exception 'FAIL: did not reject dependent write %', operation;
    exception when check_violation then
      if sqlerrm <> 'simulated dependent write failure' then raise; end if;
    end;
  end loop;
  if exists(select from public.prospects where company_name='Rollback fixture')
    or not exists(select from public.leads where id=lead and research_status='researching' and current_score is null and qualification_status='pending')
    or exists(select from public.deal_events where deal_id=deal)
    or not exists(select from public.deals where id=deal and status='new')
  then raise exception 'FAIL: partial write'; end if;
  perform public.close_deal(a,deal,'won',null);
  if not exists(select from public.deals where id=deal and status='won') then raise exception 'FAIL: legitimate close'; end if;
  raise notice 'PASS: five atomic write rollbacks and a legitimate close';
end $$;
rollback;
