-- Surgery Unit OS · 0020 Unit VI workflow: one-step registration routing, admission form, inpatient
-- clinical dashboard, orders and pre-op orders, history & examination templates, Major OT investigation
-- checklist, Minor OT register, endoscopy planner, daily allocation and work reminders.
-- Additive only: no table, column or row is removed; existing screens keep working.
-- Rollback (in this order):
--   select cron.unschedule('work-reminders');
--   drop function public.route_patient(uuid, uuid, jsonb), public.place_order(uuid, jsonb), public.complete_order(uuid, jsonb),
--     public.discontinue_order(uuid, text), public.modify_order(uuid, jsonb, text), public.ensure_booking_checks(uuid, text),
--     public.set_booking_check(uuid, text, date, text, text, uuid), public.set_booking_status(uuid, text, text, date, text),
--     public.booking_history(uuid), public.set_allocation(uuid, uuid, uuid), private.work_reminders(),
--     private.unit_from_booking(), private.booking_checks_sync(), private.allocation_log_trg(), private.order_links(uuid);
--   drop view public.v_assessments_current, public.v_order_board;
--   drop table public.orders, public.clinical_notes, public.clinical_assessments, public.assessment_templates,
--     public.booking_checks, public.allocation_log;
--   alter table public.surgery_waitlist drop column site_of_lesion, drop column endo_type, drop column planned_time,
--     drop column day_order, drop column completed_on;
--   alter table public.admissions drop column planned_procedure;  alter table public.unit_settings drop column round_due_hour;
--   restore v_census_today from 0003; delete SICU beds and ward; rename 'Specialty Ward' back to 'Special Ward'.

-- ================================================================ wards: SICU, Specialty Ward
alter table public.wards drop constraint if exists wards_kind_check;
alter table public.wards add constraint wards_kind_check check (kind in ('male','female','special','icu','emergency','other'));

update public.wards set sort_order = sort_order + 1 where code in ('SW','EMG') and sort_order < 10;
update public.wards set name = 'Specialty Ward' where code = 'SW' and name = 'Special Ward';
insert into public.wards (unit_id, code, name, kind, sort_order)
select u.id, 'SICU', 'SICU', 'icu', 3
from public.units u join public.departments d on d.id = u.department_id and d.code = 'GS'
where u.code = 'VI' and not exists (select 1 from public.wards w where w.unit_id = u.id and w.code = 'SICU');
insert into public.ward_beds (ward_id, unit_id, label, sort_order)
select w.id, w.unit_id, 'I' || n, n from public.wards w cross join generate_series(1, 10) n
where w.code = 'SICU' and not exists (select 1 from public.ward_beds b where b.ward_id = w.id);

-- Census gains a SICU count (new column at the end).
create or replace view public.v_census_today with (security_invoker = true) as
select u.id as unit_id,
  (select count(*) from public.v_inpatients i where i.unit_id = u.id)::int as total_admitted,
  (select count(*) from public.v_inpatients i where i.unit_id = u.id and i.ward_kind = 'male')::int as male_ward,
  (select count(*) from public.v_inpatients i where i.unit_id = u.id and i.ward_kind = 'female')::int as female_ward,
  (select count(*) from public.v_inpatients i where i.unit_id = u.id and i.ward_kind = 'special')::int as special_ward,
  (select count(*) from public.v_inpatients i where i.unit_id = u.id and i.ward_kind in ('emergency','other'))::int as other_beds,
  (select count(*) from public.v_inpatients i where i.unit_id = u.id and i.bed_id is null)::int as no_bed,
  (select count(*) from public.admissions a where a.unit_id = u.id
     and (a.admitted_at at time zone 'Asia/Kolkata')::date = private.today_ist())::int as new_admissions,
  (select count(*) from public.v_inpatients i where i.unit_id = u.id and i.is_postop)::int as postoperative,
  (select count(*) from public.v_inpatients i where i.unit_id = u.id and i.last_status = 'critical')::int as critical,
  (select count(*) from public.v_inpatients i where i.unit_id = u.id and i.awaiting_surgery)::int as awaiting_surgery,
  (select count(*) from public.v_inpatients i where i.unit_id = u.id and i.planned_discharge_on <= private.today_ist())::int as planned_discharge,
  (select count(*) from public.admissions a where a.unit_id = u.id and a.status <> 'admitted'
     and (a.discharged_at at time zone 'Asia/Kolkata')::date = private.today_ist())::int as discharged_today,
  (select count(*) from public.v_inpatients i where i.unit_id = u.id and i.rounds_today = 0)::int as rounds_pending,
  (select count(*) from public.v_inpatients i where i.unit_id = u.id and i.ward_kind = 'icu')::int as sicu
from public.units u
where private.has_perm(u.id, 'ipd.read');

-- ================================================================ fix: PGs could not admit with automatic bed choice
-- Choosing and locking the next free bed needs row locks a PG's role cannot take ("No free bed in this ward").
-- The bed is now picked by a narrow helper that only returns a free bed of the caller's own unit.
create or replace function private.pick_free_bed(p_ward uuid, p_unit uuid)
returns table (bed_id uuid, bed_label text) language plpgsql security definer set search_path = '' as $$
begin
  if not private.has_perm(p_unit, 'ipd.write') then raise exception 'permission denied: ipd.write required' using errcode = '42501'; end if;
  return query select b.id, b.label from public.ward_beds b
    where b.ward_id = p_ward and b.unit_id = p_unit and b.active
      and not exists (select 1 from public.bed_assignments a where a.bed_id = b.id and a.to_at is null)
    order by b.sort_order, b.label
    for update of b skip locked limit 1;
end $$;
revoke execute on function private.pick_free_bed(uuid, uuid) from public, anon;
grant execute on function private.pick_free_bed(uuid, uuid) to authenticated;

create or replace function public.admit_patient_auto(p_patient_id uuid, p_unit_id uuid, p_ip_number text, p_ward_id uuid,
  p_admitted_at timestamptz default now(), p_admission_type text default 'elective', p_diagnosis text default null,
  p_consultant_person uuid default null, p_pg_person uuid default null)
returns table (admission_id uuid, bed_label text) language plpgsql set search_path = '' as $$
declare v_bed uuid; v_label text; v_id uuid; v_pg_user uuid;
begin
  perform private.require_perm(p_unit_id, 'ipd.write');
  if p_ward_id is not null then
    select f.bed_id, f.bed_label into v_bed, v_label from private.pick_free_bed(p_ward_id, p_unit_id) f;
    if v_bed is null then raise exception 'No free bed in this ward. Choose another ward or add beds.'; end if;
  end if;
  select user_id into v_pg_user from public.unit_personnel where id = p_pg_person;
  v_id := public.admit_patient(p_patient_id, p_unit_id, p_ip_number, v_bed, p_admitted_at, p_admission_type, p_diagnosis,
                               null, null, v_pg_user);
  update public.admissions set consultant_person_id = p_consultant_person, pg_person_id = p_pg_person where id = v_id;
  return query select v_id, v_label;
end $$;

-- ================================================================ admissions and bookings: new fields
alter table public.admissions add column if not exists planned_procedure text;
alter table public.surgery_waitlist
  add column if not exists site_of_lesion text,
  add column if not exists endo_type text check (endo_type is null or endo_type in ('ugi','colonoscopy')),
  add column if not exists planned_time text,
  add column if not exists day_order int,
  add column if not exists completed_on date;
alter table public.unit_settings add column if not exists round_due_hour int not null default 10 check (round_due_hour between 0 and 23);

-- New permission: allocate patients to PGs / interns (senior residents, faculty, Unit Chief).
insert into public.permissions (code, description) values ('work.allocate', 'Allocate patients and work to PGs and interns')
on conflict (code) do nothing;
insert into public.role_permissions (role_code, permission_code)
select r, 'work.allocate' from unnest(array['unit_chief','faculty','senior_resident']) r
on conflict do nothing;

create or replace function private.unit_from_booking()
returns trigger language plpgsql set search_path = '' as $$
begin
  select w.unit_id into strict new.unit_id from public.surgery_waitlist w where w.id = new.booking_id;
  return new;
end $$;

-- Waiting-list view gains the new booking fields (appended so the view can be replaced).
create or replace view public.v_waiting_list with (security_invoker = true) as
select w.id, w.unit_id, w.patient_id, w.admission_id, w.list_type, w.priority, w.diagnosis, w.planned_procedure, w.laterality,
       w.planned_date, w.status, w.status_reason, w.contact_status, w.contact_attempts, w.last_contacted_at, w.created_at,
       w.preop_ready, w.pac_status, w.physician_status, w.consent_status, w.blood_status, w.investigations_ok,
       w.responsible_pg_person_id, pg.full_name as pg_name,
       p.full_name, p.uhid, p.age_years, p.sex, p.phone, p.phone_2, p.op_number,
       a.ip_number, a.status = 'admitted' as is_admitted, b.label as bed, wd.name as ward,
       (select c.list_id from public.ot_cases c where c.booking_id = w.id and c.status = 'planned' limit 1) as on_list_id,
       w.expected_duration_min, w.blood_units, w.equipment, w.implants_needed, w.investigations_pending,
       w.anaesthesia_plan, w.indication, w.notes, w.site_of_lesion, w.endo_type, w.planned_time, w.day_order, w.completed_on, w.updated_at,
       p.comorbidities
from public.surgery_waitlist w
join public.patients p on p.id = w.patient_id
left join public.unit_personnel pg on pg.id = w.responsible_pg_person_id
left join lateral (select x.* from public.admissions x where x.patient_id = w.patient_id and x.unit_id = w.unit_id
                   order by (x.status = 'admitted') desc, x.admitted_at desc limit 1) a on true
