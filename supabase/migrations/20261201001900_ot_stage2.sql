-- Surgery Unit OS · 0019 OT management, Stage 2 (Unit VI automation brief, Module A).
-- Adds the planning details the brief asks for (expected duration, blood units, equipment, implants,
-- investigations pending), planned session hours on each list, actual start/end times on every case
-- (Major, Minor, Endoscopy, USG), and monthly utilisation and postponement statistics.
-- Additive only: no column, row or table is removed. Existing rows keep working (all new columns nullable).
-- Rollback:
--   drop view public.v_stats_ot_utilisation_monthly, public.v_ot_postponements_monthly;
--   drop function public.set_ot_case_times(uuid, time, time);
--   alter table public.ot_cases drop column expected_duration_min, drop column blood_units, drop column equipment,
--     drop column implants_needed, drop column start_time, drop column end_time;
--   alter table public.ot_lists drop column planned_start, drop column planned_end;
--   alter table public.surgery_waitlist drop column expected_duration_min, drop column blood_units, drop column equipment,
--     drop column implants_needed, drop column investigations_pending;
--   then re-apply add_booking_to_list, set_ot_case_outcome and ot_case_guard from 20261126001500 / 20261125001300.

-- ---------------------------------------------------------------- booking (waiting list) details
alter table public.surgery_waitlist
  add column if not exists expected_duration_min int check (expected_duration_min is null or expected_duration_min between 5 and 1440),
  add column if not exists blood_units int check (blood_units is null or blood_units between 0 and 50),
  add column if not exists equipment text,
  add column if not exists implants_needed text,
  add column if not exists investigations_pending text;

-- ---------------------------------------------------------------- OT list: planned session hours
alter table public.ot_lists
  add column if not exists planned_start time,
  add column if not exists planned_end time;

-- ---------------------------------------------------------------- OT case: planning copy + actual times
alter table public.ot_cases
  add column if not exists expected_duration_min int check (expected_duration_min is null or expected_duration_min between 5 and 1440),
  add column if not exists blood_units int check (blood_units is null or blood_units between 0 and 50),
  add column if not exists equipment text,
  add column if not exists implants_needed text,
  add column if not exists start_time time,
  add column if not exists end_time time;

-- Minutes between two clock times; an operation running past midnight wraps.
create or replace function private.minutes_between(p_start time, p_end time)
returns int language sql immutable set search_path = '' as $$
  select case when p_start is null or p_end is null then null
              else (extract(epoch from (p_end - p_start))::int / 60 + 1440) % 1440 end
$$;

-- A final list is locked for planning details too (actual times and outcomes can still be recorded).
create or replace function private.ot_case_guard()
returns trigger language plpgsql set search_path = '' as $$
declare v_status text;
begin
  select l.unit_id, l.status into strict new.unit_id, v_status from public.ot_lists l where l.id = new.list_id;
  if v_status = 'final' then
    if tg_op = 'INSERT' then raise exception 'This OT list is final. Reopen it to add cases.'; end if;
    if (new.list_id, new.seq, new.procedure, new.diagnosis, new.anaesthesia, new.surgeon, new.assistants, new.position,
        new.serology, new.special_requirements, new.laterality, new.manual_name,
        new.expected_duration_min, new.blood_units, new.equipment, new.implants_needed)
       is distinct from
       (old.list_id, old.seq, old.procedure, old.diagnosis, old.anaesthesia, old.surgeon, old.assistants, old.position,
        old.serology, old.special_requirements, old.laterality, old.manual_name,
        old.expected_duration_min, old.blood_units, old.equipment, old.implants_needed) then
      raise exception 'This OT list is final. Reopen it to change cases.';
    end if;
  end if;
  return new;
end $$;

-- Adding a booking to a list now also carries duration, blood, equipment and implants.
create or replace function public.add_booking_to_list(p_list uuid, p_booking uuid)
returns uuid language plpgsql set search_path = '' as $$
declare l public.ot_lists; b public.surgery_waitlist; v_id uuid; v_seq int;
begin
  select * into strict l from public.ot_lists where id = p_list;
  perform private.require_perm(l.unit_id, 'ot.prepare');
  select * into strict b from public.surgery_waitlist where id = p_booking and unit_id = l.unit_id for update;
  if b.status not in ('waiting','postponed','scheduled') then raise exception 'This booking is %', b.status; end if;
  if b.list_type <> l.service then raise exception 'This booking is for a different list.'; end if;
  if exists (select 1 from public.ot_cases c where c.booking_id = b.id and c.status = 'planned') then
    raise exception 'This patient is already on an OT list.';
  end if;
  select coalesce(max(seq), 0) + 1 into v_seq from public.ot_cases where list_id = p_list;
  insert into public.ot_cases (list_id, booking_id, patient_id, admission_id, seq, diagnosis, procedure, laterality,
                               anaesthesia, position, serology, special_requirements,
                               expected_duration_min, blood_units, equipment, implants_needed)
  values (p_list, b.id, b.patient_id,
          coalesce(b.admission_id, (select a.id from public.admissions a where a.patient_id = b.patient_id and a.unit_id = l.unit_id and a.status = 'admitted' limit 1)),
          v_seq, b.diagnosis, b.planned_procedure, b.laterality, b.anaesthesia_plan, b.position, b.serology,
          nullif(concat_ws('; ', b.special_instructions, b.preparation), ''),
          b.expected_duration_min, b.blood_units, b.equipment, b.implants_needed)
  returning id into v_id;
  update public.surgery_waitlist set status = 'scheduled', planned_date = l.list_date, status_reason = null where id = b.id;
  return v_id;
