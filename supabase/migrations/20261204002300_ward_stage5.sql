-- Surgery Unit OS · 0023 Stage 5: ward module
-- 1. Ward rounds: structured wound, drains and intake/output on every round entry (SOAP layout is in the app).
-- 2. Consultations / specialist opinions: request, record the opinion (then locked), cancel with a reason.
-- 3. High-priority flag on an admission, with reason, who and when.
-- 4. Tasks: "Not applicable" with a reason, a reason for "Dropped", overdue escalation (senior resident, then faculty),
--    and a completion-history view.
-- Additive only: no table, column or row is removed. Existing round entries keep null in the new columns.
--
-- Rollback (in this order):
--   select cron.unschedule('task-escalation');
--   drop view public.v_task_history; drop view public.v_ward_flags; drop view public.v_consultations;
--   drop function private.escalate_overdue_tasks(); drop function public.set_priority_flag(uuid, boolean, text);
--   drop function public.request_consultation(uuid, text, text, text, uuid); drop function public.record_consultation(uuid, text, timestamptz);
--   drop function public.cancel_consultation(uuid, text); drop table public.consultations;
--   drop function public.set_task_status(uuid, text, text); then re-create set_task_status(uuid, text) from 0013;
--   restore care_tasks_status_check / care_tasks_closed_check and ward_round_amendments_field_check from 0003 / 0013;
--   re-create add_ward_round from 0003; alter table ... drop column for each column added below.

-- ================================================================ 1. structured round fields
alter table public.ward_round_entries
  add column if not exists wound jsonb,
  add column if not exists drains jsonb,
  add column if not exists intake_output jsonb;

alter table public.ward_round_entries drop constraint if exists ward_round_entries_structured_check;
alter table public.ward_round_entries add constraint ward_round_entries_structured_check check (
  (wound is null or jsonb_typeof(wound) = 'object')
  and (drains is null or jsonb_typeof(drains) = 'array')
  and (intake_output is null or jsonb_typeof(intake_output) = 'object'));

alter table public.ward_round_amendments drop constraint if exists ward_round_amendments_field_check;
alter table public.ward_round_amendments add constraint ward_round_amendments_field_check
  check (field in ('complaints','clinical_status','vitals','general_exam','systemic_exam',
    'investigation_summary','current_treatment','assessment','plan','consultant_instructions','discharge_plan',
    'wound','drains','intake_output'));

-- Structured amendments carry JSON text; reject anything that is not the right JSON shape.
create or replace function private.amendment_json_check()
returns trigger language plpgsql set search_path = '' as $$
declare j jsonb;
begin
  if new.field in ('wound','drains','intake_output','vitals') then
    begin j := new.new_value::jsonb;
    exception when others then raise exception 'The corrected % is not valid.', replace(new.field, '_', ' '); end;
    if (new.field = 'drains' and jsonb_typeof(j) <> 'array') or (new.field <> 'drains' and jsonb_typeof(j) <> 'object') then
      raise exception 'The corrected % is not valid.', replace(new.field, '_', ' ');
    end if;
  end if;
  return new;
end $$;
drop trigger if exists amendment_json_check on public.ward_round_amendments;
create trigger amendment_json_check before insert on public.ward_round_amendments
  for each row execute function private.amendment_json_check();

create or replace function public.add_ward_round(p_entry jsonb, p_new_tasks jsonb default '[]',
                                                 p_closed_task_ids uuid[] default '{}')
returns uuid language plpgsql set search_path = '' as $$
declare v_id uuid; v_adm uuid := (p_entry->>'admission_id')::uuid; t jsonb;
  v_w jsonb := nullif(p_entry->'wound', 'null'::jsonb);
  v_d jsonb := nullif(p_entry->'drains', 'null'::jsonb);
  v_io jsonb := nullif(p_entry->'intake_output', 'null'::jsonb);
