-- Stage 5 ward module tests. Runs after rls_and_rules.sql on the same database (reuses its users and unit).
-- Synthetic patients only.
\set ON_ERROR_STOP on
set client_min_messages = warning;

create or replace function pg_temp.as_user(p uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', coalesce(p::text, ''), false);
  if p is null then set role anon; else set role authenticated; end if;
end $$;
create or replace function pg_temp.expect_error(p_sql text, p_like text) returns void language plpgsql as $$
begin
  begin execute p_sql;
  exception when others then
    if sqlerrm ilike '%' || p_like || '%' then return; end if;
    raise exception 'expected error like "%" but got "%" for: %', p_like, sqlerrm, p_sql;
  end;
  raise exception 'expected error like "%" but statement succeeded: %', p_like, p_sql;
end $$;

-- a senior resident for escalation, and a free bed
insert into auth.users values ('00000000-0000-0000-0000-0000000005e1', 'sr@test');
insert into public.staff (user_id, full_name) values ('00000000-0000-0000-0000-0000000005e1', 'Dr Test SR');
insert into public.unit_members (unit_id, user_id, role_code)
select id, '00000000-0000-0000-0000-0000000005e1', 'senior_resident' from public.units where code = 'VI';
create temp table s5 as
select (select id from public.units where code = 'VI') unit6, (select id from public.institutions) inst,
  (select b.id from public.ward_beds b where b.active and not exists
     (select 1 from public.bed_assignments x where x.bed_id = b.id and x.to_at is null) order by b.label limit 1) bed;
grant select on s5 to authenticated;

-- 1. structured wound / drains / intake-output on a round
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
insert into public.patients (institution_id, uhid, full_name, age_years, sex) select inst, 'S5-0001', 'Synthetic Ward Patient', 52, 'F' from s5;
select public.admit_patient((select id from public.patients where uhid = 'S5-0001'), unit6, 'IP-S5-1', bed) from s5;
select public.add_ward_round(jsonb_build_object('admission_id', (select id from public.admissions where ip_number = 'IP-S5-1'),
  'clinical_status', 'stable', 'complaints', 'Mild pain at wound', 'plan', 'Continue',
  'wound', jsonb_build_object('site', 'Midline', 'status', 'healthy', 'discharge', 'none', 'dressing', 'changed'),
  'drains', jsonb_build_array(jsonb_build_object('name', 'Right iliac fossa', 'type', 'tube', 'output_ml', 80, 'nature', 'serous')),
  'intake_output', jsonb_build_object('intake_ml', 2400, 'urine_ml', 1500, 'other_ml', 0)));
select public.add_ward_round(jsonb_build_object('admission_id', (select id from public.admissions where ip_number = 'IP-S5-1'),
  'clinical_status', 'improving', 'complaints', 'None', 'plan', 'Plan discharge', 'wound', '{}'::jsonb, 'drains', '[]'::jsonb));
do $$ begin
  if (select count(*) from public.ward_round_entries e join public.admissions a on a.id = e.admission_id
      where a.ip_number = 'IP-S5-1' and e.wound->>'status' = 'healthy' and e.drains->0->>'output_ml' = '80'
        and (e.intake_output->>'intake_ml')::int = 2400) <> 1 then raise exception 'structured round fields not saved'; end if;
  if (select count(*) from public.ward_round_entries e join public.admissions a on a.id = e.admission_id
      where a.ip_number = 'IP-S5-1' and e.wound is null and e.drains is null and e.intake_output is null) <> 1 then
    raise exception 'empty structured fields should be stored as null'; end if;
end $$;
select pg_temp.expect_error($q$select public.add_ward_round(jsonb_build_object('admission_id', (select id from public.admissions where ip_number = 'IP-S5-1'),
  'clinical_status', 'stable', 'drains', '{"name":"x"}'::jsonb))$q$, 'structured_check');

-- amendments to structured fields carry JSON and keep the old value
insert into public.ward_round_amendments (entry_id, field, new_value, reason)
select e.id, 'drains', '[{"name":"Right iliac fossa","type":"tube","output_ml":60,"nature":"serous"}]', 'Output misread'
from public.ward_round_entries e join public.admissions a on a.id = e.admission_id where a.ip_number = 'IP-S5-1' and e.drains is not null;
do $$ begin
  if (select old_value::jsonb->0->>'output_ml' from public.ward_round_amendments where field = 'drains') <> '80' then
    raise exception 'drains old value not kept'; end if;
end $$;
select pg_temp.expect_error($q$insert into public.ward_round_amendments (entry_id, field, new_value, reason)
  select e.id, 'wound', 'healthy', 'Typed text' from public.ward_round_entries e where e.wound is not null$q$, 'not valid');
select pg_temp.expect_error($q$insert into public.ward_round_amendments (entry_id, field, new_value, reason)
  select e.id, 'drains', '{"name":"x"}', 'Wrong shape' from public.ward_round_entries e where e.drains is not null$q$, 'not valid');
reset role;

-- 2. consultations
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select public.request_consultation((select id from public.admissions where ip_number = 'IP-S5-1'), 'Cardiology', 'Pre-op fitness, ECG changes', 'urgent');
select public.request_consultation((select id from public.admissions where ip_number = 'IP-S5-1'), 'Medicine', 'Sugar control');
select pg_temp.expect_error($q$select public.request_consultation((select id from public.admissions where ip_number = 'IP-S5-1'), ' ', 'x')$q$, 'specialty');
select pg_temp.expect_error($q$select public.request_consultation((select id from public.admissions where ip_number = 'IP-S5-1'), 'Medicine', '')$q$, 'reason');
select pg_temp.expect_error($q$insert into public.consultations (admission_id, unit_id, specialty, reason) select id, unit_id, 'X', 'Y' from public.admissions where ip_number = 'IP-S5-1'$q$, 'permission denied');
select public.record_consultation((select id from public.consultations where specialty = 'Cardiology'), 'Fit for surgery under GA. Continue beta blocker.');
select pg_temp.expect_error($q$select public.record_consultation((select id from public.consultations where specialty = 'Cardiology'), 'Changed')$q$, 'already recorded');
select pg_temp.expect_error($q$select public.cancel_consultation((select id from public.consultations where specialty = 'Cardiology'), 'Not needed')$q$, 'still awaited');
select pg_temp.expect_error($q$select public.cancel_consultation((select id from public.consultations where specialty = 'Medicine'), ' ')$q$, 'reason');
select pg_temp.expect_error($q$update public.consultations set opinion = 'edited'$q$, 'permission denied');
select public.request_consultation((select id from public.admissions where ip_number = 'IP-S5-1'), 'Cardiology', 'Review after surgery', 'routine', null,
  (select id from public.consultations where specialty = 'Cardiology' and status = 'seen'));
do $$ begin
  if (select status || ':' || recorded_by_name from public.v_consultations where specialty = 'Cardiology' and follow_up_of is null) <> 'seen:Dr Test PG' then
    raise exception 'opinion not recorded'; end if;
  if (select count(*) from public.v_consultations where status = 'requested') <> 2 then raise exception 'awaited opinions wrong'; end if;
  if (select consults_awaited from public.v_ward_flags f join public.admissions a on a.id = f.admission_id where a.ip_number = 'IP-S5-1') <> 2 then
    raise exception 'ward flags awaited count wrong'; end if;
end $$;
select public.cancel_consultation((select id from public.consultations where specialty = 'Medicine'), 'Sugars settled on diet');
reset role;
-- the nurse can read opinions but not request; the outsider sees nothing
select pg_temp.as_user('00000000-0000-0000-0000-0000000000c3');
do $$ begin if (select count(*) from public.v_consultations) <> 3 then raise exception 'nurse cannot read opinions'; end if; end $$;
select pg_temp.expect_error($q$select public.request_consultation((select admission_id from public.consultations limit 1), 'Medicine', 'x')$q$, 'round.write');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000000000d4');
do $$ begin if exists (select 1 from public.consultations) or exists (select 1 from public.v_ward_flags) then raise exception 'outsider sees ward data'; end if; end $$;
reset role;

-- 3. high-priority flag
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select pg_temp.expect_error($q$select public.set_priority_flag((select id from public.admissions where ip_number = 'IP-S5-1'), true, '')$q$, 'why this patient');
select public.set_priority_flag((select id from public.admissions where ip_number = 'IP-S5-1'), true, 'Watch for leak, POD 3');
do $$ begin
  if (select f.priority_flag::text || ':' || f.priority_set_by_name from public.v_ward_flags f join public.admissions a on a.id = f.admission_id
      where a.ip_number = 'IP-S5-1') <> 'true:Dr Test PG' then raise exception 'priority flag not set'; end if;
end $$;
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f6');
select pg_temp.expect_error($q$select public.set_priority_flag((select id from public.admissions where ip_number = 'IP-S5-1'), false)$q$, 'round.write');
reset role;
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select public.set_priority_flag((select id from public.admissions where ip_number = 'IP-S5-1'), false);
do $$ begin if (select priority_flag or priority_reason is not null from public.admissions where ip_number = 'IP-S5-1') then raise exception 'priority not cleared'; end if; end $$;

-- 4. tasks: Not applicable, history, escalation
insert into public.care_tasks (admission_id, kind, description, due_on)
select id, 'investigation', 'S5 repeat ECG', private.today_ist() - 3 from public.admissions where ip_number = 'IP-S5-1';
insert into public.care_tasks (admission_id, kind, description, due_on)
select id, 'dressing', 'S5 dressing check', private.today_ist() - 1 from public.admissions where ip_number = 'IP-S5-1';
insert into public.care_tasks (admission_id, kind, description, due_on)
select id, 'task', 'S5 not needed', private.today_ist() - 1 from public.admissions where ip_number = 'IP-S5-1';
select pg_temp.expect_error($q$select public.set_task_status((select id from public.care_tasks where description = 'S5 not needed'), 'not_applicable')$q$, 'not applicable');
select public.set_task_status((select id from public.care_tasks where description = 'S5 not needed'), 'not_applicable', 'Drain already removed');
do $$ begin
  if (select status || ':' || status_reason || ':' || (closed_at is not null)::text from public.care_tasks where description = 'S5 not needed')
     <> 'not_applicable:Drain already removed:true' then raise exception 'not applicable not recorded'; end if;
  if (select closed_by_name || ':' || closed_late::text from public.v_task_history where description = 'S5 not needed') <> 'Dr Test PG:true' then
    raise exception 'task history wrong'; end if;
end $$;
select public.set_task_status((select id from public.care_tasks where description = 'S5 not needed'), 'open');
do $$ begin if (select status_reason from public.care_tasks where description = 'S5 not needed') is not null then raise exception 'reopen should clear reason'; end if; end $$;
select public.set_task_status((select id from public.care_tasks where description = 'S5 not needed'), 'not_applicable', 'Drain already removed');
select pg_temp.expect_error($q$update public.care_tasks set status = 'not_applicable', status_reason = null, closed_at = now() where description = 'S5 dressing check'$q$, 'reason_check');
-- two-argument calls from older screens still work
select public.set_task_status((select id from public.care_tasks where description = 'S5 dressing check'), 'in_progress');
reset role;
select pg_temp.expect_error($q$set role authenticated; select private.escalate_overdue_tasks(true)$q$, 'permission denied');
reset role;
delete from public.notifications;
select private.escalate_overdue_tasks(true);
do $$ begin
  if (select count(*) from public.notifications where title = 'Overdue task' and user_id = '00000000-0000-0000-0000-0000000005e1') <> 2 then
    raise exception 'senior resident should get both overdue tasks'; end if;
  if exists (select 1 from public.notifications where user_id = '00000000-0000-0000-0000-0000000000b2') then
    raise exception 'faculty should not get the first notice'; end if;
  if (select escalation_level from public.care_tasks where description = 'S5 repeat ECG') <> 1 then raise exception 'level not recorded'; end if;
  if (select escalation_level from public.care_tasks where description = 'S5 not needed') <> 0 then raise exception 'closed task escalated'; end if;
end $$;
select private.escalate_overdue_tasks(true);
do $$ begin if (select count(*) from public.notifications) <> 2 then raise exception 'escalated twice within a day'; end if; end $$;
update public.care_tasks set escalated_at = now() - interval '21 hours' where description like 'S5 %' and escalation_level = 1;
select private.escalate_overdue_tasks(true);
do $$ begin
  if (select count(*) from public.notifications where title = 'Overdue task (second notice)' and user_id = '00000000-0000-0000-0000-0000000000b2') <> 2 then
    raise exception 'faculty should get the second notice'; end if;
  if (select count(*) from public.care_tasks where description like 'S5 %' and escalation_level = 2) <> 2 then raise exception 'level 2 not recorded'; end if;
end $$;
create temp table s5n as select count(*) n from public.notifications;
select private.escalate_overdue_tasks(true);
do $$ begin if (select count(*) from public.notifications) <> (select n from s5n) then raise exception 'level 2 should not repeat'; end if; end $$;
-- completing then reopening starts the count again
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select public.set_task_status((select id from public.care_tasks where description = 'S5 repeat ECG'), 'done');
select public.set_task_status((select id from public.care_tasks where description = 'S5 repeat ECG'), 'open');
reset role;
do $$ begin if (select escalation_level from public.care_tasks where description = 'S5 repeat ECG') <> 0 then raise exception 'reopen should reset escalation'; end if; end $$;

do $$ begin
  if (select count(*) from public.audit_logs where table_name = 'consultations') < 4 then raise exception 'consultation audit missing'; end if;
end $$;
select 'STAGE 5 TESTS PASSED' as result;