end $$;

-- Record actual start / end time of a case (e.g. start when the patient is wheeled in, end later).
create or replace function public.set_ot_case_times(p_case uuid, p_start time, p_end time)
returns void language plpgsql set search_path = '' as $$
declare c public.ot_cases;
begin
  select * into strict c from public.ot_cases where id = p_case for update;
  perform private.require_perm(c.unit_id, 'ot.prepare');
  if c.status in ('postponed','cancelled') then raise exception 'This case was %. Put it back on the list first.', c.status; end if;
  update public.ot_cases set start_time = p_start, end_time = p_end where id = c.id;
  if c.surgery_id is not null then
    update public.surgeries set start_time = p_start, end_time = p_end where id = c.surgery_id;
  end if;
end $$;
revoke execute on function public.set_ot_case_times(uuid, time, time) from public, anon;
grant execute on function public.set_ot_case_times(uuid, time, time) to authenticated;

-- Outcome: unchanged behaviour, plus the case keeps its own start/end time (all four lists).
create or replace function public.set_ot_case_outcome(p_case uuid, p_status text, p_reason text default null,
  p_note jsonb default '{}')
returns void language plpgsql set search_path = '' as $$
declare c public.ot_cases; l public.ot_lists; v_surgery uuid; v_adm uuid;
  n jsonb := coalesce(p_note, '{}');
  v_start time; v_end time;
begin
  select * into strict c from public.ot_cases where id = p_case for update;
  select * into strict l from public.ot_lists where id = c.list_id;
  perform private.require_perm(c.unit_id, 'ot.prepare');
  if p_status not in ('planned','done','postponed','cancelled') then raise exception 'Unknown outcome %', p_status; end if;
  if p_status = 'done' then
    v_start := coalesce(nullif(n->>'start_time', '')::time, c.start_time);
    v_end := coalesce(nullif(n->>'end_time', '')::time, c.end_time);
    v_adm := coalesce(c.admission_id, (select a.id from public.admissions a where a.patient_id = c.patient_id
                                       and a.unit_id = c.unit_id and a.status = 'admitted' limit 1));
    if v_adm is not null and c.surgery_id is null and l.service not in ('endoscopy','usg') then
      insert into public.surgeries (admission_id, waitlist_id, surgery_date, urgency, procedure_done, surgeon, assistants,
        anaesthesia, findings, complications, start_time, end_time, anaesthetist, position, incision, procedure_steps, implants,
        specimen, drains, blood_loss_ml, closure, postop_diagnosis, postop_instructions)
      values (v_adm, c.booking_id, l.list_date,
              case when l.session = 'emergency' then 'emergency' else 'elective' end,
              coalesce(nullif(trim(n->>'procedure_done'), ''), c.procedure),
              coalesce(nullif(trim(n->>'surgeon'), ''), c.surgeon), coalesce(nullif(trim(n->>'assistants'), ''), c.assistants),
              coalesce(nullif(trim(n->>'anaesthesia'), ''), c.anaesthesia),
              nullif(trim(n->>'findings'), ''), nullif(trim(n->>'complications'), ''),
              v_start, v_end,
              coalesce(nullif(trim(n->>'anaesthetist'), ''), l.anaesthetist), coalesce(nullif(trim(n->>'position'), ''), c.position),
              nullif(trim(n->>'incision'), ''), nullif(trim(n->>'procedure_steps'), ''), nullif(trim(n->>'implants'), ''),
              nullif(trim(n->>'specimen'), ''), nullif(trim(n->>'drains'), ''), nullif(n->>'blood_loss_ml', '')::int,
              nullif(trim(n->>'closure'), ''), nullif(trim(n->>'postop_diagnosis'), ''), nullif(trim(n->>'postop_instructions'), ''))
      returning id into v_surgery;
    end if;
    update public.ot_cases set status = 'done', status_reason = null, done_at = now(), admission_id = coalesce(admission_id, v_adm),
           procedure_done = coalesce(nullif(trim(n->>'procedure_done'), ''), procedure),
           findings = nullif(trim(n->>'findings'), ''), postop_diagnosis = nullif(trim(n->>'postop_diagnosis'), ''),
           complications = nullif(trim(n->>'complications'), ''), surgery_id = coalesce(surgery_id, v_surgery),
           surgeon = coalesce(nullif(trim(n->>'surgeon'), ''), surgeon), assistants = coalesce(nullif(trim(n->>'assistants'), ''), assistants),
           start_time = v_start, end_time = v_end
    where id = c.id;
    if c.booking_id is not null then
      update public.surgery_waitlist set status = 'completed', status_reason = null where id = c.booking_id;
    end if;
  elsif p_status in ('postponed','cancelled') then
    if nullif(trim(p_reason), '') is null then raise exception 'Give a reason.'; end if;
    update public.ot_cases set status = p_status, status_reason = trim(p_reason) where id = c.id;
    if c.booking_id is not null then
      update public.surgery_waitlist set status = 'postponed', status_reason = trim(p_reason) where id = c.booking_id;
    end if;
  else
    if c.status = 'done' then raise exception 'A completed case cannot be reopened here.'; end if;
    update public.ot_cases set status = 'planned', status_reason = null where id = c.id;
    if c.booking_id is not null then
      update public.surgery_waitlist set status = 'scheduled', status_reason = null where id = c.booking_id;
    end if;
  end if;
