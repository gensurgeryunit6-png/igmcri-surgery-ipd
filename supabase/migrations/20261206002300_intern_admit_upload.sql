-- Surgery Unit OS · 0023 Interns may admit patients and upload investigation reports; they still cannot assign tasks.
-- Two narrow permissions instead of giving interns the broad ipd.write (orders, medications, transfers, operations):
--   ipd.admit  — register a new patient while admitting, admit, auto-pick a bed
--   lab.upload — upload a lab report / photo for a doctor to check (values still need a PG or faculty to verify)
-- Assigning tasks stays with round.write (PG, SR, faculty); allocation stays with work.allocate (SR, faculty).
-- The admit functions become security definer so the admission, bed and diagnosis rows are written by the function
-- after its own permission check, not by the caller's table rights.
-- Rollback: delete the two permissions; restore the previous admit functions, route_patient and the policies below.

insert into public.permissions (code, description) values
  ('ipd.admit', 'Admit patients (register a new patient while admitting)'),
  ('lab.upload', 'Upload investigation reports and photos for a doctor to check')
on conflict (code) do nothing;
insert into public.role_permissions (role_code, permission_code)
select distinct rp.role_code, x.p from public.role_permissions rp cross join (values ('ipd.admit'), ('lab.upload')) x(p)
where rp.permission_code = 'ipd.write'
on conflict do nothing;
insert into public.role_permissions (role_code, permission_code) values ('intern', 'ipd.admit'), ('intern', 'lab.upload')
on conflict do nothing;

-- ---------------------------------------------------------------- admitting
create or replace function private.pick_free_bed(p_ward uuid, p_unit uuid)
returns table (bed_id uuid, bed_label text) language plpgsql security definer set search_path = '' as $$
begin
  if not private.has_perm(p_unit, 'ipd.admit') and not private.has_perm(p_unit, 'ipd.write') then
    raise exception 'permission denied: you cannot admit patients' using errcode = '42501';
  end if;
  return query select b.id, b.label from public.ward_beds b
    where b.ward_id = p_ward and b.unit_id = p_unit and b.active
      and not exists (select 1 from public.bed_assignments a where a.bed_id = b.id and a.to_at is null)
    order by b.sort_order, b.label
    for update of b skip locked limit 1;
end $$;

create or replace function private.require_admit(p_unit uuid, p_patient uuid)
returns void language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.has_perm(p_unit, 'ipd.admit') and not private.has_perm(p_unit, 'ipd.write') then
    raise exception 'permission denied: you cannot admit patients' using errcode = '42501';
  end if;
  if not exists (select 1 from public.patients pt join public.departments d on d.institution_id = pt.institution_id join public.units u on u.department_id = d.id
                 where pt.id = p_patient and u.id = p_unit) then
    raise exception 'Patient not found.';
  end if;
end $$;
revoke execute on function private.require_admit(uuid, uuid) from public, anon;
grant execute on function private.require_admit(uuid, uuid) to authenticated;

