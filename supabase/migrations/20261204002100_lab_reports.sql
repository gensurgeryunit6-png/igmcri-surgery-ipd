-- Surgery Unit OS · 0021 Investigation reports (Stage 3): upload, on-device extraction, verification, serial values.
-- The original report stays untouched in private storage (documents). Text is read on the phone; what was read is
-- kept as a DRAFT on the report. Only values a doctor has checked against the original become lab_values.
-- Nothing here calls any outside service.
-- Additive only. Rollback:
--   drop view public.v_lab_values; drop function public.verify_lab_report(uuid, jsonb, date, uuid[]), public.reject_lab_report(uuid, text);
--   drop table public.lab_values, public.lab_reports, public.lab_analytes;

-- ---------------------------------------------------------------- analyte dictionary
-- Reference ranges are adult defaults used only when the report does not print its own range.
create table public.lab_analytes (
  code text primary key,
  name text not null,
  grp text not null,
  aliases text[] not null default '{}',
  unit text,
  ref_low numeric, ref_high numeric,
  ref_low_f numeric, ref_high_f numeric,
  plaus_min numeric, plaus_max numeric,     -- outside this, the value or unit is probably misread
  sort_order int not null default 100
);
alter table public.lab_analytes enable row level security;
create policy read on public.lab_analytes for select to authenticated using (true);
create policy manage on public.lab_analytes for all to authenticated
  using (exists (select 1 from public.units u where private.has_perm(u.id, 'settings.manage')))
  with check (exists (select 1 from public.units u where private.has_perm(u.id, 'settings.manage')));
grant select, insert, update on public.lab_analytes to authenticated;
create trigger audit after insert or update or delete on public.lab_analytes for each row execute function private.audit();

