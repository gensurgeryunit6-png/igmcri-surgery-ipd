-- Interns may book patients for OT and endoscopy (user's ask, Dec 8). Booking is split from preparing OT:
--   ot.book    : add a patient to the Major OT, Minor OT or endoscopy waiting list (new rows in surgery_waitlist)
--   ot.prepare : unchanged; making and editing OT lists, editing bookings, call log, outcomes (not interns)
-- Rollback: delete ot.book from role_permissions/permissions, restore surgery_waitlist "ins" to ot.prepare,
-- and re-run route_patient from 20261207002800_admit_without_ot.sql.
insert into public.permissions (code, description)
values ('ot.book', 'Book patients for OT and endoscopy (add to the waiting lists)') on conflict (code) do nothing;
insert into public.role_permissions (role_code, permission_code)
select r, 'ot.book' from unnest(array['unit_chief','faculty','senior_resident','postgraduate','intern']) r
on conflict do nothing;

alter policy ins on public.surgery_waitlist with check (private.has_perm(unit_id, 'ot.book'));

create or replace function public.route_patient(p_patient uuid, p_unit uuid, p jsonb)
returns jsonb language plpgsql set search_path = '' as $$
declare a jsonb := p->'admit'; b jsonb; v_adm uuid; v_bed text; v_ids uuid[] := '{}'; v_id uuid;
  v_admitting boolean := a is not null and a <> 'null'::jsonb;
  v_skip boolean := false; v_skipped int := 0;
begin
  if not exists (select 1 from public.patients where id = p_patient) then raise exception 'Patient not found.'; end if;
  if nullif(trim(p->>'phone'), '') is not null then
    update public.patients set phone = trim(p->>'phone') where id = p_patient and nullif(trim(phone), '') is null;
  end if;
  if v_admitting then
    if exists (select 1 from public.admissions x where x.patient_id = p_patient and x.status = 'admitted') then
      raise exception 'This patient is already admitted.';
    end if;
    select r.admission_id, r.bed_label into v_adm, v_bed
    from public.admit_patient_auto(p_patient, p_unit, a->>'ip_number', nullif(a->>'ward_id', '')::uuid,
      coalesce(nullif(a->>'admitted_at', '')::timestamptz, now()), coalesce(nullif(a->>'admission_type', ''), 'elective'),
      nullif(trim(a->>'diagnosis'), ''), nullif(a->>'consultant_person', '')::uuid, nullif(a->>'pg_person', '')::uuid) r;
    update public.admissions set planned_procedure = nullif(trim(a->>'planned_procedure'), '') where id = v_adm;
    v_skip := not private.has_perm(p_unit, 'ot.book');
  else
    select x.id into v_adm from public.admissions x where x.patient_id = p_patient and x.unit_id = p_unit and x.status = 'admitted';
  end if;
  for b in select * from jsonb_array_elements(coalesce(p->'bookings', '[]'::jsonb)) loop
    if v_skip then v_skipped := v_skipped + 1; continue; end if;
    perform private.require_perm(p_unit, 'ot.book');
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
  return jsonb_build_object('admission_id', v_adm, 'bed_label', v_bed, 'booking_ids', to_jsonb(v_ids),
                            'bookings_skipped', v_skipped);
end $$;
revoke execute on function public.route_patient(uuid, uuid, jsonb) from public, anon;
grant execute on function public.route_patient(uuid, uuid, jsonb) to authenticated;
