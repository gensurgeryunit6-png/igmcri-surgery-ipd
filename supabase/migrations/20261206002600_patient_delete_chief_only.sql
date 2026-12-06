-- Surgery Unit OS · 0026 Only the Unit Chief can remove (archive) patient records.
-- Reverses the intern grant in 0025 and takes it from faculty too, as the user asked.
-- Rollback: insert into public.role_permissions (role_code, permission_code)
--             values ('faculty','patient.archive'), ('intern','patient.archive');
delete from public.role_permissions
 where permission_code = 'patient.archive' and role_code <> 'unit_chief';
insert into public.role_permissions (role_code, permission_code)
values ('unit_chief', 'patient.archive') on conflict do nothing;
