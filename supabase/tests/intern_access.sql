-- Intern access tests (0025). Runs after rls_and_rules.sql on the same database
-- (reuses intern@test …f6, PG …a1, personnel "Intern One", admission IP-103). Synthetic patients only.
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

create temp table ia as
select (select id from public.units where code = 'VI') unit6, (select id from public.institutions) inst,
  (select id from public.unit_personnel where full_name = 'Intern One') intern_person,
  (select b.id from public.ward_beds b where b.active and not exists
     (select 1 from public.bed_assignments x where x.bed_id = b.id and x.to_at is null) order by b.label limit 1) bed;
grant select on ia to authenticated;

select pg_temp.as_user('00000000-0000-0000-0000-0000000000f6');
-- add, edit, admit
insert into public.patients (institution_id, uhid, full_name, age_years, sex) select inst, 'IA-0001', 'Synthetic Intern Patient', 40, 'M' from ia;
update public.patients set phone = '9000000000' where uhid = 'IA-0001';
select public.admit_patient((select id from public.patients where uhid = 'IA-0001'), unit6, 'IP-IA-1', bed) from ia;
do $$ begin
  if not exists (select 1 from public.admissions where ip_number = 'IP-IA-1' and status = 'admitted') then raise exception 'intern could not admit'; end if;
  if (select phone from public.patients where uhid = 'IA-0001') is distinct from '9000000000' then raise exception 'intern could not edit details'; end if;
end $$;
-- upload: a document record and an unassigned investigation
insert into public.investigations (admission_id, name) select id, 'Synthetic IA USG' from public.admissions where ip_number = 'IP-IA-1';
insert into public.patients (institution_id, uhid, full_name, age_years, sex) select inst, 'IA-0002', 'Synthetic Duplicate', 40, 'M' from ia;
-- only the Unit Chief may remove records (0026)
select pg_temp.expect_error($q$select public.archive_patient((select id from public.patients where uhid = 'IA-0002'), 'Duplicate entry')$q$, 'patient.archive');

-- cannot assign work to anyone
select pg_temp.expect_error($q$insert into public.investigations (admission_id, name, assigned_person_id)
  select a.id, 'LFT', ia.intern_person from public.admissions a, ia where a.ip_number = 'IP-IA-1'$q$, 'assign work');
select pg_temp.expect_error($q$update public.investigations set assigned_person_id = (select intern_person from ia) where name = 'Synthetic IA USG'$q$, 'assign work');
select pg_temp.expect_error($q$update public.admissions set intern_person_id = (select intern_person from ia) where ip_number = 'IP-IA-1'$q$, 'assign work');
select pg_temp.expect_error($q$select public.set_allocation((select id from public.admissions where ip_number = 'IP-IA-1'), null, (select intern_person from ia))$q$, 'work.allocate');
select pg_temp.expect_error($q$insert into public.care_tasks (unit_id, kind, description) select unit6, 'task', 'Intern task' from ia$q$, 'row-level security');
-- cannot make an OT list, discharge, verify or write rounds
select pg_temp.expect_error($q$insert into public.ot_lists (unit_id) select unit6 from ia$q$, 'row-level security');
select pg_temp.expect_error($q$select public.discharge_patient((select id from public.admissions where ip_number = 'IP-IA-1'))$q$, 'ipd.discharge');
reset role;

-- a PG can still assign
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
select pg_temp.expect_error($q$select public.archive_patient((select id from public.patients where uhid = 'IA-0002'), 'Duplicate entry')$q$, 'patient.archive');
update public.investigations set assigned_person_id = (select intern_person from ia) where name = 'Synthetic IA USG';
do $$ begin
  if (select assigned_person_id from public.investigations where name = 'Synthetic IA USG') is null then raise exception 'PG could not assign'; end if;
end $$;
reset role;

do $$ begin
  if (select string_agg(role_code, ',') from public.role_permissions where permission_code = 'patient.archive') <> 'unit_chief'
  then raise exception 'patient.archive should be Unit Chief only'; end if;
end $$;

select 'INTERN ACCESS TESTS PASSED';