begin
  if v_w = '{}'::jsonb then v_w := null; end if;
  if v_d = '[]'::jsonb then v_d := null; end if;
  if v_io = '{}'::jsonb then v_io := null; end if;
  insert into public.ward_round_entries (admission_id, round_at, round_type, complaints, clinical_status, vitals,
    general_exam, systemic_exam, investigation_summary, current_treatment, assessment, plan,
    consultant_instructions, discharge_plan, wound, drains, intake_output)
  values (v_adm, coalesce((p_entry->>'round_at')::timestamptz, now()), coalesce(p_entry->>'round_type', 'morning'),
    p_entry->>'complaints', p_entry->>'clinical_status', coalesce(p_entry->'vitals', '{}'),
    p_entry->>'general_exam', p_entry->>'systemic_exam', p_entry->>'investigation_summary',
    p_entry->>'current_treatment', p_entry->>'assessment', p_entry->>'plan',
    p_entry->>'consultant_instructions', p_entry->>'discharge_plan', v_w, v_d, v_io)
  returning id into v_id;

  for t in select * from jsonb_array_elements(coalesce(p_new_tasks, '[]')) loop
    insert into public.care_tasks (admission_id, kind, description, raised_entry_id, assigned_person_id, due_on)
    values (v_adm, coalesce(t->>'kind', 'task'), t->>'description', v_id,
            nullif(t->>'assigned_person_id', '')::uuid, nullif(t->>'due_on', '')::date);
  end loop;

  update public.care_tasks set status = 'done', closed_entry_id = v_id, closed_at = now(), closed_by = auth.uid()
  where id = any(p_closed_task_ids) and admission_id = v_adm and status in ('open','in_progress');
  return v_id;
end $$;
grant execute on function public.add_ward_round(jsonb, jsonb, uuid[]) to authenticated;
revoke execute on function public.add_ward_round(jsonb, jsonb, uuid[]) from public, anon;

-- ================================================================ 2. consultations
create table public.consultations (
  id uuid primary key default gen_random_uuid(),
  admission_id uuid not null references public.admissions(id),
  unit_id uuid not null references public.units(id),
  specialty text not null check (length(trim(specialty)) > 0),
  reason text not null check (length(trim(reason)) > 0),
  urgency text not null default 'routine' check (urgency in ('routine','urgent','emergency')),
  status text not null default 'requested' check (status in ('requested','seen','cancelled')),
  assigned_person_id uuid references public.unit_personnel(id),
  requested_at timestamptz not null default now(),
  requested_by uuid default auth.uid(),
  seen_at timestamptz,
  opinion text,
  recorded_by uuid,
  recorded_at timestamptz,
  cancel_reason text,
  cancelled_at timestamptz,
  cancelled_by uuid,
  follow_up_of uuid references public.consultations(id),
  check (status <> 'seen' or (nullif(trim(opinion), '') is not null and seen_at is not null and recorded_at is not null)),
  check (status <> 'cancelled' or (nullif(trim(cancel_reason), '') is not null and cancelled_at is not null))
);
create index consultations_adm_idx on public.consultations (admission_id, requested_at desc);
create index consultations_unit_open_idx on public.consultations (unit_id) where status = 'requested';
create index consultations_assigned_idx on public.consultations (assigned_person_id);
create index consultations_follow_idx on public.consultations (follow_up_of);
alter table public.consultations enable row level security;
create policy read on public.consultations for select to authenticated using (private.has_perm(unit_id, 'ipd.read'));
grant select on public.consultations to authenticated;
create trigger audit after insert or update or delete on public.consultations
  for each row execute function private.audit();