insert into public.lab_analytes (code, name, grp, aliases, unit, ref_low, ref_high, ref_low_f, ref_high_f, plaus_min, plaus_max, sort_order) values
  ('hb', 'Haemoglobin', 'CBC', '{haemoglobin,hemoglobin,hb,hgb,hb%}', 'g/dL', 13, 17, 12, 15, 2, 25, 1),
  ('tlc', 'Total leucocyte count', 'CBC', '{total leucocyte count,total leukocyte count,total wbc count,wbc count,total count,tlc,wbc,tc}', 'cells/cumm', 4000, 11000, null, null, 100, 200000, 2),
  ('neut', 'Neutrophils', 'CBC', '{neutrophils,neutrophil,polymorphs,neut}', '%', 40, 75, null, null, 0, 100, 3),
  ('lymph', 'Lymphocytes', 'CBC', '{lymphocytes,lymphocyte,lymph}', '%', 20, 45, null, null, 0, 100, 4),
  ('plt', 'Platelet count', 'CBC', '{platelet count,platelets,plt}', 'lakhs/cumm', 1.5, 4.5, null, null, 0.05, 2000000, 5),
  ('pcv', 'PCV / Haematocrit', 'CBC', '{packed cell volume,haematocrit,hematocrit,pcv,hct}', '%', 40, 50, 36, 46, 5, 75, 6),
  ('mcv', 'MCV', 'CBC', '{mcv,mean corpuscular volume}', 'fL', 80, 100, null, null, 40, 150, 7),
  ('esr', 'ESR', 'CBC', '{esr,erythrocyte sedimentation rate}', 'mm/hr', 0, 20, null, null, 0, 160, 8),
  ('urea', 'Blood urea', 'RFT', '{blood urea,serum urea,s. urea,s.urea,urea}', 'mg/dL', 15, 40, null, null, 2, 500, 20),
  ('creat', 'Serum creatinine', 'RFT', '{serum creatinine,s. creatinine,s.creatinine,creatinine}', 'mg/dL', 0.6, 1.2, 0.5, 1.1, 0.1, 25, 21),
  ('na', 'Sodium', 'Electrolytes', '{serum sodium,s. sodium,sodium,na+,na}', 'mmol/L', 135, 145, null, null, 90, 200, 30),
  ('k', 'Potassium', 'Electrolytes', '{serum potassium,s. potassium,potassium,k+,k}', 'mmol/L', 3.5, 5.1, null, null, 1, 10, 31),
  ('cl', 'Chloride', 'Electrolytes', '{serum chloride,chloride,cl-,cl}', 'mmol/L', 98, 107, null, null, 60, 150, 32),
  ('hco3', 'Bicarbonate', 'Electrolytes', '{bicarbonate,hco3,tco2}', 'mmol/L', 22, 29, null, null, 3, 50, 33),
  ('tbil', 'Total bilirubin', 'LFT', '{total bilirubin,bilirubin total,bilirubin (total),t. bilirubin,s. bilirubin total}', 'mg/dL', 0.2, 1.2, null, null, 0, 50, 40),
  ('dbil', 'Direct bilirubin', 'LFT', '{direct bilirubin,bilirubin direct,bilirubin (direct),d. bilirubin,conjugated bilirubin}', 'mg/dL', 0, 0.3, null, null, 0, 40, 41),
  ('ast', 'AST (SGOT)', 'LFT', '{sgot,ast,aspartate aminotransferase}', 'U/L', 0, 40, null, null, 1, 20000, 42),
  ('alt', 'ALT (SGPT)', 'LFT', '{sgpt,alt,alanine aminotransferase}', 'U/L', 0, 41, null, null, 1, 20000, 43),
  ('alp', 'Alkaline phosphatase', 'LFT', '{alkaline phosphatase,alp,s. alk. phosphatase}', 'U/L', 40, 129, null, null, 5, 5000, 44),
  ('tp', 'Total protein', 'LFT', '{total protein,total proteins,s. protein}', 'g/dL', 6.4, 8.3, null, null, 2, 15, 45),
  ('alb', 'Albumin', 'LFT', '{serum albumin,albumin}', 'g/dL', 3.5, 5.2, null, null, 0.5, 7, 46),
  ('rbs', 'Random blood sugar', 'Sugar', '{random blood sugar,random blood glucose,blood sugar random,grbs,rbs}', 'mg/dL', 70, 140, null, null, 10, 1200, 50),
  ('fbs', 'Fasting blood sugar', 'Sugar', '{fasting blood sugar,fasting blood glucose,fbs}', 'mg/dL', 70, 100, null, null, 10, 1000, 51),
  ('ppbs', 'Post-prandial blood sugar', 'Sugar', '{post prandial blood sugar,postprandial blood sugar,ppbs}', 'mg/dL', 70, 140, null, null, 10, 1200, 52),
  ('hba1c', 'HbA1c', 'Sugar', '{hba1c,glycated haemoglobin,glycated hemoglobin,glycosylated haemoglobin}', '%', 4, 5.6, null, null, 2, 20, 53),
  ('pt', 'Prothrombin time', 'Coagulation', '{prothrombin time,pt}', 's', 11, 14, null, null, 5, 120, 60),
  ('inr', 'INR', 'Coagulation', '{inr}', null, 0.8, 1.2, null, null, 0.5, 15, 61),
  ('aptt', 'aPTT', 'Coagulation', '{aptt,activated partial thromboplastin time}', 's', 25, 35, null, null, 10, 200, 62),
  ('crp', 'CRP', 'Other', '{c-reactive protein,c reactive protein,crp}', 'mg/L', 0, 6, null, null, 0, 600, 70),
  ('amylase', 'Serum amylase', 'Other', '{serum amylase,amylase}', 'U/L', 28, 100, null, null, 1, 10000, 71),
  ('lipase', 'Serum lipase', 'Other', '{serum lipase,lipase}', 'U/L', 13, 60, null, null, 1, 20000, 72),
  ('procal', 'Procalcitonin', 'Other', '{procalcitonin,pct}', 'ng/mL', 0, 0.5, null, null, 0, 500, 73),
  ('ph', 'pH (ABG)', 'ABG', '{ph}', null, 7.35, 7.45, null, null, 6.5, 8, 80),
  ('pco2', 'pCO2', 'ABG', '{pco2}', 'mmHg', 35, 45, null, null, 5, 150, 81),
  ('po2', 'pO2', 'ABG', '{po2}', 'mmHg', 80, 100, null, null, 10, 700, 82),
  ('lactate', 'Lactate', 'ABG', '{lactate,lactic acid}', 'mmol/L', 0.5, 2.2, null, null, 0, 30, 83)
on conflict (code) do nothing;

