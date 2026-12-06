-- Surgery Unit OS · 0025 Intern access.
-- Interns can now register (add) patients and edit their details, admit, upload
-- documents/photos/lab reports, and remove (archive) patient records.
-- Interns still cannot assign tasks, investigations or orders to anyone, cannot
-- allocate patients, and cannot prepare or publish OT lists (no ot.* permissions).
-- Assigning work now needs the new task.assign permission, given to every role
-- that could assign before (Unit Chief, faculty, senior resident, postgraduate).
-- Rollback: delete from public.role_permissions where role_code = 'intern'
--             and permission_code in ('patient.write','ipd.write','patient.archive');
--           drop the zz_assign_guard triggers and private.assign_guard();
--           delete from public.role_permissions where permission_code = 'task.assign';
--           delete from public.permissions where code = 'task.assign';

insert into public.permissions (code, description)
values ('task.assign', 'Assign tasks, investigations and orders to people')
on conflict (code) do nothing;

insert into public.role_permissions (role_code, permission_code)
select r, 'task.assign' from unnest(array['unit_chief','faculty','senior_resident','postgraduate']) r
on conflict do nothing;

insert into public.role_permissions (role_code, permission_code)
select 'intern', p from unnest(array['patient.write','ipd.write','patient.archive']) p
on conflict do nothing;

-- Block setting or changing who a piece of work is assigned to without task.assign.
-- Scheduled jobs (no signed-in user) are not affected. Named zz_ so it runs after
-- the triggers that fill unit_id from the admission.
create or replace function private.assign_guard()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_changed boolean;
begin
  if auth.uid() is null then
    return new;
  end if;
  if tg_table_name = 'admissions' then
    v_changed := tg_op = 'UPDATE'
      and (new.pg_person_id, new.intern_person_id) is distinct from (old.pg_person_id, old.intern_person_id);
  elsif tg_op = 'INSERT' then
    v_changed := new.assigned_person_id is not null;
  else
    v_changed := new.assigned_person_id is distinct from old.assigned_person_id;
  end if;
  if v_changed and not private.has_perm(new.unit_id, 'task.assign') then
    raise exception 'You do not have permission to assign work to people.'
      using errcode = '42501';
  end if;
  return new;
end $$;

create trigger zz_assign_guard before insert or update of assigned_person_id on public.care_tasks
  for each row execute function private.assign_guard();
create trigger zz_assign_guard before insert or update of assigned_person_id on public.investigations
  for each row execute function private.assign_guard();
create trigger zz_assign_guard before insert or update of assigned_person_id on public.orders
  for each row execute function private.assign_guard();
create trigger zz_assign_guard before update of pg_person_id, intern_person_id on public.admissions
  for each row execute function private.assign_guard();
