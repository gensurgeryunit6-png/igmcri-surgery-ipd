-- Admit form for interns (0028, 0029) and intern OT booking (0030). Runs after intern_access.sql on the same database
-- (reuses intern@test …f6, PG …a1). Synthetic patients only.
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

create temp table aw as
select (select id from public.units where code = 'VI') unit6, (select id from public.institutions) inst,
  (select w.id from public.wards w join public.ward_beds b on b.ward_id = w.id and b.active
   where not exists (select 1 from public.bed_assignments x where x.bed_id = b.id and x.to_at is null)
   group by w.id order by count(*) desc limit 1) ward;
grant select on aw to authenticated;

select pg_temp.as_user('00000000-0000-0000-0000-0000000000f6');
insert into public.patients (institution_id, uhid, full_name, age_years, sex) select inst, 'AW-0001', 'Synthetic Admit Only', 52, 'F' from aw;
-- intern admits with a Major OT booking ticked: admission and booking both saved (0030)
update public.patients set phone = '9000000052' where uhid = 'AW-0001';
create temp table aw_r as
select public.route_patient((select id from public.patients where uhid = 'AW-0001'), unit6, jsonb_build_object(
  'admit', jsonb_build_object('ip_number', 'IP-AW-1', 'ward_id', ward, 'diagnosis', 'Synthetic cholelithiasis'),
  'bookings', jsonb_build_array(jsonb_build_object('list_type', 'major', 'planned_procedure', 'Lap cholecystectomy')))) r from aw;
do $$ begin
  if not exists (select 1 from public.admissions where ip_number = 'IP-AW-1' and status = 'admitted') then raise exception 'intern admission not saved'; end if;
  if ((select r from aw_r)->>'bookings_skipped')::int <> 0 then raise exception 'intern booking skipped'; end if;
  if jsonb_array_length((select r from aw_r)->'booking_ids') <> 1 then raise exception 'intern booking not saved'; end if;
end $$;
reset role;
do $$ begin
  if (select count(*) from public.surgery_waitlist w join public.patients p on p.id = w.patient_id
      where p.uhid = 'AW-0001' and w.admission_id is not null) <> 1 then raise exception 'intern booking not linked to admission'; end if;
end $$;
-- an intern can book without admitting, from the route form and from the patient page's booking form
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f6');
select public.route_patient((select id from public.patients where uhid = 'AW-0001'), unit6,
  '{"bookings": [{"list_type": "minor", "planned_procedure": "Synthetic excision"}]}') from aw;
insert into public.surgery_waitlist (patient_id, unit_id, list_type, planned_procedure)
select id, (select unit6 from aw), 'endoscopy', 'UGI scopy' from public.patients where uhid = 'AW-0001';
-- but still cannot edit bookings, make OT lists or put a booking on a list
update public.surgery_waitlist set planned_procedure = 'Changed' where planned_procedure = 'Synthetic excision';  -- RLS: no rows
select pg_temp.expect_error($q$insert into public.ot_lists (unit_id) select unit6 from aw$q$, 'row-level security');
reset role;
do $$ begin
  if (select count(*) from public.surgery_waitlist w join public.patients p on p.id = w.patient_id where p.uhid = 'AW-0001') <> 3
  then raise exception 'intern bookings missing'; end if;
  if not exists (select 1 from public.surgery_waitlist where planned_procedure = 'Synthetic excision') then raise exception 'intern edited a booking'; end if;
  if (select string_agg(role_code, ',' order by role_code) from public.role_permissions where permission_code = 'ot.prepare')
     <> 'faculty,postgraduate,senior_resident,unit_chief' then raise exception 'ot.prepare roles changed'; end if;
end $$;

-- a PG still books together with the admission
select pg_temp.as_user('00000000-0000-0000-0000-0000000000a1');
insert into public.patients (institution_id, uhid, full_name, age_years, sex) select inst, 'AW-0002', 'Synthetic PG Route', 47, 'M' from aw;
create temp table aw_p as
select public.route_patient((select id from public.patients where uhid = 'AW-0002'), unit6, jsonb_build_object(
  'phone', '9000000048', 'admit', jsonb_build_object('ip_number', 'IP-AW-2', 'ward_id', ward),
  'bookings', jsonb_build_array(jsonb_build_object('list_type', 'major', 'planned_procedure', 'Open hernioplasty')))) r from aw;
do $$ begin
  if ((select r from aw_p)->>'bookings_skipped')::int <> 0 then raise exception 'PG booking skipped'; end if;
  if jsonb_array_length((select r from aw_p)->'booking_ids') <> 1 then raise exception 'PG booking not saved'; end if;
end $$;
reset role;

-- intern admits with the Assigned PG picked, both ways the app admits (0029)
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f6');
insert into public.patients (institution_id, uhid, full_name, age_years, sex) select inst, 'AW-0003', 'Synthetic Intern PG Pick', 33, 'M' from aw;
insert into public.patients (institution_id, uhid, full_name, age_years, sex) select inst, 'AW-0004', 'Synthetic Intern Direct', 61, 'F' from aw;
select public.route_patient((select id from public.patients where uhid = 'AW-0003'), unit6, jsonb_build_object(
  'admit', jsonb_build_object('ip_number', 'IP-AW-3', 'ward_id', ward,
     'pg_person', (select id from public.unit_personnel where category in ('pg','senior_resident') order by full_name limit 1)))) from aw;
select public.admit_patient_auto((select id from public.patients where uhid = 'AW-0004'), unit6, 'IP-AW-4', ward,
  now(), 'elective', null, null, (select id from public.unit_personnel where category in ('pg','senior_resident') order by full_name limit 1)) from aw;
do $$ begin
  if (select pg_person_id from public.admissions where ip_number = 'IP-AW-3') is null then raise exception 'intern route admit lost the PG'; end if;
  if (select pg_person_id from public.admissions where ip_number = 'IP-AW-4') is null then raise exception 'intern direct admit lost the PG'; end if;
end $$;
-- but changing the PG later is still assigning work
select pg_temp.expect_error($q$update public.admissions set pg_person_id = null where ip_number = 'IP-AW-3'$q$, 'assign work');
reset role;

select 'ADMIT WITHOUT OT TESTS PASSED';