-- ---------------------------------------------------------------- reports
create table public.lab_reports (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patients(id),
  admission_id uuid references public.admissions(id),
  unit_id uuid not null references public.units(id),
  document_id uuid references public.documents(id),          -- the original, never changed
  report_date date not null,
  report_type text not null default 'Blood',
  method text not null check (method in ('pdf_text','ocr','manual')),
  raw_text text,                                             -- what the phone read, kept for checking
  draft jsonb not null default '[]',                         -- rows read from the report, not yet checked
  status text not null default 'pending' check (status in ('pending','verified','rejected')),
  status_reason text,
  verified_by uuid references public.staff(user_id),
  verified_at timestamptz,
  created_at timestamptz not null default now(),
  created_by uuid default auth.uid() references public.staff(user_id),
  check ((status = 'verified') = (verified_at is not null))
);
create index lab_reports_patient_idx on public.lab_reports (patient_id, report_date desc);
create index lab_reports_adm_idx on public.lab_reports (admission_id);
create index lab_reports_unit_idx on public.lab_reports (unit_id, status);
create index lab_reports_doc_idx on public.lab_reports (document_id);
create index lab_reports_by_idx on public.lab_reports (created_by);
create index lab_reports_vby_idx on public.lab_reports (verified_by);
alter table public.lab_reports enable row level security;
create policy read on public.lab_reports for select to authenticated using (private.has_perm(unit_id, 'ipd.read'));
create policy ins on public.lab_reports for insert to authenticated
  with check (private.has_perm(unit_id, 'ipd.write') and status = 'pending' and verified_at is null);
create policy upd on public.lab_reports for update to authenticated   -- only the draft of an unchecked report
  using (private.has_perm(unit_id, 'ipd.write') and status = 'pending')
  with check (private.has_perm(unit_id, 'ipd.write') and status = 'pending' and verified_at is null);
grant select, insert, update on public.lab_reports to authenticated;
create trigger audit after insert or update or delete on public.lab_reports for each row execute function private.audit();

-- ---------------------------------------------------------------- verified values (append-only)
create table public.lab_values (
  id uuid primary key default gen_random_uuid(),
  report_id uuid not null references public.lab_reports(id),
  patient_id uuid not null references public.patients(id),
  admission_id uuid references public.admissions(id),
  unit_id uuid not null references public.units(id),
  analyte_code text references public.lab_analytes(code),
  name text not null check (length(trim(name)) > 0),
  value_num numeric,
  value_text text,
  unit text,
  ref_low numeric, ref_high numeric,
  ref_source text not null default 'report' check (ref_source in ('report','default','none')),
  flag text check (flag in ('H','L','N')),
  report_date date not null,
  source_document_id uuid references public.documents(id),
  verified_by uuid references public.staff(user_id),
  created_at timestamptz not null default now(),
  check (value_num is not null or nullif(trim(value_text), '') is not null)
);
create index lab_values_patient_idx on public.lab_values (patient_id, analyte_code, report_date);
create index lab_values_report_idx on public.lab_values (report_id);
create index lab_values_adm_idx on public.lab_values (admission_id);
create index lab_values_unit_idx on public.lab_values (unit_id);
create index lab_values_analyte_idx on public.lab_values (analyte_code);
create index lab_values_doc_idx on public.lab_values (source_document_id);
create index lab_values_vby_idx on public.lab_values (verified_by);
alter table public.lab_values enable row level security;
create policy read on public.lab_values for select to authenticated using (private.has_perm(unit_id, 'ipd.read'));
grant select on public.lab_values to authenticated;   -- written only by verify_lab_report
create trigger audit after insert or update or delete on public.lab_values for each row execute function private.audit();

-- Check a report: the doctor confirms the rows against the original. Saves the verified values,
-- computes High / Low against the printed range (or the default adult range), and can mark pending
-- investigations as resulted with this report attached.
-- p_values: [{analyte_code?, name, value, unit?, ref_low?, ref_high?}]
create or replace function public.verify_lab_report(p_report uuid, p_values jsonb, p_report_date date default null, p_investigations uuid[] default '{}')
returns int language plpgsql security definer set search_path = '' as $$
declare r public.lab_reports; v jsonb; a public.lab_analytes; v_sex text; n int := 0;
  v_num numeric; v_txt text; v_lo numeric; v_hi numeric; v_src text; v_flag text; v_sum text;
