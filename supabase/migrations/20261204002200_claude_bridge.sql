-- Surgery Unit OS · 0022 Claude bridge (option A: de-identified).
-- Claude (claude.ai, through the Supabase connector) reads the unit's data ONLY through the functions in schema
-- "claude", which return de-identified data: each patient is a stable code (P-XXXXXX); names, UHID, IP/OP numbers,
-- phone numbers and addresses are never returned, and free text is scrubbed of the patient's own identifiers.
-- Claude writes ONLY to public.ai_drafts, through claude.save_draft. Every call is logged in claude.access_log.
-- A doctor sees the real patient in the app, edits, and accepts or discards each draft. Nothing is applied clinically
-- by Claude: no orders, prescriptions, signatures, OT approval or discharge.
-- Schema "claude" is not exposed to the app's API and app users cannot execute its functions.
-- Rollback: drop schema claude cascade; drop function public.review_ai_draft(uuid, text, text, text), public.ai_patient_refs(uuid),
--   public.claude_access_log(uuid, int), private.patient_ref(uuid); drop table public.ai_drafts;

create schema if not exists claude;
revoke all on schema claude from public, anon, authenticated;

create table claude.secret (id int primary key default 1 check (id = 1), salt text not null);
insert into claude.secret (salt) values (md5(random()::text || clock_timestamp()::text) || md5(random()::text)) on conflict (id) do nothing;

create table claude.access_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  fn text not null,
  args jsonb not null default '{}',
  rows int,
  db_user text not null default current_user
);
revoke all on all tables in schema claude from public, anon, authenticated;

-- Stable de-identified code for a patient, e.g. P-3F9A1C.
create or replace function private.patient_ref(p uuid)
returns text language sql stable security definer set search_path = '' as $$
  select 'P-' || upper(substr(md5((select salt from claude.secret) || p::text), 1, 6))
$$;
revoke execute on function private.patient_ref(uuid) from public, anon, authenticated;

create or replace function claude.patient_by_ref(p_ref text)
returns uuid language sql stable security definer set search_path = '' as $$
  select p.id from public.patients p where private.patient_ref(p.id) = upper(trim(p_ref)) limit 1
$$;

-- Remove the patient's own identifiers and any phone-like numbers from free text.
create or replace function claude.redact(t text, p uuid)
returns text language plpgsql stable security definer set search_path = '' as $$
declare r text := t; w text; pt public.patients;
begin
  if r is null or p is null then return r; end if;
  select * into pt from public.patients where id = p;
  for w in select x from regexp_split_to_table(coalesce(pt.full_name, ''), '[\s.]+') x where length(x) >= 3 loop
    r := regexp_replace(r, '\m' || regexp_replace(w, '([^A-Za-z0-9])', '\\\1', 'g') || '\M', '[patient]', 'gi');
  end loop;
  for w in select v from (values (pt.uhid), (pt.op_number), (pt.phone), (pt.phone_2)) x(v) where length(coalesce(v, '')) >= 3 loop
    r := replace(r, w, '[id]');
  end loop;
  for w in select a.ip_number from public.admissions a where a.patient_id = p and length(a.ip_number) >= 3 loop
    r := replace(r, w, '[id]');
  end loop;
  r := regexp_replace(r, '(\+?91[\s-]?)?[6-9][0-9]{9}', '[number]', 'g');
  return r;
end $$;

create or replace function claude.log(p_fn text, p_args jsonb, p_rows int)
returns void language sql security definer set search_path = '' as $$
  insert into claude.access_log (fn, args, rows) values (p_fn, coalesce(p_args, '{}'), p_rows)
$$;

create or replace function claude.unit_id(p_unit text)
returns uuid language sql stable security definer set search_path = '' as $$
  select u.id from public.units u where u.code = upper(coalesce(nullif(trim(p_unit), ''), 'VI')) limit 1
$$;