create or replace function public.admit_patient(p_patient_id uuid, p_unit_id uuid, p_ip_number text, p_bed_id uuid,
  p_admitted_at timestamptz default now(), p_admission_type text default 'elective', p_diagnosis text default null,
  p_consultant_id uuid default null, p_unit_chief_id uuid default null, p_assigned_pg_id uuid default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  perform private.require_admit(p_unit_id, p_patient_id);
  if p_bed_id is not null and not exists (select 1 from public.ward_beds b where b.id = p_bed_id and b.unit_id = p_unit_id) then
    raise exception 'That bed is not in this unit.';
  end if;
  if exists (select 1 from public.admissions where patient_id = p_patient_id and status = 'admitted') then
    raise exception 'This patient already has an active admission. Discharge or transfer it first.';
  end if;
  insert into public.admissions (patient_id, unit_id, ip_number, admitted_at, admission_type,
                                 consultant_id, unit_chief_id, assigned_pg_id)
  values (p_patient_id, p_unit_id, trim(p_ip_number), p_admitted_at, p_admission_type,
          p_consultant_id, p_unit_chief_id, p_assigned_pg_id)
  returning id into v_id;
  if p_bed_id is not null then
    insert into public.bed_assignments (admission_id, bed_id, from_at, reason)
    values (v_id, p_bed_id, p_admitted_at, 'Admission');
  end if;
  if nullif(trim(p_diagnosis), '') is not null then
    insert into public.diagnoses (admission_id, kind, description) values (v_id, 'provisional', trim(p_diagnosis));
  end if;
  return v_id;
exception when unique_violation then
  if sqlerrm like '%bed_one_occupant%' then raise exception 'That bed is already occupied.'; end if;
  if sqlerrm like '%ip_number%' then raise exception 'That IP number is already in use.'; end if;
  raise;
end $$;

create or replace function public.admit_patient_auto(p_patient_id uuid, p_unit_id uuid, p_ip_number text, p_ward_id uuid,
  p_admitted_at timestamptz default now(), p_admission_type text default 'elective', p_diagnosis text default null,
  p_consultant_person uuid default null, p_pg_person uuid default null)
returns table (admission_id uuid, bed_label text) language plpgsql security definer set search_path = '' as $$
declare v_bed uuid; v_label text; v_id uuid; v_pg_user uuid;
begin
  perform private.require_admit(p_unit_id, p_patient_id);
  if p_ward_id is not null then
    select f.bed_id, f.bed_label into v_bed, v_label from private.pick_free_bed(p_ward_id, p_unit_id) f;
    if v_bed is null then raise exception 'No free bed in this ward. Choose another ward or add beds.'; end if;
  end if;
  select user_id into v_pg_user from public.unit_personnel where id = p_pg_person and unit_id = p_unit_id;
  v_id := public.admit_patient(p_patient_id, p_unit_id, p_ip_number, v_bed, p_admitted_at, p_admission_type, p_diagnosis,
                               null, null, v_pg_user);
  update public.admissions set
    consultant_person_id = (select id from public.unit_personnel where id = p_consultant_person and unit_id = p_unit_id),
    pg_person_id = (select id from public.unit_personnel where id = p_pg_person and unit_id = p_unit_id)
  where id = v_id;
  return query select v_id, v_label;
end $$;

-- Admission form: admitting needs ipd.admit; adding to OT / endoscopy lists still needs ot.prepare.
create or replace function public.route_patient(p_patient uuid, p_unit uuid, p jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare a jsonb := p->'admit'; b jsonb; v_adm uuid; v_bed text; v_ids uuid[] := '{}'; v_id uuid;
begin
  if not private.has_perm(p_unit, 'ipd.admit') and not private.has_perm(p_unit, 'ipd.write') and not private.has_perm(p_unit, 'ot.prepare') then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  if not exists (select 1 from public.patients pt join public.departments d on d.institution_id = pt.institution_id join public.units u on u.department_id = d.id
                 where pt.id = p_patient and u.id = p_unit) then raise exception 'Patient not found.'; end if;
  if nullif(trim(p->>'phone'), '') is not null then
    update public.patients set phone = trim(p->>'phone') where id = p_patient and nullif(trim(phone), '') is null;
  end if;
  if a is not null and a <> 'null'::jsonb then
    if exists (select 1 from public.admissions x where x.patient_id = p_patient and x.status = 'admitted') then
      raise exception 'This patient is already admitted.';
    end if;
    select r.admission_id, r.bed_label into v_adm, v_bed
    from public.admit_patient_auto(p_patient, p_unit, a->>'ip_number', nullif(a->>'ward_id', '')::uuid,
      coalesce(nullif(a->>'admitted_at', '')::timestamptz, now()), coalesce(nullif(a->>'admission_type', ''), 'elective'),
      nullif(trim(a->>'diagnosis'), ''), nullif(a->>'consultant_person', '')::uuid, nullif(a->>'pg_person', '')::uuid) r;
    update public.admissions set planned_procedure = nullif(trim(a->>'planned_procedure'), '') where id = v_adm;
  else
    select x.id into v_adm from public.admissions x where x.patient_id = p_patient and x.unit_id = p_unit and x.status = 'admitted';
  end if;
  for b in select * from jsonb_array_elements(coalesce(p->'bookings', '[]'::jsonb)) loop
    perform private.require_perm(p_unit, 'ot.prepare');
    if nullif(trim(b->>'planned_procedure'), '') is null then raise exception 'Enter the planned procedure for each booking.'; end if;
    insert into public.surgery_waitlist (patient_id, unit_id, admission_id, list_type, priority, planned_procedure, diagnosis,
      laterality, planned_date, indication, endo_type, planned_time, site_of_lesion, anaesthesia_plan, responsible_pg_person_id,
      status)
    values (p_patient, p_unit, v_adm, b->>'list_type', coalesce(nullif(b->>'priority', ''), 'routine'), trim(b->>'planned_procedure'),
      nullif(trim(b->>'diagnosis'), ''), nullif(b->>'laterality', ''), nullif(b->>'planned_date', '')::date, nullif(trim(b->>'indication'), ''),
      nullif(b->>'endo_type', ''), nullif(trim(b->>'planned_time'), ''), nullif(trim(b->>'site_of_lesion'), ''),
      nullif(trim(b->>'anaesthesia_plan'), ''), nullif(b->>'responsible_pg_person_id', '')::uuid,
      'waiting')
    returning id into v_id;
    v_ids := v_ids || v_id;
  end loop;
  return jsonb_build_object('admission_id', v_adm, 'bed_label', v_bed, 'booking_ids', to_jsonb(v_ids));
end $$;
revoke execute on function public.admit_patient(uuid, uuid, text, uuid, timestamptz, text, text, uuid, uuid, uuid),
  public.admit_patient_auto(uuid, uuid, text, uuid, timestamptz, text, text, uuid, uuid), public.route_patient(uuid, uuid, jsonb) from public, anon;
grant execute on function public.admit_patient(uuid, uuid, text, uuid, timestamptz, text, text, uuid, uuid, uuid),
  public.admit_patient_auto(uuid, uuid, text, uuid, timestamptz, text, text, uuid, uuid), public.route_patient(uuid, uuid, jsonb) to authenticated;

-- Registering a new patient while admitting (editing existing patient details still needs patient.write).
drop policy if exists ins on public.patients;
create policy ins on public.patients for insert to authenticated
  with check (private.has_perm_in_institution(institution_id, 'patient.write') or private.has_perm_in_institution(institution_id, 'ipd.admit'));

-- ---------------------------------------------------------------- uploading reports and photos
drop policy if exists ins on public.lab_reports;
create policy ins on public.lab_reports for insert to authenticated
  with check ((private.has_perm(unit_id, 'ipd.write') or private.has_perm(unit_id, 'lab.upload')) and status = 'pending' and verified_at is null);
drop policy if exists upd on public.lab_reports;
create policy upd on public.lab_reports for update to authenticated
  using ((private.has_perm(unit_id, 'ipd.write') or private.has_perm(unit_id, 'lab.upload')) and status = 'pending')
  with check ((private.has_perm(unit_id, 'ipd.write') or private.has_perm(unit_id, 'lab.upload')) and status = 'pending' and verified_at is null);
drop policy if exists ins on public.documents;
create policy ins on public.documents for insert to authenticated
  with check (private.has_perm(unit_id, 'ipd.write') or private.has_perm(unit_id, 'lab.upload'));
drop policy if exists clinical_files_insert on storage.objects;
create policy clinical_files_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'clinical-files'
              and (private.has_perm(((storage.foldername(name))[1])::uuid, 'ipd.write')
                   or private.has_perm(((storage.foldername(name))[1])::uuid, 'lab.upload')));

-- ---------------------------------------------------------------- PGs assign work
-- PGs already assign tasks (round.write); they may now also use the daily allocation screen for their interns.
insert into public.role_permissions (role_code, permission_code) values ('postgraduate', 'work.allocate') on conflict do nothing;
