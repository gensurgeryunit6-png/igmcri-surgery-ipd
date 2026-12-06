-- AI document reading tests (0027). Runs after intern_access.sql on the same database
-- (reuses intern@test …f6, outsider …d4 and synthetic patient IA-0001). Synthetic patients only.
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

-- an intern uploads a photo record and asks for it to be read
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f6');
insert into public.documents (patient_id, unit_id, kind, storage_path, caption)
select p.id, (select id from public.units where code = 'VI'), 'photo', 'test/dr-1.jpg', 'Synthetic trauma sheet'
  from public.patients p where p.uhid = 'IA-0001';
create temp table dr as select (select id from public.documents where storage_path = 'test/dr-1.jpg') doc, public.request_document_reading((select id from public.documents where storage_path = 'test/dr-1.jpg')) r1;
grant select on dr to authenticated;
do $$ begin
  if (select status from public.document_readings where id = (select r1 from dr)) <> 'pending' then raise exception 'reading not pending'; end if;
  -- asking again while it is still running gives the same reading
  if public.request_document_reading((select id from public.documents where storage_path = 'test/dr-1.jpg')) <> (select r1 from dr) then
    raise exception 'second request made a duplicate reading';
  end if;
end $$;
-- the app cannot write readings itself
select pg_temp.expect_error($q$insert into public.document_readings (document_id, patient_id, unit_id)
  select id, patient_id, unit_id from public.documents where storage_path = 'test/dr-1.jpg'$q$, 'permission denied');
select pg_temp.expect_error($q$update public.document_readings set text = 'x'$q$, 'permission denied');
reset role;

-- an outsider can neither request nor see readings
select pg_temp.as_user('00000000-0000-0000-0000-0000000000d4');
select pg_temp.expect_error($q$select public.request_document_reading((select doc from dr))$q$, 'ipd.write');
do $$ begin
  if exists (select 1 from public.document_readings) then raise exception 'outsider can see readings'; end if;
end $$;
reset role;

-- unfinished readings are swept to failed
update public.document_readings set created_at = now() - interval '10 minutes';
select private.document_reading_sweep();
do $$ begin
  if (select status from public.document_readings where id = (select r1 from dr)) <> 'failed' then raise exception 'sweep did not fail stale reading'; end if;
end $$;

select 'DOCUMENT READING TESTS PASSED';
