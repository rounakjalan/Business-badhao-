\set ON_ERROR_STOP on
-- Isolated fixtures only. The owner, member and foreign workspace come from 001.
begin;
set local role authenticated;
select set_config('request.jwt.uid','11111111-1111-1111-1111-111111111111',true);
insert into public.organization_members(organization_id,user_id,role)
values('aaaaaaaa-0000-0000-0000-000000000001','22222222-2222-2222-2222-222222222222','member');

do $$
declare
  org uuid:='aaaaaaaa-0000-0000-0000-000000000001';
  camp uuid:=public.save_campaign_with_icp(org,'Test safe launch',null,null,null,true,null);
  lead uuid:=public.save_discovered_lead(org,camp,null,'Synthetic','Test@example.test','+91 98765 43210',null,'{}');
  conv uuid;
  msg uuid;
begin
  if not exists(select from public.campaigns where id=camp and acquisition_authorized and not whatsapp_authorized
    and not whatsapp_auto_outreach_enabled) then raise exception 'Unsafe defaults'; end if;
  insert into public.conversations(organization_id,campaign_id,lead_id,channel)
    values(org,camp,lead,'email') returning id into conv;
  insert into public.messages(organization_id,lead_id,conversation_id,direction,channel,sender_type,body,to_address)
    values(org,lead,conv,'outbound','email','human','Hello','Test@example.test') returning id into msg;
  perform set_config('test.intent',jsonb_build_object('org',org,'lead',lead,'campaign',camp,'conversation',conv,
    'recipient','test@example.test','actor',auth.uid(),'approved',true,'channel','email','kind','initial',
    'mode','claim','attempt',msg,'body','Hello')::text,true);
  raise notice 'PASS: explicit launch with unattended initial outreach off';
end $$;

select set_config('request.jwt.uid','22222222-2222-2222-2222-222222222222',true);
do $$
declare
  req jsonb:=current_setting('test.intent')::jsonb;
  org uuid:=(req->>'org')::uuid;
  conv uuid:=(req->>'conversation')::uuid;
begin
  if has_function_privilege('authenticated','public.communication_guard(jsonb)','execute')
    or has_function_privilege('anon','public.communication_guard(jsonb)','execute')
    or has_table_privilege('authenticated','public.communication_permissions','insert')
    or has_table_privilege('authenticated','public.communication_dispatches','update') then raise exception 'public grant'; end if;
  begin
    update public.campaigns set whatsapp_authorized=true,whatsapp_auto_outreach_enabled=true where id=(req->>'campaign')::uuid;
    raise exception 'member authorized automation';
  exception when insufficient_privilege then null; end;
  begin
    perform public.save_campaign_with_icp(org,'Illegal launch',null,null,null,true,null);
    raise exception 'member launched';
  exception when insufficient_privilege then null; end;
  begin
    insert into public.ai_communication_rules(organization_id) values(org);
    raise exception 'member set AI policy';
  exception when insufficient_privilege then null; end;
  begin
    update public.messages set inbound_at=now() where id=(req->>'attempt')::uuid;
    raise exception 'member forged inbound';
  exception when insufficient_privilege then null; end;
  update public.conversations set owner='human' where id=conv;
  if not found then raise exception 'member takeover blocked'; end if;
  begin
    update public.conversations set owner='ai' where id=conv;
    raise exception 'member resumed AI';
  exception when insufficient_privilege then null; end;
  raise notice 'PASS: member takeover allowed, sensitive mutations denied';
end $$;
select set_config('request.jwt.uid','11111111-1111-1111-1111-111111111111',true);
update public.conversations set owner='ai' where id=(current_setting('test.intent')::jsonb->>'conversation')::uuid;

set local role service_role;
create function pg_temp.expect_guard(req jsonb,expected text) returns void language plpgsql as $$
declare actual text:=public.communication_guard(req);
begin
  if actual is distinct from expected then raise exception 'Expected %, received %', expected,actual; end if;
end $$;
do $$
declare
  req jsonb:=current_setting('test.intent')::jsonb;
  org uuid:=(req->>'org')::uuid;
  lead uuid:=(req->>'lead')::uuid;
  conv uuid:=(req->>'conversation')::uuid;
  camp uuid:=(req->>'campaign')::uuid;
  permission jsonb:=req||'{"mode":"permission","state":"granted","evidence":"synthetic opt-in"}';
  msg uuid;
  incoming uuid;
  wa uuid;
  auto_req jsonb;
  agent jsonb;
