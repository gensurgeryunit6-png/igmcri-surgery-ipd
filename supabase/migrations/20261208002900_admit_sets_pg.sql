-- Interns could not admit when the admit form had an Assigned PG or intern picked: admit_patient_auto saves
-- the PG with an update on the new admission, and the "assign work" guard (0025) refused that update.
-- Choosing the PG while creating an admission is part of admitting, so it is now allowed for anyone who may
-- admit. Changing the PG or intern on an existing admission still needs task.assign.
-- Rollback: re-run private.assign_guard from 20261206002500_intern_access.sql.
create or replace function private.assign_guard() returns trigger language plpgsql security definer set search_path = '' as $$
declare v_changed boolean;
begin
  if auth.uid() is null then return new; end if;
  if tg_table_name = 'admissions' then
    v_changed := tg_op = 'UPDATE'
      and (new.pg_person_id, new.intern_person_id) is distinct from (old.pg_person_id, old.intern_person_id)
      -- created_at defaults to now(), the transaction's start time, so this is true only while
      -- the admission is being created (the admit itself), never for a later edit
      and old.created_at is distinct from now();
  elsif tg_op = 'INSERT' then
    v_changed := new.assigned_person_id is not null;
  else
    v_changed := new.assigned_person_id is distinct from old.assigned_person_id;
  end if;
  if v_changed and not private.has_perm(new.unit_id, 'task.assign') then
    raise exception 'You do not have permission to assign work to people.' using errcode = '42501';
  end if;
  return new;
end $$;
