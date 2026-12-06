-- Surgery Unit OS · 0027 AI reading of uploaded photos and documents.
-- A member with ipd.write asks for one uploaded photo or PDF to be read. The request is passed (pg_net) to the
-- read-document edge function, which sends that one file to an outside AI service (Anthropic) and stores what it
-- read here. The original file stays unchanged in private storage. The text is a transcription to check against
-- the original; nothing is applied clinically from it.
-- Additive only. Rollback:
--   select cron.unschedule('document-reading-sweep');
--   drop function public.request_document_reading(uuid), private.kick_document_reading(uuid), private.document_reading_sweep();
--   drop table public.document_readings;

create table public.document_readings (
  id uuid primary key default gen_random_uuid(),
  document_id uuid not null references public.documents(id),
  patient_id uuid not null references public.patients(id),
  unit_id uuid not null references public.units(id),
  status text not null default 'pending' check (status in ('pending','working','done','failed')),
  text text,
  error text,
  model text,
  requested_by uuid default auth.uid(),
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
create index document_readings_document_idx on public.document_readings (document_id, created_at desc);
create index document_readings_patient_idx on public.document_readings (patient_id);
create index document_readings_unit_idx on public.document_readings (unit_id, created_at desc);

alter table public.document_readings enable row level security;
create policy read on public.document_readings for select to authenticated
  using (private.has_perm(unit_id, 'ipd.read'));
-- No insert/update from the app: requests go through request_document_reading, results come from the edge function.
grant select on public.document_readings to authenticated;
create trigger audit after insert or update or delete on public.document_readings
  for each row execute function private.audit();

-- Hand one reading to the edge function. Does nothing where pg_net is missing (local tests).
create or replace function private.kick_document_reading(p_reading uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if to_regnamespace('net') is null then return; end if;
  execute 'select net.http_post(url := $1, body := $2, headers := $3, timeout_milliseconds := 5000)'
    using 'https://pnncnljakqrqzocahxhs.supabase.co/functions/v1/read-document',
          jsonb_build_object('reading_id', p_reading),
          '{"Content-Type": "application/json"}'::jsonb;
end $$;
revoke all on function private.kick_document_reading(uuid) from public, anon, authenticated;

create or replace function public.request_document_reading(p_document uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  d public.documents;
  r uuid;
begin
  select * into d from public.documents where id = p_document;
  if not found then raise exception 'That photo or document was not found.'; end if;
  if not private.has_perm(d.unit_id, 'ipd.write') then
    raise exception 'You need ipd.write in this unit to have a document read.';
  end if;
  -- One reading at a time per document.
  select id into r from public.document_readings
   where document_id = d.id and status in ('pending','working') and created_at > now() - interval '4 minutes'
   order by created_at desc limit 1;
  if r is not null then return r; end if;
  -- Guard against runaway cost.
  if (select count(*) from public.document_readings where unit_id = d.unit_id and created_at > now() - interval '1 day') >= 300 then
    raise exception 'The unit has reached today''s limit of 300 readings. Try again tomorrow.';
  end if;
  insert into public.document_readings (document_id, patient_id, unit_id)
  values (d.id, d.patient_id, d.unit_id) returning id into r;
  perform private.kick_document_reading(r);
  return r;
end $$;
revoke all on function public.request_document_reading(uuid) from public, anon;
grant execute on function public.request_document_reading(uuid) to authenticated;

-- Readings that never finished (lost request, service down) are marked failed so staff can try again.
create or replace function private.document_reading_sweep()
returns void language sql security definer set search_path = '' as $$
  update public.document_readings
     set status = 'failed', error = 'The reading did not finish. Please try again.', finished_at = now()
   where status in ('pending','working') and created_at < now() - interval '4 minutes';
$$;
revoke all on function private.document_reading_sweep() from public, anon, authenticated;

do $$ begin
  if exists (select 1 from pg_available_extensions where name = 'pg_net') then
    create extension if not exists pg_net with schema extensions;
  end if;
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    create extension if not exists pg_cron;
    perform cron.schedule('document-reading-sweep', '*/5 * * * *', 'select private.document_reading_sweep()');
  end if;
end $$;