left join public.bed_assignments ba on ba.admission_id = a.id and ba.to_at is null and a.status = 'admitted'
left join public.ward_beds b on b.id = ba.bed_id
left join public.wards wd on wd.id = b.ward_id;

-- Save the printing order of a day's list (Minor OT register, endoscopy planner).
create or replace function public.set_day_order(p_bookings uuid[])
returns void language plpgsql set search_path = '' as $$
declare i int;
begin
  for i in 1 .. coalesce(array_length(p_bookings, 1), 0) loop
    update public.surgery_waitlist set day_order = i where id = p_bookings[i];
  end loop;
end $$;
revoke execute on function public.set_day_order(uuid[]) from public, anon;
grant execute on function public.set_day_order(uuid[]) to authenticated;

-- ================================================================ change 1 + 2: register once, route everywhere
-- p: {phone?, admit?: {ip_number, ward_id, admitted_at, admission_type, diagnosis, planned_procedure, consultant_person, pg_person},
--     bookings?: [{list_type, priority, planned_procedure, diagnosis, laterality, planned_date, indication, endo_type,
--                  planned_time, site_of_lesion, anaesthesia_plan, responsible_pg_person_id}]}
-- Everything happens in one transaction: either all destinations are saved or none.
create or replace function public.route_patient(p_patient uuid, p_unit uuid, p jsonb)
returns jsonb language plpgsql set search_path = '' as $$
declare a jsonb := p->'admit'; b jsonb; v_adm uuid; v_bed text; v_ids uuid[] := '{}'; v_id uuid;
begin
  if not exists (select 1 from public.patients where id = p_patient) then raise exception 'Patient not found.'; end if;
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
revoke execute on function public.route_patient(uuid, uuid, jsonb) from public, anon;
grant execute on function public.route_patient(uuid, uuid, jsonb) to authenticated;

-- ================================================================ change 3: clinical details (versioned)
-- Every save is a new row; the latest row is current. Nothing is overwritten.
create table public.clinical_notes (
  id uuid primary key default gen_random_uuid(),
  admission_id uuid not null references public.admissions(id),
  unit_id uuid not null references public.units(id),
  chief_complaints text,
  treatment_history text,
  vitals jsonb not null default '{}',
  local_exam text,
  peripheral_pulses text,
  created_at timestamptz not null default now(),
  created_by uuid default auth.uid() references public.staff(user_id)
);
create index clinical_notes_adm_idx on public.clinical_notes (admission_id, created_at desc);
create index clinical_notes_unit_idx on public.clinical_notes (unit_id);
create index clinical_notes_by_idx on public.clinical_notes (created_by);
alter table public.clinical_notes enable row level security;
create policy read on public.clinical_notes for select to authenticated using (private.has_perm(unit_id, 'ipd.read'));
create policy ins on public.clinical_notes for insert to authenticated with check (private.has_perm(unit_id, 'round.write'));
grant select, insert on public.clinical_notes to authenticated;
create trigger unit_from_admission before insert on public.clinical_notes for each row execute function private.unit_from_admission();
create trigger audit after insert or update or delete on public.clinical_notes for each row execute function private.audit();

-- ================================================================ change 4: orders
create table public.orders (
  id uuid primary key default gen_random_uuid(),
  admission_id uuid not null references public.admissions(id),
  unit_id uuid not null references public.units(id),
  category text not null check (category in ('diet','medication','investigation','nursing','other','preop')),
  subtype text,
  item text not null check (length(trim(item)) > 0),
  details jsonb not null default '{}',
  instructions text,
  due_at timestamptz,
  assigned_person_id uuid references public.unit_personnel(id),
  status text not null default 'active' check (status in ('active','completed','discontinued','modified')),
  status_reason text,
  replaces_id uuid references public.orders(id),
  medication_record_id uuid references public.medication_records(id),
  investigation_id uuid references public.investigations(id),
  completion_note text,
  created_at timestamptz not null default now(),
  created_by uuid default auth.uid(),
  completed_at timestamptz,
  completed_by uuid,
  discontinued_at timestamptz,
  discontinued_by uuid,
  check (status <> 'completed' or completed_at is not null),
  check (status not in ('discontinued','modified') or (discontinued_at is not null and nullif(trim(status_reason), '') is not null))
);
create index orders_adm_idx on public.orders (admission_id, status, created_at desc);
create index orders_unit_idx on public.orders (unit_id, status);
create index orders_assigned_idx on public.orders (assigned_person_id) where status = 'active';
create index orders_replaces_idx on public.orders (replaces_id);
create index orders_med_idx on public.orders (medication_record_id);
create index orders_inv_idx on public.orders (investigation_id);
alter table public.orders enable row level security;
create policy read on public.orders for select to authenticated using (private.has_perm(unit_id, 'ipd.read'));
grant select on public.orders to authenticated;   -- all writes go through the functions below
create trigger audit after insert or update or delete on public.orders for each row execute function private.audit();

-- Name of an order for display, e.g. "Inj. Ceftriaxone 1 g IV BD × 5 days".
create or replace function private.order_label(o public.orders)
returns text language sql immutable set search_path = '' as $$
  select concat_ws(' ', o.item, nullif(o.details->>'dose', ''), nullif(o.details->>'route', ''), nullif(o.details->>'frequency', ''),
                   case when nullif(o.details->>'duration', '') is not null then '× ' || (o.details->>'duration') end)
$$;