-- All writes go through these functions, so an opinion cannot be changed once recorded.
create or replace function public.request_consultation(p_admission uuid, p_specialty text, p_reason text,
  p_urgency text default 'routine', p_assigned uuid default null, p_follow_up_of uuid default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare a public.admissions; v_id uuid;
begin
  select * into strict a from public.admissions where id = p_admission;
  perform private.require_perm(a.unit_id, 'round.write');
  if a.status <> 'admitted' then raise exception 'Opinions can only be requested for an admitted patient.'; end if;
  if nullif(trim(p_specialty), '') is null then raise exception 'Enter the specialty.'; end if;
  if nullif(trim(p_reason), '') is null then raise exception 'Enter the reason for the opinion.'; end if;
  if p_assigned is not null and not exists (select 1 from public.unit_personnel where id = p_assigned and unit_id = a.unit_id) then
    raise exception 'That person is not in this unit.';
  end if;
  if p_follow_up_of is not null and not exists (select 1 from public.consultations where id = p_follow_up_of and admission_id = a.id) then
    raise exception 'The earlier opinion is not for this admission.';
  end if;
  insert into public.consultations (admission_id, unit_id, specialty, reason, urgency, assigned_person_id, follow_up_of, requested_by)
  values (a.id, a.unit_id, trim(p_specialty), trim(p_reason), coalesce(nullif(p_urgency, ''), 'routine'), p_assigned, p_follow_up_of, auth.uid())
  returning id into v_id;
  return v_id;
end $$;

create or replace function public.record_consultation(p_id uuid, p_opinion text, p_seen_at timestamptz default now())
returns void language plpgsql security definer set search_path = '' as $$
declare c public.consultations;
begin
  select * into strict c from public.consultations where id = p_id for update;
  perform private.require_perm(c.unit_id, 'round.write');
  if c.status <> 'requested' then raise exception 'This opinion is already % and cannot be changed. Request a follow-up opinion instead.',
    case c.status when 'seen' then 'recorded' else 'cancelled' end; end if;
  if nullif(trim(p_opinion), '') is null then raise exception 'Enter the opinion.'; end if;
  if p_seen_at > now() + interval '5 minutes' then raise exception 'The time seen cannot be in the future.'; end if;
  update public.consultations set status = 'seen', opinion = trim(p_opinion), seen_at = coalesce(p_seen_at, now()),
    recorded_at = now(), recorded_by = auth.uid() where id = c.id;
end $$;

create or replace function public.cancel_consultation(p_id uuid, p_reason text)
returns void language plpgsql security definer set search_path = '' as $$
declare c public.consultations;
begin
  select * into strict c from public.consultations where id = p_id for update;
  perform private.require_perm(c.unit_id, 'round.write');
  if c.status <> 'requested' then raise exception 'Only an opinion that is still awaited can be cancelled.'; end if;
  if nullif(trim(p_reason), '') is null then raise exception 'Enter the reason for cancelling.'; end if;
  update public.consultations set status = 'cancelled', cancel_reason = trim(p_reason), cancelled_at = now(), cancelled_by = auth.uid()
  where id = c.id;
end $$;

revoke execute on function public.request_consultation(uuid, text, text, text, uuid, uuid), public.record_consultation(uuid, text, timestamptz),
  public.cancel_consultation(uuid, text) from public, anon;
grant execute on function public.request_consultation(uuid, text, text, text, uuid, uuid), public.record_consultation(uuid, text, timestamptz),
  public.cancel_consultation(uuid, text) to authenticated;

create or replace view public.v_consultations with (security_invoker = true) as
select c.*, rq.full_name as requested_by_name, rc.full_name as recorded_by_name, cx.full_name as cancelled_by_name,
       ap.full_name as assigned_name, p.full_name as patient_name, p.id as patient_id, a.ip_number,
       b.label as bed, w.name as ward,
       (c.status = 'requested' and c.requested_at < now() - case c.urgency when 'emergency' then interval '1 hour'
          when 'urgent' then interval '6 hours' else interval '24 hours' end) as delayed
from public.consultations c
join public.admissions a on a.id = c.admission_id
join public.patients p on p.id = a.patient_id
left join public.staff rq on rq.user_id = c.requested_by
left join public.staff rc on rc.user_id = c.recorded_by
left join public.staff cx on cx.user_id = c.cancelled_by
left join public.unit_personnel ap on ap.id = c.assigned_person_id
left join public.bed_assignments ba on ba.admission_id = a.id and ba.to_at is null and a.status = 'admitted'
left join public.ward_beds b on b.id = ba.bed_id
left join public.wards w on w.id = b.ward_id;
grant select on public.v_consultations to authenticated;

-- ================================================================ 3. high-priority flag
alter table public.admissions
  add column if not exists priority_flag boolean not null default false,
  add column if not exists priority_reason text,
  add column if not exists priority_set_at timestamptz,
  add column if not exists priority_set_by uuid;

create or replace function public.set_priority_flag(p_admission uuid, p_on boolean, p_reason text default null)
returns void language plpgsql security definer set search_path = '' as $$
declare a public.admissions;
begin
  select * into strict a from public.admissions where id = p_admission for update;
  perform private.require_perm(a.unit_id, 'round.write');
  if a.status <> 'admitted' then raise exception 'This patient is not admitted.'; end if;
  if p_on and nullif(trim(p_reason), '') is null then raise exception 'Enter why this patient is high priority.'; end if;
  update public.admissions set priority_flag = p_on,
    priority_reason = case when p_on then trim(p_reason) else null end,
    priority_set_at = now(), priority_set_by = auth.uid()
  where id = a.id;
end $$;
revoke execute on function public.set_priority_flag(uuid, boolean, text) from public, anon;
grant execute on function public.set_priority_flag(uuid, boolean, text) to authenticated;

-- ================================================================ 4. tasks
alter table public.care_tasks
  add column if not exists status_reason text,
  add column if not exists escalation_level int not null default 0 check (escalation_level between 0 and 2),
  add column if not exists escalated_at timestamptz;

alter table public.care_tasks drop constraint if exists care_tasks_status_check;
alter table public.care_tasks add constraint care_tasks_status_check
  check (status in ('open','in_progress','done','verified','cancelled','not_applicable'));
alter table public.care_tasks drop constraint if exists care_tasks_reason_check;
alter table public.care_tasks add constraint care_tasks_reason_check
  check (status <> 'not_applicable' or nullif(trim(status_reason), '') is not null) not valid;
alter table public.care_tasks validate constraint care_tasks_reason_check;

drop function if exists public.set_task_status(uuid, text);
-- Status changes: anyone with round.write, or the assignee with task.update; verifying needs task.verify.
-- "Not applicable" and "Cancelled" need a reason (Not applicable always; Cancelled when given). Reopening clears it.
create or replace function public.set_task_status(p_task uuid, p_status text, p_reason text default null)
returns void language plpgsql security definer set search_path = '' as $$
declare t public.care_tasks; v_mine boolean;
begin
  select * into strict t from public.care_tasks where id = p_task for update;
  if p_status not in ('open','in_progress','done','verified','cancelled','not_applicable') then raise exception 'Unknown status %', p_status; end if;
  v_mine := coalesce(t.assigned_person_id in (select private.my_person_ids(t.unit_id)), false);
  if p_status = 'verified' then
    perform private.require_perm(t.unit_id, 'task.verify');
    if t.status <> 'done' then raise exception 'Only a completed task can be verified.'; end if;
  elsif not (private.has_perm(t.unit_id, 'round.write') or (v_mine and private.has_perm(t.unit_id, 'task.update'))) then
    raise exception 'permission denied: this task is not assigned to you' using errcode = '42501';
  elsif t.status = 'verified' then
    perform private.require_perm(t.unit_id, 'task.verify');
  end if;
  if p_status = 'not_applicable' and nullif(trim(p_reason), '') is null then
    raise exception 'Enter why this task is not applicable.';
  end if;
  update public.care_tasks set status = p_status,
    status_reason = case when p_status in ('not_applicable','cancelled') then nullif(trim(p_reason), '') end,
    closed_at = case when p_status in ('open','in_progress') then null else coalesce(closed_at, now()) end,
    closed_by = case when p_status in ('open','in_progress') then null else coalesce(closed_by, auth.uid()) end,
    verified_at = case when p_status = 'verified' then now() end,
    verified_by = case when p_status = 'verified' then auth.uid() end
  where id = t.id;
end $$;
revoke execute on function public.set_task_status(uuid, text, text) from public, anon;
grant execute on function public.set_task_status(uuid, text, text) to authenticated;

-- Escalation, once a day per unit, one hour after its round-due hour:
--   overdue (due date passed)            -> senior residents of the unit (faculty if the unit has none)
--   still overdue a day after that step  -> faculty and the Unit Chief
-- The assignee is already reminded by work_reminders. Each step is recorded on the task.
create or replace function private.escalate_overdue_tasks(p_force boolean default false)
returns int language plpgsql security definer set search_path = '' as $$
declare u record; t record; n int := 0; k int; v_hour int := extract(hour from now() at time zone 'Asia/Kolkata');
  v_today date := private.today_ist(); v_roles text[]; v_level int;
begin
  for u in select s.unit_id from public.unit_settings s where p_force or (s.round_due_hour + 1) % 24 = v_hour loop
    for t in select x.*, coalesce(pt.full_name, 'No patient') as patient_name, coalesce(ap.full_name, 'Unassigned') as assignee
             from public.care_tasks x
             left join public.admissions a on a.id = x.admission_id
             left join public.patients pt on pt.id = a.patient_id
             left join public.unit_personnel ap on ap.id = x.assigned_person_id
             where x.unit_id = u.unit_id and x.status in ('open','in_progress') and x.due_on < v_today
               and ((x.escalation_level = 0)
                 or (x.escalation_level = 1 and x.escalated_at < now() - interval '20 hours'))
    loop
      v_level := t.escalation_level + 1;
      v_roles := case when v_level = 1 and exists (select 1 from public.unit_members m where m.unit_id = u.unit_id and m.active and m.role_code = 'senior_resident')
                      then array['senior_resident'] else array['faculty','unit_chief'] end;
      insert into public.notifications (user_id, unit_id, title, body, link)
      select distinct m.user_id, u.unit_id, 'Overdue task' || case when v_level = 2 then ' (second notice)' else '' end,
             t.description || ' · ' || t.patient_name || ' · ' || t.assignee || ' · due ' || to_char(t.due_on, 'DD Mon'),
             '/tasks/?v=overdue'
      from public.unit_members m join public.staff s on s.user_id = m.user_id and s.active
      where m.unit_id = u.unit_id and m.active and m.role_code = any(v_roles);
      get diagnostics k = row_count; n := n + k;
      update public.care_tasks set escalation_level = v_level, escalated_at = now() where id = t.id;
    end loop;
  end loop;
  insert into public.workflow_logs (workflow, status, finished_at, details)
  values ('task-escalation', 'success', now(), jsonb_build_object('notifications', n));
  return n;
end $$;
revoke execute on function private.escalate_overdue_tasks(boolean) from public, anon, authenticated;

-- A task closed or reopened is no longer escalated; reopening starts the count again.
create or replace function private.task_escalation_reset()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.status is distinct from old.status and new.status in ('open','in_progress') and old.status not in ('open','in_progress') then
    new.escalation_level := 0; new.escalated_at := null;
  end if;
  if new.due_on is distinct from old.due_on then new.escalation_level := 0; new.escalated_at := null; end if;
  return new;
end $$;
drop trigger if exists task_escalation_reset on public.care_tasks;
create trigger task_escalation_reset before update on public.care_tasks
  for each row execute function private.task_escalation_reset();

create or replace view public.v_task_history with (security_invoker = true) as
select t.id, t.unit_id, t.admission_id, t.kind, t.description, t.status, t.status_reason, t.due_on,
       t.created_at, t.closed_at, t.verified_at, t.escalation_level, t.escalated_at,
       cb.full_name as created_by_name, xb.full_name as closed_by_name, vb.full_name as verified_by_name,
       ap.full_name as assigned_name, p.full_name as patient_name, p.id as patient_id,
       (t.due_on is not null and (t.closed_at at time zone 'Asia/Kolkata')::date > t.due_on) as closed_late
from public.care_tasks t
left join public.staff cb on cb.user_id = t.created_by
left join public.staff xb on xb.user_id = t.closed_by
left join public.staff vb on vb.user_id = t.verified_by
left join public.unit_personnel ap on ap.id = t.assigned_person_id
left join public.admissions a on a.id = t.admission_id
left join public.patients p on p.id = a.patient_id
where t.status in ('done','verified','cancelled','not_applicable');
grant select on public.v_task_history to authenticated;

-- ================================================================ ward flags per admitted patient
create or replace view public.v_ward_flags with (security_invoker = true) as
select a.id as admission_id, a.unit_id, a.priority_flag, a.priority_reason, a.priority_set_at,
       ps.full_name as priority_set_by_name,
       (select count(*) from public.consultations c where c.admission_id = a.id and c.status = 'requested')::int as consults_awaited,
       (select count(*) from public.care_tasks x where x.admission_id = a.id and x.status in ('open','in_progress')
          and x.due_on < private.today_ist())::int as overdue_tasks
from public.admissions a
left join public.staff ps on ps.user_id = a.priority_set_by
where a.status = 'admitted';
grant select on public.v_ward_flags to authenticated;

-- ================================================================ schedule and live updates
do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    create extension if not exists pg_cron;
    perform cron.schedule('task-escalation', '15 * * * *', 'select private.escalate_overdue_tasks()');
  end if;
end $$;

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'consultations') then
    alter publication supabase_realtime add table public.consultations;
  end if;
end $$;