-- ---------------------------------------------------------------- drafts written by Claude
create table public.ai_drafts (
  id uuid primary key default gen_random_uuid(),
  unit_id uuid not null references public.units(id),
  patient_id uuid references public.patients(id),
  admission_id uuid references public.admissions(id),
  kind text not null check (kind in ('round_summary','discharge_summary','lab_comparison','unit_summary','ot_summary','other')),
  title text not null,
  body text not null check (length(trim(body)) > 0),
  sections jsonb,                 -- e.g. discharge summary fields {diagnosis, course, …}
  sources jsonb not null default '[]',
  status text not null default 'draft' check (status in ('draft','accepted','discarded')),
  final_text text,
  reviewed_by uuid references public.staff(user_id),
  reviewed_at timestamptz,
  discard_reason text,
  created_at timestamptz not null default now(),
  check ((status = 'draft') = (reviewed_at is null))
);
create index ai_drafts_unit_idx on public.ai_drafts (unit_id, status, created_at desc);
create index ai_drafts_patient_idx on public.ai_drafts (patient_id);
create index ai_drafts_adm_idx on public.ai_drafts (admission_id);
create index ai_drafts_rev_idx on public.ai_drafts (reviewed_by);
alter table public.ai_drafts enable row level security;
create policy read on public.ai_drafts for select to authenticated using (private.has_perm(unit_id, 'ipd.read'));
grant select on public.ai_drafts to authenticated;
create trigger audit after insert or update or delete on public.ai_drafts for each row execute function private.audit();

-- Doctor's review: accept (with their edits) or discard (with a reason). Accepting a discharge draft can fill the
-- EMPTY fields of the patient's discharge summary draft; it never overwrites what a doctor wrote or a final summary.
create or replace function public.review_ai_draft(p_draft uuid, p_action text, p_final_text text default null, p_reason text default null)
returns void language plpgsql security definer set search_path = '' as $$
declare d public.ai_drafts; v_sum public.discharge_summaries; k text; merged jsonb;
begin
  select * into strict d from public.ai_drafts where id = p_draft for update;
  perform private.require_perm(d.unit_id, 'round.write');
  if d.status <> 'draft' then raise exception 'This draft was already %.', d.status; end if;
  if p_action = 'discard' then
    if length(trim(coalesce(p_reason, ''))) < 2 then raise exception 'Give a reason for discarding.'; end if;
    update public.ai_drafts set status = 'discarded', discard_reason = trim(p_reason), reviewed_by = auth.uid(), reviewed_at = now() where id = d.id;
  elsif p_action in ('accept', 'accept_to_discharge') then
    update public.ai_drafts set status = 'accepted', final_text = coalesce(nullif(trim(p_final_text), ''), d.body), reviewed_by = auth.uid(), reviewed_at = now() where id = d.id;
    if p_action = 'accept_to_discharge' then
      if d.kind <> 'discharge_summary' or d.admission_id is null or d.sections is null then raise exception 'Only a discharge-summary draft with sections can be used here.'; end if;
      perform private.require_perm(d.unit_id, 'ipd.discharge');
      select * into v_sum from public.discharge_summaries where admission_id = d.admission_id;
      if v_sum.status = 'final' then raise exception 'The discharge summary is already final.'; end if;
      merged := coalesce(v_sum.content, '{}');
      for k in select jsonb_object_keys(d.sections) loop
        if k in ('diagnosis','procedure','presentation','course','investigations','condition','medications','advice','follow_up')
           and nullif(trim(coalesce(merged->>k, '')), '') is null then
          merged := merged || jsonb_build_object(k, d.sections->>k);
        end if;
      end loop;
      if v_sum.id is null then insert into public.discharge_summaries (admission_id, content) values (d.admission_id, merged);
      else update public.discharge_summaries set content = merged where id = v_sum.id; end if;
    end if;
  else
    raise exception 'Unknown action %', p_action;
  end if;
end $$;

-- For doctors in the app: which real patient each code stands for (codes are shown as names on screen).
create or replace function public.ai_patient_refs(p_unit uuid)
returns table (ref text, patient_id uuid, full_name text, bed text)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.has_perm(p_unit, 'ipd.read') then raise exception 'permission denied' using errcode = '42501'; end if;
  return query
  select private.patient_ref(p.id), p.id, p.full_name, i.bed
  from public.patients p left join public.v_inpatients i on i.patient_id = p.id and i.unit_id = p_unit
  where i.admission_id is not null or exists (select 1 from public.ai_drafts d where d.patient_id = p.id and d.unit_id = p_unit);
end $$;

-- For faculty: what Claude read and wrote, and when.
create or replace function public.claude_access_log(p_unit uuid, p_limit int default 100)
returns table (at timestamptz, fn text, args jsonb, rows int)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.has_perm(p_unit, 'audit.read') then raise exception 'permission denied' using errcode = '42501'; end if;
  return query select l.at, l.fn, l.args, l.rows from claude.access_log l order by l.at desc limit least(coalesce(p_limit, 100), 500);
end $$;