-- Place an order. Medication orders also appear in the medication list; investigation orders in the
-- pending-investigations list (one entry, linked both ways).
create or replace function public.place_order(p_admission uuid, p jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_unit uuid; v_status text; v_id uuid; v_med uuid; v_inv uuid; v_cat text := p->>'category';
begin
  select unit_id, status into strict v_unit, v_status from public.admissions where id = p_admission;
  perform private.require_perm(v_unit, 'ipd.write');
  if v_status <> 'admitted' then raise exception 'This patient is not admitted.'; end if;
  if nullif(trim(p->>'item'), '') is null then raise exception 'Enter what is being ordered.'; end if;
  if v_cat = 'medication' then
    insert into public.medication_records (admission_id, unit_id, drug, dose, route, frequency)
    values (p_admission, v_unit, trim(p->>'item'), nullif(trim(p->'details'->>'dose'), ''), nullif(trim(p->'details'->>'route'), ''),
            nullif(trim(p->'details'->>'frequency'), ''))
    returning id into v_med;
  elsif v_cat = 'investigation' then
    insert into public.investigations (admission_id, unit_id, name, assigned_person_id)
    values (p_admission, v_unit, trim(p->>'item'), nullif(p->>'assigned_person_id', '')::uuid)
    returning id into v_inv;
  end if;
  insert into public.orders (admission_id, unit_id, category, subtype, item, details, instructions, due_at, assigned_person_id,
                             medication_record_id, investigation_id, replaces_id)
  values (p_admission, v_unit, v_cat, nullif(p->>'subtype', ''), trim(p->>'item'), coalesce(p->'details', '{}'),
          nullif(trim(p->>'instructions'), ''), nullif(p->>'due_at', '')::timestamptz, nullif(p->>'assigned_person_id', '')::uuid,
          v_med, v_inv, nullif(p->>'replaces_id', '')::uuid)
  returning id into v_id;
  return v_id;
end $$;

-- Mark an order done (interns can do this). Pre-op items for PAC, physician fitness, crossmatch and consent
-- also update the OT booking checklist, so the OT list shows readiness without a second entry.
-- p: {note?, outcome?}  outcome for pac: fit | fit_high_risk | unfit; physician: fit; crossmatch: arranged; consent: taken
create or replace function public.complete_order(p_order uuid, p jsonb default '{}')
returns void language plpgsql security definer set search_path = '' as $$
declare o public.orders; v_out text := nullif(p->>'outcome', ''); v_patient uuid;
begin
  select * into strict o from public.orders where id = p_order for update;
  perform private.require_perm(o.unit_id, 'task.update');
  if o.status <> 'active' then raise exception 'This order is already %.', o.status; end if;
  update public.orders set status = 'completed', completed_at = now(), completed_by = auth.uid(),
         completion_note = nullif(trim(p->>'note'), ''),
         details = case when v_out is not null then details || jsonb_build_object('outcome', v_out) else details end
  where id = o.id;
  if o.investigation_id is not null then
    update public.investigations set collected_at = coalesce(collected_at, now()), collected_by = coalesce(collected_by, auth.uid())
    where id = o.investigation_id and status = 'pending';
  end if;
  if o.category = 'preop' then
    select patient_id into v_patient from public.admissions where id = o.admission_id;
    if o.subtype = 'pac' and v_out in ('fit','fit_high_risk','unfit') then
      update public.surgery_waitlist set pac_status = v_out where patient_id = v_patient and unit_id = o.unit_id and status in ('waiting','scheduled','postponed');
    elsif o.subtype = 'physician' then
      update public.surgery_waitlist set physician_status = 'fit' where patient_id = v_patient and unit_id = o.unit_id and status in ('waiting','scheduled','postponed');
    elsif o.subtype = 'crossmatch' then
      update public.surgery_waitlist set blood_status = 'arranged' where patient_id = v_patient and unit_id = o.unit_id and status in ('waiting','scheduled','postponed');
    elsif o.subtype = 'consent' then
      update public.surgery_waitlist set consent_status = 'taken' where patient_id = v_patient and unit_id = o.unit_id and status in ('waiting','scheduled','postponed');
    end if;
  end if;
end $$;

-- Stop an order, with a reason. A stopped medication is also stopped in the medication list.
create or replace function public.discontinue_order(p_order uuid, p_reason text)
returns void language plpgsql security definer set search_path = '' as $$
declare o public.orders;
begin
  select * into strict o from public.orders where id = p_order for update;
  perform private.require_perm(o.unit_id, 'ipd.write');
  if o.status <> 'active' then raise exception 'This order is already %.', o.status; end if;
  if length(trim(coalesce(p_reason, ''))) < 2 then raise exception 'Give a reason for stopping this order.'; end if;
  update public.orders set status = 'discontinued', status_reason = trim(p_reason), discontinued_at = now(), discontinued_by = auth.uid()
  where id = o.id;
  if o.medication_record_id is not null then
    update public.medication_records set status = 'stopped', stop_on = private.today_ist() where id = o.medication_record_id and status = 'active';
  end if;
  if o.investigation_id is not null then
    update public.investigations set status = 'cancelled' where id = o.investigation_id and status = 'pending';
  end if;
end $$;

-- Change an order: the old one is closed as "modified" (kept, with the reason) and a new one replaces it.
create or replace function public.modify_order(p_order uuid, p jsonb, p_reason text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare o public.orders; v_new uuid;
begin
  select * into strict o from public.orders where id = p_order for update;
  perform private.require_perm(o.unit_id, 'ipd.write');
  if o.status <> 'active' then raise exception 'Only an active order can be changed.'; end if;
  if length(trim(coalesce(p_reason, ''))) < 2 then raise exception 'Give a reason for the change.'; end if;
  perform public.discontinue_order(o.id, p_reason);
  update public.orders set status = 'modified' where id = o.id;
  v_new := public.place_order(o.admission_id, jsonb_build_object('category', o.category, 'subtype', o.subtype, 'item', o.item,
             'details', o.details, 'instructions', o.instructions, 'due_at', o.due_at, 'assigned_person_id', o.assigned_person_id)
             || coalesce(p, '{}') || jsonb_build_object('replaces_id', o.id));
  return v_new;
end $$;

revoke execute on function public.place_order(uuid, jsonb), public.complete_order(uuid, jsonb), public.discontinue_order(uuid, text),
  public.modify_order(uuid, jsonb, text) from public, anon;
grant execute on function public.place_order(uuid, jsonb), public.complete_order(uuid, jsonb), public.discontinue_order(uuid, text),
  public.modify_order(uuid, jsonb, text) to authenticated;

-- Orders with names of who ordered / completed / stopped them, and an overdue flag.
create or replace view public.v_order_board with (security_invoker = true) as
select o.*, private.order_label(o) as label,
       cb.full_name as ordered_by_name, kb.full_name as completed_by_name, db.full_name as discontinued_by_name,
       ap.full_name as assigned_name,
       (o.status = 'active' and o.due_at is not null and o.due_at < now()) as overdue,
       a.patient_id
from public.orders o
join public.admissions a on a.id = o.admission_id
left join public.staff cb on cb.user_id = o.created_by
left join public.staff kb on kb.user_id = o.completed_by
left join public.staff db on db.user_id = o.discontinued_by
left join public.unit_personnel ap on ap.id = o.assigned_person_id;
grant select on public.v_order_board to authenticated;

-- ================================================================ change 5: history & examination templates
create table public.assessment_templates (
  code text primary key,
  name text not null,
  keywords text[] not null default '{}',
  definition jsonb not null,
  sort_order int not null default 100,
  active boolean not null default true,
  updated_at timestamptz not null default now()
);
alter table public.assessment_templates enable row level security;
create policy read on public.assessment_templates for select to authenticated using (true);
create policy manage on public.assessment_templates for all to authenticated
  using (exists (select 1 from public.units u where private.has_perm(u.id, 'settings.manage')))
  with check (exists (select 1 from public.units u where private.has_perm(u.id, 'settings.manage')));
grant select, insert, update on public.assessment_templates to authenticated;
create trigger audit after insert or update or delete on public.assessment_templates for each row execute function private.audit();

-- Each save is a new row. root_id groups the versions of one assessment; the latest row is current.
create table public.clinical_assessments (
  id uuid primary key default gen_random_uuid(),
  root_id uuid,
  admission_id uuid not null references public.admissions(id),
  unit_id uuid not null references public.units(id),
  template_code text not null references public.assessment_templates(code),
  data jsonb not null default '{}',
  note text not null check (length(trim(note)) > 0),
  edit_reason text,
  created_at timestamptz not null default now(),
  created_by uuid default auth.uid() references public.staff(user_id)
);
create index clinical_assessments_adm_idx on public.clinical_assessments (admission_id, created_at desc);
create index clinical_assessments_root_idx on public.clinical_assessments (root_id, created_at desc);
create index clinical_assessments_unit_idx on public.clinical_assessments (unit_id);
create index clinical_assessments_tpl_idx on public.clinical_assessments (template_code);
create index clinical_assessments_by_idx on public.clinical_assessments (created_by);
alter table public.clinical_assessments enable row level security;
create policy read on public.clinical_assessments for select to authenticated using (private.has_perm(unit_id, 'ipd.read'));
create policy ins on public.clinical_assessments for insert to authenticated with check (private.has_perm(unit_id, 'round.write'));
grant select, insert on public.clinical_assessments to authenticated;
create or replace function private.assessment_root()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.root_id := coalesce(new.root_id, new.id);
  if new.root_id <> new.id and nullif(trim(new.edit_reason), '') is null then raise exception 'Give a reason for the update.'; end if;
  if new.root_id <> new.id and not exists (select 1 from public.clinical_assessments x where x.id = new.root_id and x.admission_id = new.admission_id) then
    raise exception 'Earlier assessment not found for this admission.';
  end if;
  return new;
end $$;
create trigger root before insert on public.clinical_assessments for each row execute function private.assessment_root();
create trigger unit_from_admission before insert on public.clinical_assessments for each row execute function private.unit_from_admission();
create trigger audit after insert or update or delete on public.clinical_assessments for each row execute function private.audit();

create or replace view public.v_assessments_current with (security_invoker = true) as
select distinct on (c.root_id) c.*, t.name as template_name, s.full_name as author_name,
       (select count(*) from public.clinical_assessments x where x.root_id = c.root_id)::int as versions
from public.clinical_assessments c
join public.assessment_templates t on t.code = c.template_code
left join public.staff s on s.user_id = c.created_by
order by c.root_id, c.created_at desc;
grant select on public.v_assessments_current to authenticated;

-- ================================================================ change 6: Major OT investigations, Minor OT checklist
create table public.booking_checks (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references public.surgery_waitlist(id),
  unit_id uuid not null references public.units(id),
  kind text not null check (kind in ('investigation','minor')),
  item text not null,
  label text not null,
  grp text,
  required boolean not null default true,
  sort_order int not null default 0,
  status text not null default 'pending' check (status in ('pending','done')),
  done_on date,
  done_at timestamptz,
  done_by uuid,
  done_by_name text,
  result text,
  remarks text,
  document_id uuid references public.documents(id),
  created_at timestamptz not null default now(),
  created_by uuid,
  updated_at timestamptz not null default now(),
  updated_by uuid,
  unique (booking_id, item)
);
create index booking_checks_unit_idx on public.booking_checks (unit_id);
create index booking_checks_doc_idx on public.booking_checks (document_id);
alter table public.booking_checks enable row level security;
create policy read on public.booking_checks for select to authenticated using (private.has_perm(unit_id, 'ipd.read'));
grant select on public.booking_checks to authenticated;   -- writes through the functions below
create trigger unit_from_booking before insert on public.booking_checks for each row execute function private.unit_from_booking();
create trigger stamp before insert or update on public.booking_checks for each row execute function private.stamp();
create trigger audit after insert or update or delete on public.booking_checks for each row execute function private.audit();

-- Investigation checklist decides "investigations complete" and lists what is pending, automatically.
create or replace function private.booking_checks_sync()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_pending text;
begin
  if new.kind <> 'investigation' then return null; end if;
  select string_agg(label, ', ' order by sort_order) into v_pending
  from public.booking_checks where booking_id = new.booking_id and kind = 'investigation' and required and status = 'pending';
  update public.surgery_waitlist set investigations_ok = (v_pending is null), investigations_pending = v_pending
  where id = new.booking_id and (investigations_ok, coalesce(investigations_pending, '')) is distinct from ((v_pending is null), coalesce(v_pending, ''));
  return null;
end $$;
create trigger sync after insert or update on public.booking_checks for each row execute function private.booking_checks_sync();

-- Create the standard checklist for a booking (once). kind: investigation (Major OT) | minor (Minor OT).
create or replace function public.ensure_booking_checks(p_booking uuid, p_kind text)
returns void language plpgsql security definer set search_path = '' as $$
declare v_unit uuid;
begin
  select unit_id into strict v_unit from public.surgery_waitlist where id = p_booking;
  perform private.require_perm(v_unit, 'ipd.read');
  if p_kind = 'investigation' then
    insert into public.booking_checks (booking_id, kind, item, label, grp, required, sort_order)
    select p_booking, 'investigation', i, l, g, r, n from (values
      ('hb','Hb','Blood',true,1),('tlc','TLC','Blood',true,2),('plt','Platelet count','Blood',true,3),('rbs','RBS','Blood',true,4),
      ('urea','Serum urea','Blood',true,5),('creat','Serum creatinine','Blood',true,6),('lytes','Serum electrolytes','Blood',true,7),
      ('cxr','Chest X-ray','Other',true,8),('ecg','ECG','Other',true,9),('viral','Virology screening','Other',true,10),
      ('ct','CT','Special',false,11),('cect','CECT','Special',false,12),('img_other','Other imaging','Special',false,13)) v(i, l, g, r, n)
    on conflict (booking_id, item) do nothing;
  elsif p_kind = 'minor' then
    insert into public.booking_checks (booking_id, kind, item, label, required, sort_order)
    select p_booking, 'minor', i, l, true, n from (values
      ('consent','Consent obtained',1),('dressing','Dressing completed',2),('tt','TT 0.5 ml given',3),
      ('attendants','Attendants informed',4),('arrangements','Necessary arrangements completed',5),('comorbid','Comorbidities checked',6)) v(i, l, n)
    on conflict (booking_id, item) do nothing;
  else
    raise exception 'Unknown checklist %', p_kind;
  end if;
end $$;

-- Update one checklist row. p_status: done | pending. The name of the person is filled in automatically.
create or replace function public.set_booking_check(p_check uuid, p_status text, p_date date, p_result text, p_remarks text, p_document uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare c public.booking_checks; v_name text;
begin
  select * into strict c from public.booking_checks where id = p_check for update;
  perform private.require_perm(c.unit_id, 'ot.prepare');
  if p_status not in ('done','pending') then raise exception 'Unknown status %', p_status; end if;
  select coalesce(up.full_name, s.full_name) into v_name from public.staff s
    left join public.unit_personnel up on up.user_id = s.user_id and up.unit_id = c.unit_id and up.active
    where s.user_id = auth.uid() limit 1;
  update public.booking_checks set status = p_status,
    done_on = case when p_status = 'done' then coalesce(p_date, private.today_ist()) end,
    done_at = case when p_status = 'done' then now() end,
    done_by = case when p_status = 'done' then auth.uid() end,
    done_by_name = case when p_status = 'done' then v_name end,
    result = nullif(trim(p_result), ''), remarks = nullif(trim(p_remarks), ''),
    document_id = coalesce(p_document, document_id)
  where id = c.id;
end $$;

-- Change booking status from the Minor OT register and the endoscopy planner.
-- scheduled needs a date; completed records the procedure date; postponed / cancelled need a reason.
create or replace function public.set_booking_status(p_booking uuid, p_status text, p_reason text default null,
  p_date date default null, p_time text default null)
returns void language plpgsql security definer set search_path = '' as $$
declare b public.surgery_waitlist;
begin
  select * into strict b from public.surgery_waitlist where id = p_booking for update;
  perform private.require_perm(b.unit_id, 'ot.prepare');
  if p_status not in ('waiting','scheduled','completed','postponed','cancelled') then raise exception 'Unknown status %', p_status; end if;
  if p_status = 'scheduled' and coalesce(p_date, b.planned_date) is null then raise exception 'Choose the date.'; end if;
  if p_status in ('postponed','cancelled') and length(trim(coalesce(p_reason, ''))) < 2 then raise exception 'Give a reason.'; end if;
  update public.surgery_waitlist set status = p_status,
    status_reason = case when p_status in ('postponed','cancelled') then trim(p_reason) else null end,
    planned_date = case when p_status = 'waiting' then null when p_status = 'scheduled' then coalesce(p_date, planned_date) else planned_date end,
    planned_time = case when p_status = 'scheduled' and p_time is not null then nullif(trim(p_time), '') else planned_time end,
    completed_on = case when p_status = 'completed' then coalesce(p_date, private.today_ist()) else null end
  where id = b.id;
end $$;

-- Who changed a booking, when and what (from the audit trail), for anyone who can see the booking.
create or replace function public.booking_history(p_booking uuid)
returns table (at timestamptz, actor text, action text, changes jsonb)
language plpgsql stable security definer set search_path = '' as $$
declare v_unit uuid;
begin
  select unit_id into strict v_unit from public.surgery_waitlist where id = p_booking;
  if not private.has_perm(v_unit, 'ipd.read') then raise exception 'permission denied' using errcode = '42501'; end if;
  return query
  select l.at, coalesce(s.full_name, 'System'), l.action,
         case when l.action = 'UPDATE' then (
           select coalesce(jsonb_object_agg(k, jsonb_build_array(l.old_data->k, l.new_data->k)), '{}')
           from jsonb_object_keys(l.new_data) k
           where k not in ('updated_at','updated_by','preop_ready') and (l.old_data->k) is distinct from (l.new_data->k))
         else '{}'::jsonb end
  from public.audit_logs l left join public.staff s on s.user_id = l.actor
  where l.table_name = 'surgery_waitlist' and l.row_id = p_booking::text
  order by l.at desc;
end $$;

revoke execute on function public.ensure_booking_checks(uuid, text), public.set_booking_check(uuid, text, date, text, text, uuid),
  public.set_booking_status(uuid, text, text, date, text), public.booking_history(uuid) from public, anon;
grant execute on function public.ensure_booking_checks(uuid, text), public.set_booking_check(uuid, text, date, text, text, uuid),
  public.set_booking_status(uuid, text, text, date, text), public.booking_history(uuid) to authenticated;

-- ================================================================ change 8: daily allocation and work reminders
create table public.allocation_log (
  id uuid primary key default gen_random_uuid(),
  admission_id uuid not null references public.admissions(id),
  unit_id uuid not null references public.units(id),
  pg_person_id uuid references public.unit_personnel(id),
  intern_person_id uuid references public.unit_personnel(id),
  at timestamptz not null default now(),
  by uuid default auth.uid()
);
create index allocation_log_adm_idx on public.allocation_log (admission_id, at desc);
create index allocation_log_unit_idx on public.allocation_log (unit_id, at desc);
create index allocation_log_pg_idx on public.allocation_log (pg_person_id);
create index allocation_log_intern_idx on public.allocation_log (intern_person_id);
alter table public.allocation_log enable row level security;
create policy read on public.allocation_log for select to authenticated using (private.has_perm(unit_id, 'ipd.read'));
grant select on public.allocation_log to authenticated;

create or replace function private.allocation_log_trg()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' or (new.pg_person_id, new.intern_person_id) is distinct from (old.pg_person_id, old.intern_person_id) then
    insert into public.allocation_log (admission_id, unit_id, pg_person_id, intern_person_id) values (new.id, new.unit_id, new.pg_person_id, new.intern_person_id);
  end if;
  return null;
end $$;
create trigger allocation_log after insert or update of pg_person_id, intern_person_id on public.admissions
  for each row execute function private.allocation_log_trg();

-- Allocate a patient to a PG and an intern. The allocation stays until changed, so each morning only changes are entered.
create or replace function public.set_allocation(p_admission uuid, p_pg uuid, p_intern uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare a public.admissions;
begin
  select * into strict a from public.admissions where id = p_admission for update;
  perform private.require_perm(a.unit_id, 'work.allocate');
  if a.status <> 'admitted' then raise exception 'This patient is not admitted.'; end if;
  if p_pg is not null and not exists (select 1 from public.unit_personnel where id = p_pg and unit_id = a.unit_id and active) then raise exception 'PG not found in this unit.'; end if;
  if p_intern is not null and not exists (select 1 from public.unit_personnel where id = p_intern and unit_id = a.unit_id and active) then raise exception 'Intern not found in this unit.'; end if;
  update public.admissions set pg_person_id = p_pg, intern_person_id = p_intern,
    assigned_pg_id = (select user_id from public.unit_personnel where id = p_pg)
  where id = a.id;
end $$;
revoke execute on function public.set_allocation(uuid, uuid, uuid) from public, anon;
grant execute on function public.set_allocation(uuid, uuid, uuid) to authenticated;

-- Hourly. At each unit's round-due hour: tell each PG / intern how many allocated patients still have no round
-- note today and how much of their work is overdue; tell allocators the unit totals.
create or replace function private.work_reminders()
returns int language plpgsql security definer set search_path = '' as $$
declare u record; n int := 0; k int; v_hour int := extract(hour from now() at time zone 'Asia/Kolkata');
begin
  for u in select s.unit_id, s.round_due_hour from public.unit_settings s where s.round_due_hour = v_hour loop
    insert into public.notifications (user_id, unit_id, title, body, link)
    select p.user_id, u.unit_id, 'Your pending work',
           concat_ws(' · ', nullif(r.c, 0) || ' patient' || case when r.c = 1 then '' else 's' end || ' without a round note today',
                            nullif(t.c, 0) || ' overdue task' || case when t.c = 1 then '' else 's' end,
                            nullif(o.c, 0) || ' overdue order' || case when o.c = 1 then '' else 's' end),
           '/my-work/'
    from public.unit_personnel p
    join public.staff s on s.user_id = p.user_id and s.active
    cross join lateral (select count(*)::int c from public.v_inpatients i join public.admissions a on a.id = i.admission_id
                        where i.unit_id = u.unit_id and i.rounds_today = 0 and p.id in (a.pg_person_id, a.intern_person_id)) r
    cross join lateral (select count(*)::int c from public.care_tasks x where x.assigned_person_id = p.id
                        and x.status in ('open','in_progress') and x.due_on < private.today_ist()) t
    cross join lateral (select count(*)::int c from public.orders x where x.assigned_person_id = p.id and x.status = 'active' and x.due_at < now()) o
    where p.unit_id = u.unit_id and p.active and p.user_id is not null and (r.c + t.c + o.c) > 0;
    get diagnostics k = row_count; n := n + k;
    insert into public.notifications (user_id, unit_id, title, body, link)
    select distinct m.user_id, u.unit_id, 'Rounds still pending',
           (select count(*) from public.v_inpatients i where i.unit_id = u.unit_id and i.rounds_today = 0) || ' patient(s) have no round note yet today.',
           '/allocation/'
    from public.unit_members m join public.role_permissions rp on rp.role_code = m.role_code
    join public.staff s on s.user_id = m.user_id and s.active
    where m.unit_id = u.unit_id and m.active and rp.permission_code = 'work.allocate'
      and exists (select 1 from public.v_inpatients i where i.unit_id = u.unit_id and i.rounds_today = 0);
    get diagnostics k = row_count; n := n + k;
  end loop;
  insert into public.workflow_logs (workflow, status, finished_at, details) values ('work-reminders', 'success', now(), jsonb_build_object('notifications', n));
  return n;
end $$;

do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    create extension if not exists pg_cron;
    perform cron.schedule('work-reminders', '10 * * * *', 'select private.work_reminders()');
  end if;
end $$;

-- Live updates for the new tables.
do $$
declare t text;
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    foreach t in array array['orders','booking_checks','clinical_notes','clinical_assessments'] loop
      if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
        execute format('alter publication supabase_realtime add table public.%I', t);
      end if;
    end loop;
  end if;
end $$;

-- ================================================================ templates (from the unit's specification)
insert into public.assessment_templates (code, name, keywords, definition, sort_order) values ('appendicitis', 'Acute appendicitis', '{"appendic"}', $tpl${"sections": [{"title": "History", "items": [{"k": "duration_of_abdominal_pain", "label": "Duration of abdominal pain", "t": "text"}, {"k": "site_of_onset", "label": "Site of onset", "t": "text"}, {"k": "migration_of_pain_periumbilical_to_rif", "label": "Migration of pain (Periumbilical to RIF)", "t": "yn"}, {"k": "present_site_of_pain", "label": "Present site of pain", "t": "text"}, {"k": "nature_and_severity_of_pain", "label": "Nature and severity of pain", "t": "text"}, {"k": "nausea_vomiting", "label": "Nausea / Vomiting", "t": "yn"}, {"k": "fever", "label": "Fever", "t": "yn"}, {"k": "loss_of_appetite", "label": "Loss of appetite", "t": "yn"}, {"k": "bowel_habits", "label": "Bowel habits", "t": "yn"}, {"k": "urinary_symptoms", "label": "Urinary symptoms", "t": "yn"}, {"k": "previous_similar_episodes", "label": "Previous similar episodes", "t": "yn"}, {"k": "previous_abdominal_surgeries", "label": "Previous abdominal surgeries", "t": "yn"}, {"k": "menstrual_history_where_applicable", "label": "Menstrual history (where applicable)", "t": "text"}, {"k": "lmp_and_pregnancy_possibility_where_appl", "label": "LMP and pregnancy possibility (where applicable)", "t": "text"}]}, {"title": "General Examination", "items": [{"k": "general_condition", "label": "General condition", "t": "choice", "opts": ["Good", "Fair", "Poor", "Toxic / ill-looking"]}, {"k": "pallor", "label": "Pallor", "t": "pn"}, {"k": "icterus", "label": "Icterus", "t": "pn"}, {"k": "pulse", "label": "Pulse", "t": "num", "unit": "/min"}, {"k": "bp", "label": "BP", "t": "text", "ph": "e.g. 120/80 mmHg"}, {"k": "temperature", "label": "Temperature", "t": "num", "unit": "°F"}, {"k": "respiratory_rate", "label": "Respiratory rate", "t": "num", "unit": "/min"}, {"k": "spo2", "label": "SpO2", "t": "num", "unit": "%"}]}, {"title": "Abdominal Examination", "items": [{"k": "inspection", "label": "Inspection", "t": "nae"}, {"k": "palpation", "label": "Palpation", "t": "nae"}, {"k": "rif_tenderness", "label": "RIF tenderness", "t": "pn"}, {"k": "guarding", "label": "Guarding", "t": "pn"}, {"k": "rigidity", "label": "Rigidity", "t": "pn"}, {"k": "rebound_tenderness", "label": "Rebound tenderness", "t": "pn"}, {"k": "mcburney_s_point_tenderness", "label": "McBurney's point tenderness", "t": "pn"}, {"k": "rovsing_s_sign", "label": "Rovsing's sign", "t": "pn"}, {"k": "psoas_sign", "label": "Psoas sign", "t": "pn"}, {"k": "obturator_sign", "label": "Obturator sign", "t": "pn"}, {"k": "percussion", "label": "Percussion", "t": "nae"}, {"k": "auscultation", "label": "Auscultation", "t": "nae"}, {"k": "pr_examination_if_indicated", "label": "PR examination (if indicated)", "t": "nae"}]}, {"title": "Investigations", "items": [{"k": "cbc", "label": "CBC", "t": "check"}, {"k": "rft", "label": "RFT", "t": "check"}, {"k": "lft", "label": "LFT", "t": "check"}, {"k": "blood_sugar", "label": "Blood sugar", "t": "check"}, {"k": "hba1c", "label": "HbA1c (where relevant)", "t": "check"}, {"k": "electrolytes", "label": "Electrolytes", "t": "check"}, {"k": "coag", "label": "Coagulation profile", "t": "check"}, {"k": "urine", "label": "Urine examination", "t": "check"}, {"k": "imaging", "label": "Relevant imaging", "t": "text"}, {"k": "other_invx", "label": "Other diagnosis-specific investigations", "t": "text"}]}, {"title": "Provisional diagnosis", "items": [{"k": "diagnosis", "label": "Diagnosis", "t": "text", "req": true}, {"k": "complications", "label": "Associated complications", "t": "text"}, {"k": "comorbidities", "label": "Relevant comorbidities", "t": "text"}]}, {"title": "Treatment plan", "items": [{"k": "medical", "label": "Medical management", "t": "textarea"}, {"k": "surgical", "label": "Surgical management", "t": "textarea"}, {"k": "planned_procedure", "label": "Planned procedure", "t": "text"}, {"k": "further_invx", "label": "Further investigations", "t": "text"}, {"k": "opinions", "label": "Specialist opinions", "t": "text"}]}]}$tpl$::jsonb, 1) on conflict (code) do nothing;
insert into public.assessment_templates (code, name, keywords, definition, sort_order) values ('inguinal_hernia', 'Inguinal hernia', '{"inguinal"}', $tpl${"sections": [{"title": "History", "items": [{"k": "duration_of_swelling", "label": "Duration of swelling", "t": "text"}, {"k": "side_right_left_bilateral", "label": "Side: Right / Left / Bilateral", "t": "side"}, {"k": "onset_and_progression", "label": "Onset and progression", "t": "text"}, {"k": "reducibility", "label": "Reducibility", "t": "yn"}, {"k": "pain_or_discomfort", "label": "Pain or discomfort", "t": "yn"}, {"k": "cough_impulse_noticed_by_patient", "label": "Cough impulse noticed by patient", "t": "yn"}, {"k": "increase_in_size_on_standing_coughing", "label": "Increase in size on standing / coughing", "t": "yn"}, {"k": "previous_episodes_of_irreducibility", "label": "Previous episodes of irreducibility", "t": "yn"}, {"k": "vomiting", "label": "Vomiting", "t": "yn"}, {"k": "abdominal_distension", "label": "Abdominal distension", "t": "yn"}, {"k": "constipation_obstipation", "label": "Constipation / Obstipation", "t": "yn"}, {"k": "urinary_symptoms", "label": "Urinary symptoms", "t": "yn"}, {"k": "chronic_cough", "label": "Chronic cough", "t": "yn"}, {"k": "constipation", "label": "Constipation", "t": "yn"}, {"k": "previous_hernia_surgery", "label": "Previous hernia surgery", "t": "yn"}, {"k": "comorbidities", "label": "Comorbidities", "t": "text"}]}, {"title": "General Examination", "items": [{"k": "general_condition", "label": "General condition", "t": "choice", "opts": ["Good", "Fair", "Poor", "Toxic / ill-looking"]}, {"k": "vitals", "label": "Vitals", "t": "vitals"}, {"k": "bmi", "label": "BMI", "t": "num", "unit": "kg/m²"}]}, {"title": "Local Examination", "items": [{"k": "side", "label": "Side", "t": "side"}, {"k": "site_and_extent_of_swelling", "label": "Site and extent of swelling", "t": "text"}, {"k": "size", "label": "Size", "t": "num", "unit": "cm"}, {"k": "shape", "label": "Shape", "t": "text"}, {"k": "skin_changes", "label": "Skin changes", "t": "nae"}, {"k": "cough_impulse", "label": "Cough impulse", "t": "pn"}, {"k": "reducibility", "label": "Reducibility", "t": "choice", "opts": ["Reducible", "Partially reducible", "Irreducible", "Not examined"]}, {"k": "tenderness", "label": "Tenderness", "t": "pn"}, {"k": "consistency", "label": "Consistency", "t": "choice", "opts": ["Soft", "Firm", "Hard", "Variable", "Not examined"]}, {"k": "deep_ring_occlusion_test_if_appropriate", "label": "Deep ring occlusion test (if appropriate)", "t": "nae"}, {"k": "invagination_test_if_appropriate", "label": "Invagination test (if appropriate)", "t": "nae"}, {"k": "relation_to_pubic_tubercle", "label": "Relation to pubic tubercle", "t": "text"}, {"k": "scrotal_extension", "label": "Scrotal extension", "t": "pn"}, {"k": "testicular_examination", "label": "Testicular examination", "t": "nae"}, {"k": "contralateral_groin_examination", "label": "Contralateral groin examination", "t": "nae"}]}, {"title": "Investigations", "items": [{"k": "cbc", "label": "CBC", "t": "check"}, {"k": "rft", "label": "RFT", "t": "check"}, {"k": "lft", "label": "LFT", "t": "check"}, {"k": "blood_sugar", "label": "Blood sugar", "t": "check"}, {"k": "hba1c", "label": "HbA1c (where relevant)", "t": "check"}, {"k": "electrolytes", "label": "Electrolytes", "t": "check"}, {"k": "coag", "label": "Coagulation profile", "t": "check"}, {"k": "urine", "label": "Urine examination", "t": "check"}, {"k": "imaging", "label": "Relevant imaging", "t": "text"}, {"k": "other_invx", "label": "Other diagnosis-specific investigations", "t": "text"}]}, {"title": "Provisional diagnosis", "items": [{"k": "diagnosis", "label": "Diagnosis", "t": "text", "req": true}, {"k": "complications", "label": "Associated complications", "t": "text"}, {"k": "comorbidities", "label": "Relevant comorbidities", "t": "text"}]}, {"title": "Treatment plan", "items": [{"k": "medical", "label": "Medical management", "t": "textarea"}, {"k": "surgical", "label": "Surgical management", "t": "textarea"}, {"k": "planned_procedure", "label": "Planned procedure", "t": "text"}, {"k": "further_invx", "label": "Further investigations", "t": "text"}, {"k": "opinions", "label": "Specialist opinions", "t": "text"}]}]}$tpl$::jsonb, 2) on conflict (code) do nothing;
insert into public.assessment_templates (code, name, keywords, definition, sort_order) values ('dfu', 'Diabetic foot ulcer', '{"diabetic foot","dfu","foot ulcer"}', $tpl${"sections": [{"title": "History", "items": [{"k": "duration_of_diabetes", "label": "Duration of diabetes", "t": "text"}, {"k": "type_of_diabetes", "label": "Type of diabetes", "t": "text"}, {"k": "current_medications_insulin", "label": "Current medications / Insulin", "t": "text"}, {"k": "glycaemic_control", "label": "Glycaemic control", "t": "text"}, {"k": "duration_of_ulcer", "label": "Duration of ulcer", "t": "text"}, {"k": "site_of_ulcer", "label": "Site of ulcer", "t": "text"}, {"k": "mode_of_onset", "label": "Mode of onset", "t": "text"}, {"k": "progression", "label": "Progression", "t": "text"}, {"k": "pain", "label": "Pain", "t": "yn"}, {"k": "discharge", "label": "Discharge", "t": "yn"}, {"k": "foul_smell", "label": "Foul smell", "t": "yn"}, {"k": "fever", "label": "Fever", "t": "yn"}, {"k": "previous_ulcers", "label": "Previous ulcers", "t": "yn"}, {"k": "previous_debridement_amputation", "label": "Previous debridement / Amputation", "t": "yn"}, {"k": "history_of_neuropathy", "label": "History of neuropathy", "t": "yn"}, {"k": "history_of_peripheral_vascular_disease", "label": "History of peripheral vascular disease", "t": "yn"}, {"k": "smoking", "label": "Smoking", "t": "yn"}, {"k": "previous_vascular_interventions", "label": "Previous vascular interventions", "t": "yn"}, {"k": "renal_disease", "label": "Renal disease", "t": "yn"}, {"k": "visual_impairment", "label": "Visual impairment", "t": "yn"}]}, {"title": "General Examination", "items": [{"k": "vitals", "label": "Vitals", "t": "vitals"}, {"k": "pallor", "label": "Pallor", "t": "pn"}, {"k": "hydration", "label": "Hydration", "t": "choice", "opts": ["Adequate", "Mild dehydration", "Severe dehydration"]}, {"k": "blood_glucose", "label": "Blood glucose", "t": "num", "unit": "mg/dL"}]}, {"title": "Local Examination", "items": [{"k": "side_and_anatomical_site", "label": "Side and anatomical site", "t": "text"}, {"k": "number_of_ulcers", "label": "Number of ulcers", "t": "num", "unit": ""}, {"k": "length_breadth_depth", "label": "Length × Breadth × Depth", "t": "dims", "n": 3, "unit": "cm"}, {"k": "floor", "label": "Floor", "t": "nae"}, {"k": "edge", "label": "Edge", "t": "nae"}, {"k": "margin", "label": "Margin", "t": "nae"}, {"k": "surrounding_skin", "label": "Surrounding skin", "t": "nae"}, {"k": "callosity", "label": "Callosity", "t": "pn"}, {"k": "slough", "label": "Slough", "t": "pn"}, {"k": "necrosis", "label": "Necrosis", "t": "pn"}, {"k": "discharge", "label": "Discharge", "t": "pn"}, {"k": "odour", "label": "Odour", "t": "pn"}, {"k": "cellulitis", "label": "Cellulitis", "t": "pn"}, {"k": "exposed_tendon_bone", "label": "Exposed tendon / Bone", "t": "pn"}, {"k": "probe_to_bone_test", "label": "Probe-to-bone test", "t": "pn"}, {"k": "gangrene", "label": "Gangrene", "t": "pn"}, {"k": "crepitus", "label": "Crepitus", "t": "pn"}, {"k": "extent_of_infection", "label": "Extent of infection", "t": "text"}]}, {"title": "Vascular Assessment", "items": [{"k": "femoral_pulse", "label": "Femoral pulse", "t": "pulse"}, {"k": "popliteal_pulse", "label": "Popliteal pulse", "t": "pulse"}, {"k": "dorsalis_pedis_pulse", "label": "Dorsalis pedis pulse", "t": "pulse"}, {"k": "posterior_tibial_pulse", "label": "Posterior tibial pulse", "t": "pulse"}, {"k": "capillary_refill", "label": "Capillary refill", "t": "choice", "opts": ["< 2 s", "2–3 s", "> 3 s", "Not examined"]}, {"k": "limb_temperature", "label": "Limb temperature", "t": "choice", "opts": ["Warm", "Cool", "Cold", "Not examined"]}, {"k": "doppler_findings_if_available", "label": "Doppler findings (if available)", "t": "text"}]}, {"title": "Neurological Assessment", "items": [{"k": "sensory_examination", "label": "Sensory examination", "t": "nae"}, {"k": "monofilament_test", "label": "Monofilament test", "t": "pn"}, {"k": "vibration_sense", "label": "Vibration sense", "t": "choice", "opts": ["Normal", "Reduced", "Absent", "Not examined"]}, {"k": "ankle_reflexes", "label": "Ankle reflexes", "t": "choice", "opts": ["Normal", "Reduced", "Absent", "Not examined"]}]}, {"title": "Investigations", "items": [{"k": "cbc", "label": "CBC", "t": "check"}, {"k": "rft", "label": "RFT", "t": "check"}, {"k": "lft", "label": "LFT", "t": "check"}, {"k": "blood_sugar", "label": "Blood sugar", "t": "check"}, {"k": "hba1c", "label": "HbA1c (where relevant)", "t": "check"}, {"k": "electrolytes", "label": "Electrolytes", "t": "check"}, {"k": "coag", "label": "Coagulation profile", "t": "check"}, {"k": "urine", "label": "Urine examination", "t": "check"}, {"k": "imaging", "label": "Relevant imaging", "t": "text"}, {"k": "other_invx", "label": "Other diagnosis-specific investigations", "t": "text"}]}, {"title": "Provisional diagnosis", "items": [{"k": "diagnosis", "label": "Diagnosis", "t": "text", "req": true}, {"k": "complications", "label": "Associated complications", "t": "text"}, {"k": "comorbidities", "label": "Relevant comorbidities", "t": "text"}]}, {"title": "Treatment plan", "items": [{"k": "medical", "label": "Medical management", "t": "textarea"}, {"k": "surgical", "label": "Surgical management", "t": "textarea"}, {"k": "planned_procedure", "label": "Planned procedure", "t": "text"}, {"k": "further_invx", "label": "Further investigations", "t": "text"}, {"k": "opinions", "label": "Specialist opinions", "t": "text"}]}]}$tpl$::jsonb, 3) on conflict (code) do nothing;
insert into public.assessment_templates (code, name, keywords, definition, sort_order) values ('umbilical_hernia', 'Umbilical hernia', '{"umbilical"}', $tpl${"sections": [{"title": "History", "items": [{"k": "duration_of_swelling", "label": "Duration of swelling", "t": "text"}, {"k": "onset_and_progression", "label": "Onset and progression", "t": "text"}, {"k": "increase_in_size", "label": "Increase in size", "t": "yn"}, {"k": "pain_or_discomfort", "label": "Pain or discomfort", "t": "yn"}, {"k": "reducibility", "label": "Reducibility", "t": "yn"}, {"k": "cough_impulse", "label": "Cough impulse", "t": "yn"}, {"k": "vomiting", "label": "Vomiting", "t": "yn"}, {"k": "abdominal_distension", "label": "Abdominal distension", "t": "yn"}, {"k": "constipation_obstipation", "label": "Constipation / Obstipation", "t": "yn"}, {"k": "previous_episodes_of_irreducibility", "label": "Previous episodes of irreducibility", "t": "yn"}, {"k": "previous_abdominal_surgeries", "label": "Previous abdominal surgeries", "t": "yn"}, {"k": "obesity_weight_gain", "label": "Obesity / Weight gain", "t": "yn"}, {"k": "chronic_cough", "label": "Chronic cough", "t": "yn"}, {"k": "ascites_liver_disease", "label": "Ascites / Liver disease", "t": "yn"}, {"k": "comorbidities", "label": "Comorbidities", "t": "text"}]}, {"title": "General Examination", "items": [{"k": "general_condition", "label": "General condition", "t": "choice", "opts": ["Good", "Fair", "Poor", "Toxic / ill-looking"]}, {"k": "vitals", "label": "Vitals", "t": "vitals"}, {"k": "bmi", "label": "BMI", "t": "num", "unit": "kg/m²"}, {"k": "evidence_of_ascites", "label": "Evidence of ascites", "t": "pn"}]}, {"title": "Local Examination", "items": [{"k": "site_of_swelling", "label": "Site of swelling", "t": "text"}, {"k": "size_of_swelling", "label": "Size of swelling", "t": "num", "unit": "cm"}, {"k": "shape", "label": "Shape", "t": "text"}, {"k": "skin_changes", "label": "Skin changes", "t": "nae"}, {"k": "umbilical_anatomy", "label": "Umbilical anatomy", "t": "text"}, {"k": "defect_size", "label": "Defect size", "t": "num", "unit": "cm"}, {"k": "cough_impulse", "label": "Cough impulse", "t": "pn"}, {"k": "reducibility", "label": "Reducibility", "t": "choice", "opts": ["Reducible", "Partially reducible", "Irreducible", "Not examined"]}, {"k": "tenderness", "label": "Tenderness", "t": "pn"}, {"k": "contents_if_clinically_ascertainable", "label": "Contents (if clinically ascertainable)", "t": "text"}, {"k": "overlying_skin_condition", "label": "Overlying skin condition", "t": "nae"}, {"k": "evidence_of_obstruction_strangulation", "label": "Evidence of obstruction / Strangulation", "t": "pn"}]}, {"title": "Abdominal Examination", "items": [{"k": "distension", "label": "Distension", "t": "pn"}, {"k": "ascites", "label": "Ascites", "t": "pn"}, {"k": "other_abdominal_wall_defects", "label": "Other abdominal wall defects", "t": "text"}, {"k": "previous_surgical_scars", "label": "Previous surgical scars", "t": "text"}]}, {"title": "Investigations", "items": [{"k": "cbc", "label": "CBC", "t": "check"}, {"k": "rft", "label": "RFT", "t": "check"}, {"k": "lft", "label": "LFT", "t": "check"}, {"k": "blood_sugar", "label": "Blood sugar", "t": "check"}, {"k": "hba1c", "label": "HbA1c (where relevant)", "t": "check"}, {"k": "electrolytes", "label": "Electrolytes", "t": "check"}, {"k": "coag", "label": "Coagulation profile", "t": "check"}, {"k": "urine", "label": "Urine examination", "t": "check"}, {"k": "imaging", "label": "Relevant imaging", "t": "text"}, {"k": "other_invx", "label": "Other diagnosis-specific investigations", "t": "text"}]}, {"title": "Provisional diagnosis", "items": [{"k": "diagnosis", "label": "Diagnosis", "t": "text", "req": true}, {"k": "complications", "label": "Associated complications", "t": "text"}, {"k": "comorbidities", "label": "Relevant comorbidities", "t": "text"}]}, {"title": "Treatment plan", "items": [{"k": "medical", "label": "Medical management", "t": "textarea"}, {"k": "surgical", "label": "Surgical management", "t": "textarea"}, {"k": "planned_procedure", "label": "Planned procedure", "t": "text"}, {"k": "further_invx", "label": "Further investigations", "t": "text"}, {"k": "opinions", "label": "Specialist opinions", "t": "text"}]}]}$tpl$::jsonb, 4) on conflict (code) do nothing;
insert into public.assessment_templates (code, name, keywords, definition, sort_order) values ('incisional_hernia', 'Incisional hernia', '{"incisional","ventral"}', $tpl${"sections": [{"title": "History", "items": [{"k": "previous_surgery_and_indication", "label": "Previous surgery and indication", "t": "text"}, {"k": "type_of_surgery", "label": "Type of surgery", "t": "text"}, {"k": "date_of_surgery", "label": "Date of surgery", "t": "text"}, {"k": "surgical_wound_infection_history", "label": "Surgical wound infection history", "t": "yn"}, {"k": "wound_dehiscence_history", "label": "Wound dehiscence history", "t": "yn"}, {"k": "duration_of_swelling", "label": "Duration of swelling", "t": "text"}, {"k": "site_of_swelling", "label": "Site of swelling", "t": "text"}, {"k": "progression", "label": "Progression", "t": "text"}, {"k": "pain", "label": "Pain", "t": "yn"}, {"k": "reducibility", "label": "Reducibility", "t": "yn"}, {"k": "cough_impulse", "label": "Cough impulse", "t": "yn"}, {"k": "vomiting", "label": "Vomiting", "t": "yn"}, {"k": "abdominal_distension", "label": "Abdominal distension", "t": "yn"}, {"k": "constipation_obstipation", "label": "Constipation / Obstipation", "t": "yn"}, {"k": "previous_hernia_repair", "label": "Previous hernia repair", "t": "yn"}, {"k": "obesity", "label": "Obesity", "t": "yn"}, {"k": "diabetes", "label": "Diabetes", "t": "yn"}, {"k": "chronic_cough", "label": "Chronic cough", "t": "yn"}, {"k": "smoking", "label": "Smoking", "t": "yn"}, {"k": "comorbidities", "label": "Comorbidities", "t": "text"}]}, {"title": "General Examination", "items": [{"k": "general_condition", "label": "General condition", "t": "choice", "opts": ["Good", "Fair", "Poor", "Toxic / ill-looking"]}, {"k": "vitals", "label": "Vitals", "t": "vitals"}, {"k": "bmi", "label": "BMI", "t": "num", "unit": "kg/m²"}, {"k": "nutritional_status", "label": "Nutritional status", "t": "choice", "opts": ["Well nourished", "Moderately nourished", "Poorly nourished"]}]}, {"title": "Local Examination", "items": [{"k": "site_of_previous_surgical_scar", "label": "Site of previous surgical scar", "t": "text"}, {"k": "size_of_swelling", "label": "Size of swelling", "t": "num", "unit": "cm"}, {"k": "length_breadth", "label": "Length × Breadth", "t": "dims", "n": 2, "unit": "cm"}, {"k": "defect_size", "label": "Defect size", "t": "num", "unit": "cm"}, {"k": "number_of_defects", "label": "Number of defects", "t": "num", "unit": ""}, {"k": "skin_changes", "label": "Skin changes", "t": "nae"}, {"k": "scar_condition", "label": "Scar condition", "t": "pn"}, {"k": "cough_impulse", "label": "Cough impulse", "t": "pn"}, {"k": "reducibility", "label": "Reducibility", "t": "choice", "opts": ["Reducible", "Partially reducible", "Irreducible", "Not examined"]}, {"k": "tenderness", "label": "Tenderness", "t": "pn"}, {"k": "contents_if_clinically_ascertainable", "label": "Contents (if clinically ascertainable)", "t": "text"}, {"k": "loss_of_domain_if_suspected", "label": "Loss of domain (if suspected)", "t": "pn"}, {"k": "evidence_of_obstruction_strangulation", "label": "Evidence of obstruction / Strangulation", "t": "pn"}]}, {"title": "Abdominal Examination", "items": [{"k": "distension", "label": "Distension", "t": "pn"}, {"k": "previous_scars", "label": "Previous scars", "t": "text"}, {"k": "other_hernial_sites", "label": "Other hernial sites", "t": "text"}, {"k": "abdominal_muscle_condition", "label": "Abdominal muscle condition", "t": "text"}]}, {"title": "Investigations", "items": [{"k": "cbc", "label": "CBC", "t": "check"}, {"k": "rft", "label": "RFT", "t": "check"}, {"k": "lft", "label": "LFT", "t": "check"}, {"k": "blood_sugar", "label": "Blood sugar", "t": "check"}, {"k": "hba1c", "label": "HbA1c (where relevant)", "t": "check"}, {"k": "electrolytes", "label": "Electrolytes", "t": "check"}, {"k": "coag", "label": "Coagulation profile", "t": "check"}, {"k": "urine", "label": "Urine examination", "t": "check"}, {"k": "imaging", "label": "Relevant imaging", "t": "text"}, {"k": "other_invx", "label": "Other diagnosis-specific investigations", "t": "text"}]}, {"title": "Provisional diagnosis", "items": [{"k": "diagnosis", "label": "Diagnosis", "t": "text", "req": true}, {"k": "complications", "label": "Associated complications", "t": "text"}, {"k": "comorbidities", "label": "Relevant comorbidities", "t": "text"}]}, {"title": "Treatment plan", "items": [{"k": "medical", "label": "Medical management", "t": "textarea"}, {"k": "surgical", "label": "Surgical management", "t": "textarea"}, {"k": "planned_procedure", "label": "Planned procedure", "t": "text"}, {"k": "further_invx", "label": "Further investigations", "t": "text"}, {"k": "opinions", "label": "Specialist opinions", "t": "text"}]}]}$tpl$::jsonb, 5) on conflict (code) do nothing;
insert into public.assessment_templates (code, name, keywords, definition, sort_order) values ('nsti', 'NSTI (necrotising soft tissue infection)', '{"nsti","necrotis","necrotiz","fournier","necrotising fasciitis"}', $tpl${"sections": [{"title": "History", "items": [{"k": "duration_of_symptoms", "label": "Duration of symptoms", "t": "text"}, {"k": "initial_site_of_infection", "label": "Initial site of infection", "t": "text"}, {"k": "mode_of_onset", "label": "Mode of onset", "t": "text"}, {"k": "progression_and_spread", "label": "Progression and spread", "t": "text"}, {"k": "pain_and_severity", "label": "Pain and severity", "t": "text"}, {"k": "pain_out_of_proportion", "label": "Pain out of proportion", "t": "yn"}, {"k": "fever", "label": "Fever", "t": "yn"}, {"k": "chills_rigors", "label": "Chills / Rigors", "t": "yn"}, {"k": "swelling", "label": "Swelling", "t": "yn"}, {"k": "redness", "label": "Redness", "t": "yn"}, {"k": "blistering", "label": "Blistering", "t": "yn"}, {"k": "skin_discoloration", "label": "Skin discoloration", "t": "yn"}, {"k": "discharge", "label": "Discharge", "t": "yn"}, {"k": "foul_smell", "label": "Foul smell", "t": "yn"}, {"k": "crepitus", "label": "Crepitus", "t": "yn"}, {"k": "diabetes_mellitus", "label": "Diabetes mellitus", "t": "yn"}, {"k": "immunosuppression", "label": "Immunosuppression", "t": "yn"}, {"k": "renal_disease", "label": "Renal disease", "t": "yn"}, {"k": "recent_trauma", "label": "Recent trauma", "t": "yn"}, {"k": "recent_surgery_injection", "label": "Recent surgery / Injection", "t": "yn"}, {"k": "previous_treatment", "label": "Previous treatment", "t": "text"}, {"k": "antibiotic_history", "label": "Antibiotic history", "t": "text"}, {"k": "previous_debridement", "label": "Previous debridement", "t": "yn"}, {"k": "comorbidities", "label": "Comorbidities", "t": "text"}]}, {"title": "General Examination", "items": [{"k": "general_condition", "label": "General condition", "t": "choice", "opts": ["Good", "Fair", "Poor", "Toxic / ill-looking"]}, {"k": "consciousness", "label": "Consciousness", "t": "choice", "opts": ["Alert", "Drowsy", "Confused", "Unresponsive"]}, {"k": "pulse", "label": "Pulse", "t": "num", "unit": "/min"}, {"k": "bp", "label": "BP", "t": "text", "ph": "e.g. 120/80 mmHg"}, {"k": "temperature", "label": "Temperature", "t": "num", "unit": "°F"}, {"k": "respiratory_rate", "label": "Respiratory rate", "t": "num", "unit": "/min"}, {"k": "spo2", "label": "SpO2", "t": "num", "unit": "%"}, {"k": "urine_output", "label": "Urine output", "t": "num", "unit": "ml/h"}, {"k": "evidence_of_shock", "label": "Evidence of shock", "t": "pn"}, {"k": "signs_of_organ_dysfunction", "label": "Signs of organ dysfunction", "t": "text"}]}, {"title": "Local Examination", "items": [{"k": "site_and_extent_of_infection", "label": "Site and extent of infection", "t": "text"}, {"k": "length_breadth_of_involved_area", "label": "Length × Breadth of involved area", "t": "dims", "n": 2, "unit": "cm"}, {"k": "erythema", "label": "Erythema", "t": "pn"}, {"k": "oedema", "label": "Oedema", "t": "pn"}, {"k": "tenderness", "label": "Tenderness", "t": "pn"}, {"k": "induration", "label": "Induration", "t": "pn"}, {"k": "skin_discoloration", "label": "Skin discoloration", "t": "pn"}, {"k": "bullae", "label": "Bullae", "t": "pn"}, {"k": "blisters", "label": "Blisters", "t": "pn"}, {"k": "skin_necrosis", "label": "Skin necrosis", "t": "pn"}, {"k": "slough", "label": "Slough", "t": "pn"}, {"k": "discharge", "label": "Discharge", "t": "pn"}, {"k": "foul_smell", "label": "Foul smell", "t": "pn"}, {"k": "crepitus", "label": "Crepitus", "t": "pn"}, {"k": "sensory_loss", "label": "Sensory loss", "t": "pn"}, {"k": "extent_of_cellulitis", "label": "Extent of cellulitis", "t": "text"}, {"k": "proximal_and_distal_spread", "label": "Proximal and distal spread", "t": "text"}, {"k": "compartment_involvement_if_suspected", "label": "Compartment involvement (if suspected)", "t": "text"}, {"k": "peripheral_pulses", "label": "Peripheral pulses", "t": "text"}, {"k": "limb_viability", "label": "Limb viability", "t": "text"}]}, {"title": "Investigations", "items": [{"k": "cbc", "label": "CBC", "t": "check"}, {"k": "rft", "label": "RFT", "t": "check"}, {"k": "lft", "label": "LFT", "t": "check"}, {"k": "blood_sugar", "label": "Blood sugar", "t": "check"}, {"k": "hba1c", "label": "HbA1c (where relevant)", "t": "check"}, {"k": "electrolytes", "label": "Electrolytes", "t": "check"}, {"k": "coag", "label": "Coagulation profile", "t": "check"}, {"k": "urine", "label": "Urine examination", "t": "check"}, {"k": "imaging", "label": "Relevant imaging", "t": "text"}, {"k": "other_invx", "label": "Other diagnosis-specific investigations", "t": "text"}]}, {"title": "Provisional diagnosis", "items": [{"k": "diagnosis", "label": "Diagnosis", "t": "text", "req": true}, {"k": "complications", "label": "Associated complications", "t": "text"}, {"k": "comorbidities", "label": "Relevant comorbidities", "t": "text"}]}, {"title": "Treatment plan", "items": [{"k": "medical", "label": "Medical management", "t": "textarea"}, {"k": "surgical", "label": "Surgical management", "t": "textarea"}, {"k": "planned_procedure", "label": "Planned procedure", "t": "text"}, {"k": "further_invx", "label": "Further investigations", "t": "text"}, {"k": "opinions", "label": "Specialist opinions", "t": "text"}]}]}$tpl$::jsonb, 6) on conflict (code) do nothing;
insert into public.assessment_templates (code, name, keywords, definition, sort_order) values ('custom', 'General surgery – custom', '{}', $tpl${"sections": [{"title": "History", "items": [{"k": "chief_complaints", "label": "Chief complaints with duration", "t": "textarea"}, {"k": "hpi", "label": "History of present illness", "t": "textarea"}, {"k": "past", "label": "Past history / previous surgeries", "t": "textarea"}, {"k": "personal", "label": "Personal history (smoking, alcohol, diet, bowel, bladder)", "t": "textarea"}, {"k": "family", "label": "Family history", "t": "text"}, {"k": "menstrual", "label": "Menstrual history / LMP (where applicable)", "t": "text"}]}, {"title": "General Examination", "items": [{"k": "general_condition", "label": "General condition", "t": "choice", "opts": ["Good", "Fair", "Poor", "Toxic / ill-looking"]}, {"k": "vitals", "label": "Vitals", "t": "vitals"}, {"k": "pallor", "label": "Pallor", "t": "pn"}, {"k": "icterus", "label": "Icterus", "t": "pn"}, {"k": "cyanosis", "label": "Cyanosis", "t": "pn"}, {"k": "clubbing", "label": "Clubbing", "t": "pn"}, {"k": "lymphadenopathy", "label": "Lymphadenopathy", "t": "pn"}, {"k": "pedal_oedema", "label": "Pedal oedema", "t": "pn"}]}, {"title": "Systemic Examination", "items": [{"k": "abdomen", "label": "Abdomen", "t": "nae"}, {"k": "cvs", "label": "CVS", "t": "nae"}, {"k": "rs", "label": "Respiratory system", "t": "nae"}, {"k": "cns", "label": "CNS", "t": "nae"}]}, {"title": "Local Examination", "items": [{"k": "local", "label": "Local examination", "t": "textarea"}]}, {"title": "Investigations", "items": [{"k": "cbc", "label": "CBC", "t": "check"}, {"k": "rft", "label": "RFT", "t": "check"}, {"k": "lft", "label": "LFT", "t": "check"}, {"k": "blood_sugar", "label": "Blood sugar", "t": "check"}, {"k": "hba1c", "label": "HbA1c (where relevant)", "t": "check"}, {"k": "electrolytes", "label": "Electrolytes", "t": "check"}, {"k": "coag", "label": "Coagulation profile", "t": "check"}, {"k": "urine", "label": "Urine examination", "t": "check"}, {"k": "imaging", "label": "Relevant imaging", "t": "text"}, {"k": "other_invx", "label": "Other diagnosis-specific investigations", "t": "text"}]}, {"title": "Provisional diagnosis", "items": [{"k": "diagnosis", "label": "Diagnosis", "t": "text", "req": true}, {"k": "complications", "label": "Associated complications", "t": "text"}, {"k": "comorbidities", "label": "Relevant comorbidities", "t": "text"}]}, {"title": "Treatment plan", "items": [{"k": "medical", "label": "Medical management", "t": "textarea"}, {"k": "surgical", "label": "Surgical management", "t": "textarea"}, {"k": "planned_procedure", "label": "Planned procedure", "t": "text"}, {"k": "further_invx", "label": "Further investigations", "t": "text"}, {"k": "opinions", "label": "Specialist opinions", "t": "text"}]}]}$tpl$::jsonb, 7) on conflict (code) do nothing;