begin
  perform pg_temp.expect_guard(req||'{"org":"bbbbbbbb-0000-0000-0000-000000000002"}','unauthorized');
  perform pg_temp.expect_guard(req||'{"approved":false}','approval_required');
  perform pg_temp.expect_guard(req||'{"recipient":"a,b@example.test"}','invalid_recipient');
  perform pg_temp.expect_guard(req||'{"kind":"recovery"}','unsupported');
  perform pg_temp.expect_guard(req,'permission_required');
  perform pg_temp.expect_guard(permission||'{"actor":"22222222-2222-2222-2222-222222222222"}','unauthorized');
  perform pg_temp.expect_guard(permission,'ok');
  perform pg_temp.expect_guard(req,'not_qualified');
  update public.leads set qualification_status='qualified',current_score=80,research_status='completed' where id=lead;
  perform pg_temp.expect_guard(req,'research_required');
  insert into public.lead_research(organization_id,lead_id,source,summary,findings)
    values(org,lead,'ai','Verified','{"confidence":"low","verifiedInformation":[]}');
  perform pg_temp.expect_guard(req,'research_required');
  update public.lead_research set findings='{"confidence":"high","verifiedInformation":["synthetic evidence"]}' where lead_id=lead;
  perform pg_temp.expect_guard(req,'score_required');
  perform public.save_lead_score(org,lead,80,'Synthetic qualification','qualified');
  perform pg_temp.expect_guard(req||'{"body":"changed"}','message_changed');
  perform pg_temp.expect_guard(req||'{"recipient":"elsewhere@example.test"}','recipient_changed');
  update public.campaigns set status='paused' where id=camp;
  perform pg_temp.expect_guard(req,'campaign_inactive');
  update public.campaigns set status='active' where id=camp;
  perform pg_temp.expect_guard(req,'activation_required');
  update public.campaigns set acquisition_authorized=true,whatsapp_auto_outreach_enabled=true where id=camp;
  raise notice 'PASS: tenant, approval, evidence, score and campaign gates';

  insert into public.conversations(organization_id,campaign_id,lead_id,channel)
    values(org,camp,lead,'whatsapp') returning id into wa;
  auto_req:=(req-'actor')||jsonb_build_object('mode','check','kind','template','version',0,
    'channel','whatsapp','recipient','919876543210','conversation',wa);
  perform pg_temp.expect_guard(auto_req,'permission_required');
  perform pg_temp.expect_guard(permission||'{"channel":"whatsapp","recipient":"+91 98765 43210"}','ok');
  perform pg_temp.expect_guard(auto_req,'approval_required');
  update public.campaigns set whatsapp_authorized=true where id=camp;
  perform pg_temp.expect_guard(auto_req,'independent_review_required');
  update public.prospects set raw_data='{"independentReview":{"status":"verified","extractionModel":"a","reviewerModel":"b"}}' where id=(select prospect_id from public.leads where id=lead);
  perform pg_temp.expect_guard(auto_req,'independent_review_required');
  if not public.attest_review(org,lead,camp,'Synthetic',null,'{"independentReview":{"status":"verified","extractionModel":"a","reviewerModel":"b"}}') then raise exception 'Review attestation failed'; end if;
  perform pg_temp.expect_guard(auto_req,'ok');
  perform pg_temp.expect_guard(auto_req||'{"mode":"claim","template":"obsolete","language":"en"}','template_changed');
  perform pg_temp.expect_guard(permission||'{"state":"suppressed"}','ok');
  perform pg_temp.expect_guard(req,'suppressed');
  perform pg_temp.expect_guard(permission,'ok');
  raise notice 'PASS: channel separation, normalized address, historical preference insufficient';
  -- CONCURRENT FIXTURE
  update public.messages set before_dispatch_guard=true where id=(req->>'attempt')::uuid;
  perform pg_temp.expect_guard(req,'legacy_delivery_unresolved');
  update public.messages set before_dispatch_guard=false where id=(req->>'attempt')::uuid;
  perform pg_temp.expect_guard(req,'ok');
  perform pg_temp.expect_guard(req,'duplicate');
  perform pg_temp.expect_guard(req||'{"mode":"finish","outcome":"declined"}','ok');
  insert into public.messages(organization_id,lead_id,conversation_id,direction,channel,sender_type,body,to_address)
    values(org,lead,conv,'outbound','email','human','Hello','test@example.test') returning id into msg;
  req:=req||jsonb_build_object('attempt',msg);
  perform pg_temp.expect_guard(req,'ok');
  perform pg_temp.expect_guard(req||'{"mode":"finish","outcome":"uncertain"}','ok');
  perform pg_temp.expect_guard(req||jsonb_build_object('attempt',gen_random_uuid()),'duplicate');
  perform pg_temp.expect_guard(auto_req,'duplicate');
  raise notice 'PASS: confirmed failure permits fresh approval, uncertain delivery blocks both channels';

  insert into public.messages(organization_id,lead_id,conversation_id,direction,channel,sender_type,from_address,external_id,body,inbound_at)
    values(org,lead,conv,'inbound','email','lead','test@example.test','synthetic-inbound','Question',clock_timestamp()) returning id into incoming;
  insert into public.messages(organization_id,lead_id,conversation_id,direction,channel,sender_type,body,to_address)
    values(org,lead,conv,'outbound','email','agent','Hello','test@example.test') returning id into msg;
  begin
    insert into public.messages(organization_id,lead_id,conversation_id,direction,channel,sender_type,external_id)
      values(org,lead,conv,'inbound','email','lead','synthetic-inbound');
    raise exception 'Duplicate event stored';
  exception when unique_violation then null; end;
  update public.leads set research_status='pending',qualification_status='pending' where id=lead;
  agent:=(req-'actor')||jsonb_build_object('kind','agent','version',2,'event','synthetic-inbound','attempt',msg);
  perform pg_temp.expect_guard(agent||'{"mode":"check"}','ok');
  update public.conversations set owner='human' where id=conv;
  perform pg_temp.expect_guard(agent,'ownership_changed');
  perform pg_temp.expect_guard(req||jsonb_build_object('kind','reply','event',incoming,'mode','check'),'ok');
  update public.conversations set owner='ai' where id=conv;
  perform pg_temp.expect_guard(agent,'ownership_changed');
  agent:=agent||'{"version":4}';
  perform pg_temp.expect_guard(agent||'{"event":"wrong"}','inbound_required');
  perform pg_temp.expect_guard(agent,'ok');
  perform pg_temp.expect_guard(agent||jsonb_build_object('attempt',gen_random_uuid()),'duplicate');
  perform pg_temp.expect_guard(permission||'{"mode":"optout","state":"withdrawn"}','ok');
  perform pg_temp.expect_guard(agent,'withdrawn');
  perform pg_temp.expect_guard(permission,'ok');
  perform pg_temp.expect_guard(agent,'inbound_required');
  raise notice 'PASS: fresh inbound, takeover, hand-back version, reply dedup and withdrawal';
end $$;
rollback;
