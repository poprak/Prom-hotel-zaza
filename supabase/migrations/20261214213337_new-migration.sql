-- Schema inferred from index.html and the live PostgREST catalog
-- (project gerrpfdzzcuiaqdksted): tables public.rooms, jobs, users, job_photos.
-- RLS on the live project hides rows from the anon key and rejects anonymous
-- writes. Policies below match the UI: active staff read and file jobs;
-- only role "ผู้จัดการ" edits rooms and deletes photos.
-- Storage bucket "job-photos" is required by the page. The live project
-- returned NoSuchBucket for that name, so a fresh database creates it here.

create extension if not exists pgcrypto with schema extensions;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table public.users (
  id uuid primary key references auth.users (id) on delete cascade,
  full_name text,
  role text not null default 'พนักงาน',
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint users_role_not_blank check (length(trim(role)) > 0)
);

create table public.rooms (
  id uuid primary key default extensions.gen_random_uuid(),
  room_number text not null,
  building text not null,
  floor integer,
  status text not null default 'พร้อมใช้งาน',
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint rooms_room_number_not_blank check (length(trim(room_number)) > 0),
  constraint rooms_building_not_blank check (length(trim(building)) > 0),
  constraint rooms_building_not_reserved check (building <> 'ทั้งหมด'),
  constraint rooms_status_check check (
    status in ('พร้อมใช้งาน', 'ไม่พร้อมใช้งาน', 'กำลังซ่อม', 'รอทำความสะอาด')
  ),
  constraint rooms_building_number_unique unique (building, room_number)
);

create table public.jobs (
  id uuid primary key default extensions.gen_random_uuid(),
  room_id uuid not null references public.rooms (id) on delete cascade,
  job_type text not null,
  title text not null,
  detail text not null default '',
  job_status text not null default 'รอดำเนินการ',
  scheduled_date date not null,
  assignee_name text not null default '',
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  created_by uuid references public.users (id) on delete set null,
  updated_by uuid references public.users (id) on delete set null,
  constraint jobs_title_not_blank check (length(trim(title)) > 0),
  constraint jobs_type_check check (
    job_type in ('ซ่อม', 'ทำความสะอาด', 'ย้ายออก', 'อื่น ๆ / ฉุกเฉิน')
  ),
  constraint jobs_status_check check (
    job_status in (
      'รอดำเนินการ', 'รอตรวจสอบ', 'นัดหมายแล้ว',
      'กำลังดำเนินการ', 'เสร็จสิ้น', 'ยกเลิก'
    )
  )
);

create table public.job_photos (
  id uuid primary key default extensions.gen_random_uuid(),
  job_id uuid not null references public.jobs (id) on delete cascade,
  storage_path text not null unique,
  file_name text,
  content_type text,
  file_size_bytes bigint,
  uploaded_by uuid references public.users (id) on delete set null,
  created_at timestamptz not null default now(),
  constraint job_photos_size_check check (
    file_size_bytes is null or (file_size_bytes >= 0 and file_size_bytes <= 10485760)
  )
);

create index jobs_room_id_idx on public.jobs (room_id);
create index jobs_scheduled_date_idx on public.jobs (scheduled_date);
create index job_photos_job_id_idx on public.job_photos (job_id);
create index rooms_building_floor_idx on public.rooms (building, floor);

-- ---------------------------------------------------------------------------
-- updated_at
-- ---------------------------------------------------------------------------

create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create trigger users_set_updated_at
  before update on public.users
  for each row execute function public.set_updated_at();

create trigger rooms_set_updated_at
  before update on public.rooms
  for each row execute function public.set_updated_at();

create trigger jobs_set_updated_at
  before update on public.jobs
  for each row execute function public.set_updated_at();

