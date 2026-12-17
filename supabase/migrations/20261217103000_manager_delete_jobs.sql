-- The room drawer deletes a room's jobs before deleting the room.
-- Photo rows follow jobs or the room through ON DELETE CASCADE.
-- Storage objects are removed by the client, not by this policy.

grant delete on table public.jobs to authenticated;

create policy jobs_delete_manager
  on public.jobs
  for delete
  to authenticated
  using (public.is_manager());