begin
  select * into strict r from public.lab_reports where id = p_report for update;
  perform private.require_perm(r.unit_id, 'round.write');
  if r.status <> 'pending' then raise exception 'This report is already %.', r.status; end if;
  if jsonb_array_length(coalesce(p_values, '[]')) = 0 then raise exception 'There are no values to save. Add at least one, or reject the report.'; end if;
  select sex into v_sex from public.patients where id = r.patient_id;
  for v in select * from jsonb_array_elements(p_values) loop
    a := null;
    if nullif(v->>'analyte_code', '') is not null then select * into a from public.lab_analytes where code = v->>'analyte_code'; end if;
    v_txt := nullif(trim(v->>'value'), '');
    if v_txt is null then continue; end if;
    v_num := case when v_txt ~ '^[<>]?\s*-?[0-9]+(\.[0-9]+)?$' then regexp_replace(v_txt, '[<>\s]', '', 'g')::numeric end;
    v_lo := nullif(v->>'ref_low', '')::numeric; v_hi := nullif(v->>'ref_high', '')::numeric; v_src := 'report';
    if v_lo is null and v_hi is null and a.code is not null then
      v_lo := case when v_sex = 'F' and a.ref_low_f is not null then a.ref_low_f else a.ref_low end;
      v_hi := case when v_sex = 'F' and a.ref_high_f is not null then a.ref_high_f else a.ref_high end;
      v_src := 'default';
    elsif v_lo is null and v_hi is null then v_src := 'none';
    end if;
    v_flag := case when v_num is null or (v_lo is null and v_hi is null) then null
                   when v_lo is not null and v_num < v_lo then 'L' when v_hi is not null and v_num > v_hi then 'H' else 'N' end;
    insert into public.lab_values (report_id, patient_id, admission_id, unit_id, analyte_code, name, value_num, value_text, unit,
                                   ref_low, ref_high, ref_source, flag, report_date, source_document_id, verified_by)
    values (r.id, r.patient_id, r.admission_id, r.unit_id, a.code, coalesce(a.name, trim(v->>'name')), v_num,
            case when v_num is null then v_txt end, nullif(trim(v->>'unit'), ''), v_lo, v_hi, v_src, v_flag,
            coalesce(p_report_date, r.report_date), r.document_id, auth.uid());
    n := n + 1;
  end loop;
  if n = 0 then raise exception 'Every row is empty. Enter at least one value.'; end if;
  update public.lab_reports set status = 'verified', verified_by = auth.uid(), verified_at = now(),
         report_date = coalesce(p_report_date, report_date) where id = r.id;
  if coalesce(array_length(p_investigations, 1), 0) > 0 then
    select string_agg(name || ' ' || coalesce(value_num::text, value_text) || coalesce(' ' || unit, '') || coalesce(' (' || flag || ')', ''), ', ' order by created_at)
      into v_sum from public.lab_values where report_id = r.id and flag is distinct from 'N';
    update public.investigations set status = 'resulted', resulted_at = now(), document_id = coalesce(r.document_id, document_id),
           result = coalesce('Report ' || to_char(coalesce(p_report_date, r.report_date), 'DD Mon') || coalesce(': abnormal — ' || v_sum, ': within range'), 'See report'),
           abnormal = v_sum is not null
    where id = any(p_investigations) and unit_id = r.unit_id and status = 'pending';
  end if;
  return n;
end $$;

create or replace function public.reject_lab_report(p_report uuid, p_reason text)
returns void language plpgsql security definer set search_path = '' as $$
declare r public.lab_reports;
begin
  select * into strict r from public.lab_reports where id = p_report for update;
  perform private.require_perm(r.unit_id, 'ipd.write');
  if r.status <> 'pending' then raise exception 'This report is already %.', r.status; end if;
  if length(trim(coalesce(p_reason, ''))) < 2 then raise exception 'Give a reason.'; end if;
  update public.lab_reports set status = 'rejected', status_reason = trim(p_reason) where id = r.id;
end $$;

revoke execute on function public.verify_lab_report(uuid, jsonb, date, uuid[]), public.reject_lab_report(uuid, text) from public, anon;
grant execute on function public.verify_lab_report(uuid, jsonb, date, uuid[]), public.reject_lab_report(uuid, text) to authenticated;

-- Serial values with the analyte's group and order, and who checked them.
create or replace view public.v_lab_values with (security_invoker = true) as
select v.*, coalesce(a.grp, 'Other') as grp, coalesce(a.sort_order, 999) as sort_order, a.plaus_min, a.plaus_max,
       r.report_type, r.method, s.full_name as verified_by_name
from public.lab_values v
join public.lab_reports r on r.id = v.report_id
left join public.lab_analytes a on a.code = v.analyte_code
left join public.staff s on s.user_id = v.verified_by;
grant select on public.v_lab_values to authenticated;

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'lab_reports') then
    alter publication supabase_realtime add table public.lab_reports;
  end if;
end $$;
