-- Admit form for people who cannot book OT (0028). Runs after intern_access.sql on the same database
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
-- intern admits with a Major OT booking ticked: admission saved, booking skipped
create temp table aw_r as
select public.route_patient((select id from public.patients where uhid = 'AW-0001'), unit6, jsonb_build_object(
  'admit', jsonb_build_object('ip_number', 'IP-AW-1', 'ward_id', ward, 'diagnosis', 'Synthetic cholelithiasis'),
  'bookings', jsonb_build_array(jsonb_build_object('list_type', 'major', 'planned_procedure', 'Lap cholecystectomy')))) r from aw;
do $$ begin
  if not exists (select 1 from public.admissions where ip_number = 'IP-AW-1' and status = 'admitted') then raise exception 'intern admission not saved'; end if;
  if ((select r from aw_r)->>'bookings_skipped')::int <> 1 then raise exception 'skipped booking not reported'; end if;
  if jsonb_array_length((select r from aw_r)->'booking_ids') <> 0 then raise exception 'booking ids returned for intern'; end if;
end $$;
reset role;
do $$ begin
  if exists (select 1 from public.surgery_waitlist w join public.patients p on p.id = w.patient_id where p.uhid = 'AW-0001')
  then raise exception 'intern booking was saved'; end if;
end $$;
-- booking alone, with no admission, is still refused for an intern
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f6');
select pg_temp.expect_error($q$select public.route_patient((select id from public.patients where uhid = 'AW-0001'), unit6,
  '{"bookings": [{"list_type": "minor", "planned_procedure": "Excision"}]}') from aw$q$, 'ot.prepare');
reset role;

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