revoke execute on function public.review_ai_draft(uuid, text, text, text), public.ai_patient_refs(uuid), public.claude_access_log(uuid, int) from public, anon;
grant execute on function public.review_ai_draft(uuid, text, text, text), public.ai_patient_refs(uuid), public.claude_access_log(uuid, int) to authenticated;

-- ---------------------------------------------------------------- tools Claude may call (all de-identified, all logged)

-- How to use these tools. Claude reads this first.
create or replace function claude.help()
returns text language sql stable set search_path = '' as $$
  select $h$CLAUDE TOOLS — Surgery Unit OS (de-identified). Patients appear only as codes like P-3F9A1C.
Read:  claude.unit_census('VI') · claude.find_ref('<UHID or IP number the user gave>') · claude.patient_summary('<code>')
       claude.patient_labs('<code>') · claude.pending_work('VI') · claude.ot_schedule('<yyyy-mm-dd>', 'VI') · claude.ot_stats('<yyyy-mm-01>', 'VI')
Write: claude.save_draft('<code or null>', '<kind>', '<title>', '<body>', '<sections jsonb or null>', '<sources jsonb>')
       kinds: round_summary, discharge_summary, lab_comparison, unit_summary, ot_summary, other.
       discharge_summary sections keys: diagnosis, procedure, presentation, course, investigations, condition, medications, advice, follow_up.
Rules: use only these functions; never query or change other tables. Every output is a DRAFT for a doctor to verify.
Never invent values, medicines, dates or follow-up; write "not recorded" instead. Compare lab values only with the same unit
and say which report dates were used. Do not prescribe, change orders, sign notes, approve OT lists or discharge patients.
Refer to patients only by their code.$h$
$$;

create or replace function claude.find_ref(p_identifier text)
returns text language plpgsql security definer set search_path = '' as $$
declare v uuid; t text := upper(trim(p_identifier));
begin
  select p.id into v from public.patients p where upper(p.uhid) = t or upper(coalesce(p.op_number, '')) = t limit 1;
  if v is null then select a.patient_id into v from public.admissions a where upper(a.ip_number) = t order by a.admitted_at desc limit 1; end if;
  perform claude.log('find_ref', '{}', (v is not null)::int);   -- the identifier itself is not logged
  return case when v is null then null else private.patient_ref(v) end;
end $$;

create or replace function claude.unit_census(p_unit text default 'VI')
returns jsonb language plpgsql security definer set search_path = '' as $$
declare u uuid := claude.unit_id(p_unit); r jsonb;
begin
  select coalesce(jsonb_agg(jsonb_build_object(
    'patient', private.patient_ref(i.patient_id), 'age', i.age_years, 'sex', i.sex, 'ward', i.ward, 'bed', i.bed,
    'admission_day', (private.today_ist() - (i.admitted_at at time zone 'Asia/Kolkata')::date) + 1,
    'admission_type', i.admission_type, 'postop_day', i.postop_day, 'diagnosis', claude.redact(i.diagnosis, i.patient_id),
    'planned_procedure', claude.redact(a.planned_procedure, i.patient_id), 'clinical_status', i.last_status,
    'round_note_today', i.rounds_today > 0, 'open_tasks', i.open_tasks, 'pending_tests', i.pending_tests,
    'awaiting_surgery', i.awaiting_surgery, 'planned_discharge', i.planned_discharge_on,
    'active_orders', (select count(*) from public.orders o where o.admission_id = i.admission_id and o.status = 'active'))
    order by i.ward_sort, i.bed_sort), '[]')
  into r from public.v_inpatients i join public.admissions a on a.id = i.admission_id where i.unit_id = u;
  perform claude.log('unit_census', jsonb_build_object('unit', p_unit), jsonb_array_length(r));
  return jsonb_build_object('date', private.today_ist(), 'unit', p_unit, 'patients', r);
end $$;

