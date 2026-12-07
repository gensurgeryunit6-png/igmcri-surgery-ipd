-- Interns could not admit from the admit form when an OT or endoscopy booking was ticked: route_patient
-- required ot.prepare for every booking, so the whole save, admission included, was refused.
-- Now, when the caller may not book OT but is admitting, the admission is saved and the bookings are
-- skipped; the result says how many were skipped so the app can tell them a PG must add the booking.
-- Interns still cannot book OT. Bookings with no admission are still refused for them.
-- Rollback: re-run the route_patient definition from 20261204002000_unit_workflow.sql.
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
    v_skip := not private.has_perm(p_unit, 'ot.prepare');
  else
    select x.id into v_adm from public.admissions x where x.patient_id = p_patient and x.unit_id = p_unit and x.status = 'admitted';
  end if;
  for b in select * from jsonb_array_elements(coalesce(p->'bookings', '[]'::jsonb)) loop
    if v_skip then v_skipped := v_skipped + 1; continue; end if;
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
  return jsonb_build_object('admission_id', v_adm, 'bed_label', v_bed, 'booking_ids', to_jsonb(v_ids),
                            'bookings_skipped', v_skipped);
end $$;
revoke execute on function public.route_patient(uuid, uuid, jsonb) from public, anon;
grant execute on function public.route_patient(uuid, uuid, jsonb) to authenticated;