-- New auth users get a staff row. Role stays "พนักงาน" until an admin promotes
-- them; do not copy role from signup metadata (public signup is otherwise able
-- to claim "ผู้จัดการ").
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.users (id, full_name, role, is_active)
  values (
    new.id,
    coalesce(
      nullif(new.raw_user_meta_data ->> 'full_name', ''),
      nullif(split_part(coalesce(new.email, ''), '@', 1), ''),
      'พนักงาน'
    ),
    'พนักงาน',
    true
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

revoke all on function public.handle_new_user() from public, anon, authenticated;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------------------------------------------------------------------------
-- Helpers used by RLS. security invoker: the caller can already read their
-- own users row, and the function only checks that row.
-- ---------------------------------------------------------------------------

create or replace function public.is_active_staff()
returns boolean
language sql
stable
security invoker
set search_path = public
as $$
  select exists (
    select 1
    from public.users
    where id = auth.uid()
      and is_active
  );
$$;

create or replace function public.is_manager()
returns boolean
language sql
stable
security invoker
set search_path = public
as $$
  select exists (
    select 1
    from public.users
    where id = auth.uid()
      and is_active
      and role = 'ผู้จัดการ'
  );
$$;

revoke all on function public.is_active_staff() from public, anon;
revoke all on function public.is_manager() from public, anon;
grant execute on function public.is_active_staff() to authenticated;
grant execute on function public.is_manager() to authenticated;

-- ---------------------------------------------------------------------------
-- Privileges and RLS
-- ---------------------------------------------------------------------------

revoke all on table public.users from public, anon;
revoke all on table public.rooms from public, anon;
revoke all on table public.jobs from public, anon;
revoke all on table public.job_photos from public, anon;

grant select on table public.users to authenticated;
grant select, insert, update, delete on table public.rooms to authenticated;
grant select, insert on table public.jobs to authenticated;
grant update (job_status, updated_by, completed_at) on table public.jobs to authenticated;
grant select, insert, delete on table public.job_photos to authenticated;

alter table public.users enable row level security;
alter table public.rooms enable row level security;
alter table public.jobs enable row level security;
alter table public.job_photos enable row level security;

create policy users_select_own
  on public.users
  for select
  to authenticated
  using (id = auth.uid());

create policy rooms_select_staff
  on public.rooms
  for select
  to authenticated
  using (public.is_active_staff());

create policy rooms_insert_manager
  on public.rooms
  for insert
  to authenticated
  with check (public.is_manager());

create policy rooms_update_manager
  on public.rooms
  for update
  to authenticated
  using (public.is_manager())
  with check (public.is_manager());

create policy rooms_delete_manager
  on public.rooms
  for delete
  to authenticated
  using (public.is_manager());

create policy jobs_select_staff
  on public.jobs
  for select
  to authenticated
  using (public.is_active_staff());

create policy jobs_insert_staff
  on public.jobs
  for insert
  to authenticated
  with check (
    public.is_active_staff()
    and created_by = auth.uid()
    and job_status = 'รอดำเนินการ'
  );

create policy jobs_update_staff
  on public.jobs
  for update
  to authenticated
  using (public.is_active_staff())
  with check (public.is_active_staff());

create policy job_photos_select_staff
  on public.job_photos
  for select
  to authenticated
  using (public.is_active_staff());

create policy job_photos_insert_staff
  on public.job_photos
  for insert
  to authenticated
  with check (
    public.is_active_staff()
    and uploaded_by = auth.uid()
  );

create policy job_photos_delete_manager
  on public.job_photos
  for delete
  to authenticated
  using (public.is_manager());

-- ---------------------------------------------------------------------------
-- Private bucket used by storage.from("job-photos")
-- ---------------------------------------------------------------------------

alter table storage.objects enable row level security;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'job-photos',
  'job-photos',
  false,
  10485760,
  array['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']
);

create policy job_photos_storage_read
  on storage.objects
  for select
  to authenticated
  using (bucket_id = 'job-photos' and public.is_active_staff());

create policy job_photos_storage_insert
  on storage.objects
  for insert
  to authenticated
  with check (bucket_id = 'job-photos' and public.is_active_staff());

create policy job_photos_storage_delete
  on storage.objects
  for delete
  to authenticated
  using (bucket_id = 'job-photos' and public.is_manager());