create or replace function claude.patient_summary(p_ref text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare p uuid := claude.patient_by_ref(p_ref); pt public.patients; a public.admissions; r jsonb;
begin
  if p is null then raise exception 'Unknown patient code %', p_ref; end if;
  select * into pt from public.patients where id = p;
  select * into a from public.admissions where patient_id = p order by (status = 'admitted') desc, admitted_at desc limit 1;
  r := jsonb_build_object(
    'patient', private.patient_ref(p), 'age', pt.age_years, 'sex', pt.sex, 'comorbidities', to_jsonb(pt.comorbidities),
    'allergy', case pt.allergy_status when 'yes' then claude.redact(pt.allergies, p) when 'no' then 'No known allergy' else 'Not recorded' end,
    'admission', case when a.id is null then null else jsonb_build_object(
      'status', a.status, 'admitted_on', (a.admitted_at at time zone 'Asia/Kolkata')::date, 'type', a.admission_type,
      'discharged_on', (a.discharged_at at time zone 'Asia/Kolkata')::date, 'planned_procedure', claude.redact(a.planned_procedure, p),
      'day', (coalesce((a.discharged_at at time zone 'Asia/Kolkata')::date, private.today_ist()) - (a.admitted_at at time zone 'Asia/Kolkata')::date) + 1) end,
    'diagnoses', (select coalesce(jsonb_agg(jsonb_build_object('kind', d.kind, 'text', claude.redact(d.description, p), 'on', d.created_at::date) order by d.created_at), '[]')
                  from public.diagnoses d where d.admission_id = a.id),
    'clinical_details', (select jsonb_build_object('chief_complaints', claude.redact(n.chief_complaints, p), 'treatment_history', claude.redact(n.treatment_history, p),
                  'local_exam', claude.redact(n.local_exam, p), 'peripheral_pulses', claude.redact(n.peripheral_pulses, p), 'admission_vitals', n.vitals, 'recorded', n.created_at)
                  from public.clinical_notes n where n.admission_id = a.id order by n.created_at desc limit 1),
    'history_and_examination', (select coalesce(jsonb_agg(jsonb_build_object('template', c.template_name, 'note', claude.redact(c.note, p), 'on', c.created_at)), '[]')
                  from public.v_assessments_current c where c.admission_id = a.id),
    'surgeries', (select coalesce(jsonb_agg(jsonb_build_object('date', s.surgery_date, 'urgency', s.urgency, 'procedure', claude.redact(s.procedure_done, p),
                  'anaesthesia', s.anaesthesia, 'findings', claude.redact(s.findings, p), 'complications', claude.redact(s.complications, p),
                  'postop_diagnosis', claude.redact(s.postop_diagnosis, p), 'drains', s.drains, 'specimen', s.specimen,
                  'postop_instructions', claude.redact(s.postop_instructions, p)) order by s.surgery_date), '[]') from public.surgeries s where s.admission_id = a.id),
    'ward_rounds_last_5', (select coalesce(jsonb_agg(x order by (x->>'at') desc), '[]') from (select jsonb_build_object('at', w.round_at, 'pod', w.postop_day,
                  'status', w.clinical_status, 'complaints', claude.redact(w.complaints, p), 'vitals', w.vitals, 'general', claude.redact(w.general_exam, p),
                  'systemic', claude.redact(w.systemic_exam, p), 'investigations', claude.redact(w.investigation_summary, p), 'treatment', claude.redact(w.current_treatment, p),
                  'assessment', claude.redact(w.assessment, p), 'plan', claude.redact(w.plan, p), 'verified', w.verified_at is not null) x
                  from public.ward_round_entries w where w.admission_id = a.id order by w.round_at desc limit 5) q),
    'active_orders', (select coalesce(jsonb_agg(jsonb_build_object('category', o.category, 'order', private.order_label(o), 'instructions', claude.redact(o.instructions, p),
                  'since', o.created_at, 'due', o.due_at)), '[]') from public.orders o where o.admission_id = a.id and o.status = 'active'),
    'medications', (select coalesce(jsonb_agg(jsonb_build_object('drug', m.drug, 'dose', m.dose, 'route', m.route, 'frequency', m.frequency, 'from', m.start_on, 'status', m.status, 'stopped', m.stop_on)), '[]')
                  from public.medication_records m where m.admission_id = a.id),
    'investigations', (select coalesce(jsonb_agg(jsonb_build_object('test', v.name, 'status', v.status, 'result', claude.redact(v.result, p), 'abnormal', v.abnormal, 'ordered', v.ordered_at::date)), '[]')
                  from public.investigations v where v.admission_id = a.id),
    'open_tasks', (select coalesce(jsonb_agg(jsonb_build_object('task', claude.redact(t.description, p), 'kind', t.kind, 'due', t.due_on)), '[]')
                  from public.care_tasks t where t.admission_id = a.id and t.status in ('open','in_progress')),
    'latest_labs', (select coalesce(jsonb_agg(jsonb_build_object('test', l.name, 'value', coalesce(l.value_num::text, l.value_text), 'unit', l.unit, 'range', concat_ws('–', l.ref_low, l.ref_high),
                  'flag', l.flag, 'report_date', l.report_date)), '[]') from (select distinct on (coalesce(analyte_code, name)) * from public.lab_values where patient_id = p order by coalesce(analyte_code, name), report_date desc, created_at desc) l),
    'note', 'De-identified. Lab values are doctor-checked. Write "not recorded" for anything missing.');
  perform claude.log('patient_summary', jsonb_build_object('patient', private.patient_ref(p)), 1);
  return r;
end $$;

create or replace function claude.patient_labs(p_ref text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare p uuid := claude.patient_by_ref(p_ref); r jsonb;
begin
  if p is null then raise exception 'Unknown patient code %', p_ref; end if;
  select coalesce(jsonb_agg(jsonb_build_object('test', v.name, 'group', v.grp, 'report_date', v.report_date, 'value', v.value_num, 'text', v.value_text,
           'unit', v.unit, 'ref_low', v.ref_low, 'ref_high', v.ref_high, 'range_source', v.ref_source, 'flag', v.flag, 'report_type', v.report_type)
           order by v.sort_order, v.name, v.report_date), '[]')
  into r from public.v_lab_values v where v.patient_id = p;
  perform claude.log('patient_labs', jsonb_build_object('patient', private.patient_ref(p)), jsonb_array_length(r));
  return jsonb_build_object('patient', private.patient_ref(p),
    'surgery_dates', (select coalesce(jsonb_agg(s.surgery_date order by s.surgery_date), '[]') from public.surgeries s join public.admissions a on a.id = s.admission_id where a.patient_id = p),
    'values', r, 'note', 'Only doctor-checked values. Compare a test only across rows with the same unit.');
end $$;

create or replace function claude.pending_work(p_unit text default 'VI')
returns jsonb language plpgsql security definer set search_path = '' as $$
declare u uuid := claude.unit_id(p_unit); r jsonb;
begin
  r := jsonb_build_object('date', private.today_ist(),
    'pending_investigations', (select coalesce(jsonb_agg(jsonb_build_object('patient', private.patient_ref(a.patient_id), 'test', v.name, 'since', v.ordered_at::date, 'collected', v.collected_at is not null)), '[]')
       from public.investigations v join public.admissions a on a.id = v.admission_id where v.unit_id = u and v.status = 'pending' and a.status = 'admitted'),
    'overdue_tasks', (select coalesce(jsonb_agg(jsonb_build_object('patient', private.patient_ref(a.patient_id), 'task', claude.redact(t.description, a.patient_id), 'due', t.due_on)), '[]')
       from public.care_tasks t join public.admissions a on a.id = t.admission_id where t.unit_id = u and t.status in ('open','in_progress') and t.due_on < private.today_ist()),
    'overdue_orders', (select coalesce(jsonb_agg(jsonb_build_object('patient', private.patient_ref(a.patient_id), 'order', private.order_label(o), 'due', o.due_at)), '[]')
       from public.orders o join public.admissions a on a.id = o.admission_id where o.unit_id = u and o.status = 'active' and o.due_at < now()),
    'no_round_note_today', (select coalesce(jsonb_agg(private.patient_ref(i.patient_id)), '[]') from public.v_inpatients i where i.unit_id = u and i.rounds_today = 0),
    'reports_to_check', (select count(*) from public.lab_reports l where l.unit_id = u and l.status = 'pending'),
    'preop_incomplete', (select coalesce(jsonb_agg(jsonb_build_object('patient', private.patient_ref(w.patient_id), 'list', w.list_type, 'procedure', claude.redact(w.planned_procedure, w.patient_id),
        'pending', w.investigations_pending, 'pac', w.pac_status, 'consent', w.consent_status)), '[]')
       from public.surgery_waitlist w where w.unit_id = u and w.status in ('waiting','scheduled') and not w.preop_ready and w.list_type in ('major','minor')));
  perform claude.log('pending_work', jsonb_build_object('unit', p_unit), null);
  return r;
end $$;

create or replace function claude.ot_schedule(p_date date default null, p_unit text default 'VI')
returns jsonb language plpgsql security definer set search_path = '' as $$
declare u uuid := claude.unit_id(p_unit); d date := coalesce(p_date, private.today_ist()); r jsonb;
begin
  select coalesce(jsonb_agg(jsonb_build_object('list', l.service, 'session', l.session, 'room', l.ot_room, 'status', l.status,
    'planned_hours', concat_ws('–', l.planned_start, l.planned_end),
    'cases', (select coalesce(jsonb_agg(jsonb_build_object('order', c.seq, 'patient', private.patient_ref(c.patient_id), 'procedure', claude.redact(c.procedure, c.patient_id),
               'diagnosis', claude.redact(c.diagnosis, c.patient_id), 'anaesthesia', c.anaesthesia, 'status', c.status, 'reason', c.status_reason,
               'expected_min', c.expected_duration_min, 'blood_units', c.blood_units, 'equipment', c.equipment, 'implant', c.implants_needed,
               'preop_ready', (select w.preop_ready from public.surgery_waitlist w where w.id = c.booking_id),
               'start', c.start_time, 'end', c.end_time) order by c.seq), '[]') from public.ot_cases c where c.list_id = l.id))), '[]')
  into r from public.ot_lists l where l.unit_id = u and l.list_date = d;
  perform claude.log('ot_schedule', jsonb_build_object('date', d), jsonb_array_length(r));
  return jsonb_build_object('date', d, 'lists', r,
    'endoscopy', (select coalesce(jsonb_agg(jsonb_build_object('patient', private.patient_ref(w.patient_id), 'type', w.endo_type, 'time', w.planned_time,
        'indication', claude.redact(w.indication, w.patient_id), 'status', w.status)), '[]') from public.surgery_waitlist w
        where w.unit_id = u and w.list_type = 'endoscopy' and w.planned_date = d));
end $$;

create or replace function claude.ot_stats(p_month date default null, p_unit text default 'VI')
returns jsonb language plpgsql security definer set search_path = '' as $$
declare u uuid := claude.unit_id(p_unit); m date := date_trunc('month', coalesce(p_month, private.today_ist()))::date; r jsonb;
begin
  r := jsonb_build_object('month', m,
    'utilisation', (select coalesce(jsonb_agg(to_jsonb(x) - 'unit_id'), '[]') from public.v_stats_ot_utilisation_monthly x where x.unit_id = u and x.month = m),
    'postponements', (select coalesce(jsonb_agg(to_jsonb(x) - 'unit_id'), '[]') from public.v_ot_postponements_monthly x where x.unit_id = u and x.month = m),
    'procedures_done', (select coalesce(jsonb_agg(jsonb_build_object('list', l.service, 'procedure', c.procedure_done, 'count', c.n)), '[]') from
        (select c.list_id, coalesce(c.procedure_done, c.procedure) procedure_done, count(*) n from public.ot_cases c join public.ot_lists l on l.id = c.list_id
         where c.unit_id = u and c.status = 'done' and date_trunc('month', l.list_date) = m group by 1, 2) c join public.ot_lists l on l.id = c.list_id));
  perform claude.log('ot_stats', jsonb_build_object('month', m), null);
  return r;
end $$;

-- The only way Claude writes anything: a draft for a doctor to verify.
create or replace function claude.save_draft(p_ref text, p_kind text, p_title text, p_body text, p_sections jsonb default null,
  p_sources jsonb default '[]', p_unit text default 'VI')
returns uuid language plpgsql security definer set search_path = '' as $$
declare u uuid := claude.unit_id(p_unit); p uuid; a uuid; v uuid;
begin
  if u is null then raise exception 'Unknown unit %', p_unit; end if;
  if nullif(trim(p_ref), '') is not null then
    p := claude.patient_by_ref(p_ref);
    if p is null then raise exception 'Unknown patient code %', p_ref; end if;
    select id into a from public.admissions where patient_id = p and unit_id = u order by (status = 'admitted') desc, admitted_at desc limit 1;
  end if;
  insert into public.ai_drafts (unit_id, patient_id, admission_id, kind, title, body, sections, sources)
  values (u, p, a, p_kind, left(trim(p_title), 200), trim(p_body), p_sections, coalesce(p_sources, '[]'))
  returning id into v;
  perform claude.log('save_draft', jsonb_build_object('patient', p_ref, 'kind', p_kind, 'draft', v), 1);
  return v;
end $$;

revoke execute on all functions in schema claude from public, anon, authenticated;

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'ai_drafts') then
    alter publication supabase_realtime add table public.ai_drafts;
  end if;
end $$;

-- Supabase's default grants give app roles write access on new public tables; drafts are written only by claude.save_draft.
revoke all on public.ai_drafts from anon, authenticated;
grant select on public.ai_drafts to authenticated;