end $$;

-- ---------------------------------------------------------------- statistics
-- Utilisation per month and list: planned session minutes (lists with planned hours) against
-- minutes actually used (cases with both start and end time recorded).
create or replace view public.v_stats_ot_utilisation_monthly with (security_invoker = true) as
with lists as (
  select l.id, l.unit_id, date_trunc('month', l.list_date)::date as month, l.service,
         private.minutes_between(l.planned_start, l.planned_end) as planned_min
  from public.ot_lists l
), used as (
  select c.list_id, count(*) filter (where c.status = 'done')::int as done,
         count(*) filter (where c.status = 'done' and c.start_time is not null and c.end_time is not null)::int as timed,
         coalesce(sum(private.minutes_between(c.start_time, c.end_time)) filter (where c.status = 'done'), 0)::int as used_min,
         coalesce(sum(c.expected_duration_min) filter (where c.status <> 'cancelled'), 0)::int as booked_min
  from public.ot_cases c group by c.list_id
)
select l.unit_id, l.month, l.service,
       count(*)::int as lists,
       count(*) filter (where l.planned_min is not null)::int as lists_with_hours,
       coalesce(sum(l.planned_min), 0)::int as planned_min,
       coalesce(sum(u.used_min) filter (where l.planned_min is not null), 0)::int as used_min_in_planned,
       coalesce(sum(u.used_min), 0)::int as used_min,
       coalesce(sum(u.booked_min), 0)::int as booked_min,
       coalesce(sum(u.done), 0)::int as done,
       coalesce(sum(u.timed), 0)::int as timed,
       case when coalesce(sum(l.planned_min), 0) > 0
            then round(100.0 * coalesce(sum(u.used_min) filter (where l.planned_min is not null), 0) / sum(l.planned_min))::int end as utilisation_pct
from lists l left join used u on u.list_id = l.id
group by l.unit_id, l.month, l.service;

-- Reasons for postponement and cancellation, counted per month.
create or replace view public.v_ot_postponements_monthly with (security_invoker = true) as
select c.unit_id, date_trunc('month', l.list_date)::date as month, l.service, c.status,
       lower(trim(c.status_reason)) as reason, count(*)::int as cases
from public.ot_cases c join public.ot_lists l on l.id = c.list_id
where c.status in ('postponed','cancelled')
group by 1, 2, 3, 4, 5;

grant select on public.v_stats_ot_utilisation_monthly, public.v_ot_postponements_monthly to authenticated;

-- The waiting-list view gains the new booking columns (appended at the end so the view can be replaced).
create or replace view public.v_waiting_list with (security_invoker = true) as
select w.id, w.unit_id, w.patient_id, w.admission_id, w.list_type, w.priority, w.diagnosis, w.planned_procedure, w.laterality,
       w.planned_date, w.status, w.status_reason, w.contact_status, w.contact_attempts, w.last_contacted_at, w.created_at,
       w.preop_ready, w.pac_status, w.physician_status, w.consent_status, w.blood_status, w.investigations_ok,
       w.responsible_pg_person_id, pg.full_name as pg_name,
       p.full_name, p.uhid, p.age_years, p.sex, p.phone, p.phone_2, p.op_number,
       a.ip_number, a.status = 'admitted' as is_admitted, b.label as bed, wd.name as ward,
       (select c.list_id from public.ot_cases c where c.booking_id = w.id and c.status = 'planned' limit 1) as on_list_id,
       w.expected_duration_min, w.blood_units, w.equipment, w.implants_needed, w.investigations_pending
from public.surgery_waitlist w
join public.patients p on p.id = w.patient_id
left join public.unit_personnel pg on pg.id = w.responsible_pg_person_id
left join lateral (select x.* from public.admissions x where x.patient_id = w.patient_id and x.unit_id = w.unit_id
                   order by (x.status = 'admitted') desc, x.admitted_at desc limit 1) a on true
left join public.bed_assignments ba on ba.admission_id = a.id and ba.to_at is null and a.status = 'admitted'
left join public.ward_beds b on b.id = ba.bed_id
left join public.wards wd on wd.id = b.ward_id;
