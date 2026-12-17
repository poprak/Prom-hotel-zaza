-- Preventive maintenance for the hotel app.
-- Depends on the earlier migration (users, is_active_staff, is_manager, set_updated_at).
-- Run once in the Supabase SQL editor or with `supabase db push`.
-- No new environment variables. The static site keeps using the same publishable key.
--
-- Anonymous visitors can only call pm_public_lookup / pm_public_report with an
-- asset's unguessable public_token (the value printed in the QR code).
-- They cannot list assets or read technician notes.
--
-- Notifications are a queue only. The page stores a channel name and a
-- destination label (email or LINE group name). It does not store tokens.

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table public.pm_assets (
  id uuid primary key default extensions.gen_random_uuid(),
  name text not null,
  building text not null,
  floor integer,
  location_detail text not null default '',
  category text not null default 'ทั่วไป',
  notes text not null default '',
  photo_path text,
  public_token uuid not null unique default extensions.gen_random_uuid(),
  is_sample boolean not null default false,
  created_by uuid references public.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint pm_assets_name_not_blank check (length(trim(name)) > 0),
  constraint pm_assets_building_not_blank check (length(trim(building)) > 0),
  constraint pm_assets_category_not_blank check (length(trim(category)) > 0)
);

create table public.pm_plans (
  id uuid primary key default extensions.gen_random_uuid(),
  asset_id uuid not null references public.pm_assets (id) on delete cascade,
  task_name text not null,
  checklist jsonb not null default '[]'::jsonb,
  frequency text not null,
  interval_days integer,
  next_due_date date not null,
  active boolean not null default true,
  is_sample boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint pm_plans_task_not_blank check (length(trim(task_name)) > 0),
  constraint pm_plans_checklist_array check (jsonb_typeof(checklist) = 'array'),
  constraint pm_plans_frequency_check check (
    frequency in ('daily', 'weekly', 'monthly', 'quarterly', 'yearly', 'days')
  ),
  constraint pm_plans_interval_check check (
    (frequency = 'days' and interval_days between 1 and 3650)
    or (frequency <> 'days' and interval_days is null)
  )
);

create table public.pm_work_orders (
  id uuid primary key default extensions.gen_random_uuid(),
  asset_id uuid not null references public.pm_assets (id) on delete cascade,
  plan_id uuid references public.pm_plans (id) on delete set null,
  kind text not null,
  title text not null,
  checklist jsonb not null default '[]'::jsonb,
  status text not null default 'รอดำเนินการ',
  due_date date,
  notes text not null default '',
  reporter_name text not null default '',
  reporter_contact text not null default '',
  completed_at timestamptz,
  completed_by uuid references public.users (id) on delete set null,
  is_sample boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint pm_orders_kind_check check (kind in ('pm', 'repair')),
  constraint pm_orders_title_not_blank check (length(trim(title)) > 0),
  constraint pm_orders_checklist_array check (jsonb_typeof(checklist) = 'array'),
  constraint pm_orders_status_check check (
    status in ('รอดำเนินการ', 'กำลังดำเนินการ', 'เสร็จสิ้น', 'ยกเลิก')
  )
);

create table public.pm_photos (
  id uuid primary key default extensions.gen_random_uuid(),
  work_order_id uuid not null references public.pm_work_orders (id) on delete cascade,
  storage_path text not null unique,
  file_name text,
  content_type text,
  file_size_bytes bigint,
  uploaded_by uuid references public.users (id) on delete set null,
  created_at timestamptz not null default now(),
  constraint pm_photos_size_check check (
    file_size_bytes is null or (file_size_bytes >= 0 and file_size_bytes <= 10485760)
  )
);

create table public.pm_notification_settings (
  id smallint primary key default 1,
  enabled boolean not null default false,
  channel text not null default 'none',
  destination text not null default '',
  note text not null default '',
  updated_at timestamptz not null default now(),
  constraint pm_notification_settings_singleton check (id = 1),
  constraint pm_notification_channel_check check (
    channel in ('none', 'line_notify', 'line_messaging', 'email')
  )
);

create table public.pm_notification_outbox (
  id uuid primary key default extensions.gen_random_uuid(),
  work_order_id uuid references public.pm_work_orders (id) on delete set null,
  event text not null,
  channel text not null,
  destination text not null default '',
  summary text not null default '',
  status text not null default 'pending',
  created_at timestamptz not null default now(),
  constraint pm_outbox_event_check check (
    event in ('pm_due', 'completed', 'repair_request', 'cancelled', 'test')
  ),
  constraint pm_outbox_channel_check check (
    channel in ('none', 'line_notify', 'line_messaging', 'email')
  ),
  constraint pm_outbox_status_check check (status in ('pending', 'skipped'))
);

create index pm_plans_asset_idx on public.pm_plans (asset_id);
create index pm_plans_due_idx on public.pm_plans (next_due_date);
create index pm_orders_asset_idx on public.pm_work_orders (asset_id);
create index pm_orders_due_idx on public.pm_work_orders (due_date);
create index pm_orders_plan_idx on public.pm_work_orders (plan_id);
create index pm_photos_order_idx on public.pm_photos (work_order_id);
create index pm_outbox_created_idx on public.pm_notification_outbox (created_at desc);

-- One open preventive-maintenance order per plan. A second insert from two
-- people opening the page at once fails with unique_violation (23505).
create unique index pm_orders_one_open_pm
  on public.pm_work_orders (plan_id)
  where plan_id is not null
    and kind = 'pm'
    and status in ('รอดำเนินการ', 'กำลังดำเนินการ');

-- ---------------------------------------------------------------------------
-- updated_at
-- ---------------------------------------------------------------------------

create trigger pm_assets_set_updated_at
  before update on public.pm_assets
  for each row execute function public.set_updated_at();

create trigger pm_plans_set_updated_at
  before update on public.pm_plans
  for each row execute function public.set_updated_at();

create trigger pm_orders_set_updated_at
  before update on public.pm_work_orders
  for each row execute function public.set_updated_at();

create trigger pm_settings_set_updated_at
  before update on public.pm_notification_settings
  for each row execute function public.set_updated_at();

-- Hotel dates follow Asia/Bangkok, not the database session time zone (often UTC).
create or replace function public.pm_today()
returns date
language sql
stable
set search_path = public
as $$
  select (timezone('Asia/Bangkok', now()))::date;
$$;

-- ---------------------------------------------------------------------------
-- Schedule math. Keep in step with nextDue() in pm-logic.js:
--   daily +1 day, weekly +7, monthly +1 calendar month (clamp end of month),
--   quarterly +3 months, yearly +12 months, days + N.
-- Completion bases the next date on the completion day.
-- Cancelling an overdue plan jumps forward until the next date is in the future.
-- ---------------------------------------------------------------------------

create or replace function public.pm_next_due(
  from_date date,
  frequency text,
  interval_days integer
)
returns date
language plpgsql
immutable
set search_path = public
as $$
declare
  n integer;
begin
  if from_date is null then
    return null;
  end if;
  case frequency
    when 'daily' then return from_date + 1;
    when 'weekly' then return from_date + 7;
    when 'monthly' then return (from_date + interval '1 month')::date;
    when 'quarterly' then return (from_date + interval '3 months')::date;
    when 'yearly' then return (from_date + interval '1 year')::date;
    when 'days' then
      n := coalesce(interval_days, 0);
      if n < 1 then
        raise exception 'interval_days must be >= 1' using errcode = '23514';
      end if;
      return from_date + n;
    else
      raise exception 'unknown frequency' using errcode = '23514';
  end case;
end;
$$;

create or replace function public.pm_enqueue(
  p_event text,
  p_order_id uuid,
  p_summary text
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  cfg public.pm_notification_settings%rowtype;
begin
  select * into cfg from public.pm_notification_settings where id = 1;
  if not found or not cfg.enabled or cfg.channel = 'none' then
    return;
  end if;
  insert into public.pm_notification_outbox (
    work_order_id, event, channel, destination, summary, status
  ) values (
    p_order_id,
    p_event,
    cfg.channel,
    left(cfg.destination, 200),
    left(coalesce(p_summary, ''), 500),
    'pending'
  );
end;
$$;

create or replace function public.pm_work_order_side_effects()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  freq text;
  n integer;
  nxt date;
  guard integer := 0;
begin
  if tg_op = 'UPDATE'
     and new.status = 'เสร็จสิ้น'
     and old.status in ('รอดำเนินการ', 'กำลังดำเนินการ')
     and new.kind = 'pm'
     and new.plan_id is not null then
    select frequency, interval_days into freq, n
    from public.pm_plans
    where id = new.plan_id
    for update;
    if found then
      nxt := public.pm_next_due(public.pm_today(), freq, n);
      update public.pm_plans
      set next_due_date = nxt
      where id = new.plan_id;
    end if;
    perform public.pm_enqueue('completed', new.id, new.title);
  elsif tg_op = 'UPDATE'
     and new.status = 'ยกเลิก'
     and old.status in ('รอดำเนินการ', 'กำลังดำเนินการ')
     and new.kind = 'pm'
     and new.plan_id is not null then
    select frequency, interval_days, next_due_date into freq, n, nxt
    from public.pm_plans
    where id = new.plan_id
    for update;
    if found and nxt is not null and nxt <= public.pm_today() then
      while nxt <= public.pm_today() loop
        nxt := public.pm_next_due(nxt, freq, n);
        guard := guard + 1;
        exit when guard > 4000;
      end loop;
      update public.pm_plans
      set next_due_date = nxt
      where id = new.plan_id;
    end if;
    perform public.pm_enqueue('cancelled', new.id, new.title);
  elsif tg_op = 'INSERT' and new.kind = 'repair' then
    perform public.pm_enqueue('repair_request', new.id, new.title);
  elsif tg_op = 'INSERT' and new.kind = 'pm' and new.status = 'รอดำเนินการ' then
    perform public.pm_enqueue('pm_due', new.id, new.title);
  end if;
  return new;
end;
$$;

create trigger pm_work_orders_side_effects
  after insert or update of status on public.pm_work_orders
  for each row execute function public.pm_work_order_side_effects();

-- Public QR page. token is the asset public_token, not the asset id.
create or replace function public.pm_public_lookup(token uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  asset public.pm_assets%rowtype;
begin
  select * into asset from public.pm_assets where public_token = token;
  if not found then
    return jsonb_build_object('found', false);
  end if;
  return jsonb_build_object(
    'found', true,
    'name', asset.name,
    'building', asset.building,
    'floor', asset.floor,
    'location_detail', asset.location_detail,
    'category', asset.category,
    'is_sample', asset.is_sample,
    'history', coalesce((
      select jsonb_agg(jsonb_build_object(
        'title', row_data.title,
        'kind', row_data.kind,
        'status', row_data.status,
        'due_date', row_data.due_date,
        'completed_at', row_data.completed_at,
        'created_at', row_data.created_at
      ) order by row_data.created_at desc)
      from (
        select title, kind, status, due_date, completed_at, created_at
        from public.pm_work_orders
        where asset_id = asset.id
        order by created_at desc
        limit 15
      ) row_data
    ), '[]'::jsonb)
  );
end;
$$;

create or replace function public.pm_public_report(
  token uuid,
  reporter_name text,
  reporter_contact text,
  detail text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  asset public.pm_assets%rowtype;
  clean_name text;
  clean_contact text;
  clean_detail text;
  open_repairs integer;
  new_id uuid;
begin
  -- Lock this asset so concurrent QR reports queue up. The cap below then
  -- sees rows the previous caller already inserted, instead of all of them
  -- passing the count and each enqueueing a repair notice.
  select * into asset from public.pm_assets where public_token = token for update;
  if not found then
    raise exception 'ไม่พบอุปกรณ์จาก QR นี้' using errcode = 'P0001';
  end if;
  clean_name := left(trim(coalesce(reporter_name, '')), 80);
  clean_contact := left(trim(coalesce(reporter_contact, '')), 40);
  clean_detail := left(trim(coalesce(detail, '')), 2000);
  if length(clean_name) < 1 then
    raise exception 'กรุณากรอกชื่อผู้แจ้ง' using errcode = 'P0001';
  end if;
  if length(clean_detail) < 3 then
    raise exception 'กรุณาระบุอาการอย่างน้อย 3 ตัวอักษร' using errcode = 'P0001';
  end if;
  select count(*) into open_repairs
  from public.pm_work_orders
  where asset_id = asset.id
    and kind = 'repair'
    and status in ('รอดำเนินการ', 'กำลังดำเนินการ')
    and created_at > now() - interval '1 day';
  if open_repairs >= 8 then
    raise exception 'มีคำแจ้งซ่อมของอุปกรณ์นี้ค้างอยู่หลายรายการแล้ว กรุณาติดต่อแผนกช่าง'
      using errcode = 'P0001';
  end if;
  insert into public.pm_work_orders (
    asset_id, plan_id, kind, title, checklist, status, due_date,
    notes, reporter_name, reporter_contact, is_sample
  ) values (
    asset.id,
    null,
    'repair',
    left(regexp_replace(clean_detail, '\s+', ' ', 'g'), 80),
    '[]'::jsonb,
    'รอดำเนินการ',
    public.pm_today(),
    clean_detail,
    clean_name,
    clean_contact,
    asset.is_sample
  )
  returning id into new_id;
  return jsonb_build_object('ok', true, 'id', new_id);
end;
$$;

-- Manager-only button on the notification screen. Writes a queue row.
-- Does not call LINE or send email, and does not read any secret.
create or replace function public.pm_notification_ping()
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  new_id uuid;
  cfg public.pm_notification_settings%rowtype;
begin
  if not public.is_manager() then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  select * into cfg from public.pm_notification_settings where id = 1;
  if not found then
    raise exception 'ยังไม่มีแถวตั้งค่าแจ้งเตือน' using errcode = 'P0001';
  end if;
  insert into public.pm_notification_outbox (
    event, channel, destination, summary, status
  ) values (
    'test',
    cfg.channel,
    left(cfg.destination, 200),
    'ทดสอบคิวแจ้งเตือนจากหน้าตั้งค่า',
    'pending'
  )
  returning id into new_id;
  return new_id;
end;
$$;

revoke all on function public.pm_today() from public, anon, authenticated;
revoke all on function public.pm_next_due(date, text, integer) from public, anon, authenticated;
revoke all on function public.pm_enqueue(text, uuid, text) from public, anon, authenticated;
revoke all on function public.pm_work_order_side_effects() from public, anon, authenticated;
revoke all on function public.pm_public_lookup(uuid) from public, anon, authenticated;
revoke all on function public.pm_public_report(uuid, text, text, text) from public, anon, authenticated;
revoke all on function public.pm_notification_ping() from public, anon, authenticated;

grant execute on function public.pm_today() to authenticated;
grant execute on function public.pm_public_lookup(uuid) to anon, authenticated;
grant execute on function public.pm_public_report(uuid, text, text, text) to anon, authenticated;
grant execute on function public.pm_notification_ping() to authenticated;

-- ---------------------------------------------------------------------------
-- Privileges and RLS
-- ---------------------------------------------------------------------------

revoke all on table public.pm_assets from public, anon;
revoke all on table public.pm_plans from public, anon;
revoke all on table public.pm_work_orders from public, anon;
revoke all on table public.pm_photos from public, anon;
revoke all on table public.pm_notification_settings from public, anon;
revoke all on table public.pm_notification_outbox from public, anon;

grant select, insert, update, delete on table public.pm_assets to authenticated;
grant select, insert, update, delete on table public.pm_plans to authenticated;
grant select, insert on table public.pm_work_orders to authenticated;
grant update (
  checklist, status, notes, completed_at, completed_by
) on table public.pm_work_orders to authenticated;
grant select, insert, delete on table public.pm_photos to authenticated;
grant select, update on table public.pm_notification_settings to authenticated;
grant select on table public.pm_notification_outbox to authenticated;

alter table public.pm_assets enable row level security;
alter table public.pm_plans enable row level security;
alter table public.pm_work_orders enable row level security;
alter table public.pm_photos enable row level security;
alter table public.pm_notification_settings enable row level security;
alter table public.pm_notification_outbox enable row level security;

create policy pm_assets_select_staff
  on public.pm_assets
  for select
  to authenticated
  using (public.is_active_staff());

create policy pm_assets_write_manager
  on public.pm_assets
  for all
  to authenticated
  using (public.is_manager())
  with check (public.is_manager());

create policy pm_plans_select_staff
  on public.pm_plans
  for select
  to authenticated
  using (public.is_active_staff());

create policy pm_plans_write_manager
  on public.pm_plans
  for all
  to authenticated
  using (public.is_manager())
  with check (public.is_manager());

create policy pm_orders_select_staff
  on public.pm_work_orders
  for select
  to authenticated
  using (public.is_active_staff());

create policy pm_orders_insert_staff
  on public.pm_work_orders
  for insert
  to authenticated
  with check (
    public.is_active_staff()
    and kind = 'pm'
    and status = 'รอดำเนินการ'
    and exists (
      select 1
      from public.pm_plans as plan
      where plan.id = pm_work_orders.plan_id
        and plan.asset_id = pm_work_orders.asset_id
        and plan.active
        and plan.next_due_date = pm_work_orders.due_date
        and plan.next_due_date <= public.pm_today()
    )
  );

create policy pm_orders_update_staff
  on public.pm_work_orders
  for update
  to authenticated
  using (
    public.is_active_staff()
    and status in ('รอดำเนินการ', 'กำลังดำเนินการ')
  )
  with check (
    public.is_active_staff()
    and (status <> 'เสร็จสิ้น' or completed_by = auth.uid())
    and (status <> 'ยกเลิก' or public.is_manager())
  );

create policy pm_photos_select_staff
  on public.pm_photos
  for select
  to authenticated
  using (public.is_active_staff());

create policy pm_photos_insert_staff
  on public.pm_photos
  for insert
  to authenticated
  with check (
    public.is_active_staff()
    and uploaded_by = auth.uid()
  );

create policy pm_photos_delete_manager
  on public.pm_photos
  for delete
  to authenticated
  using (public.is_manager());

create policy pm_settings_select_staff
  on public.pm_notification_settings
  for select
  to authenticated
  using (public.is_active_staff());

create policy pm_settings_update_manager
  on public.pm_notification_settings
  for update
  to authenticated
  using (public.is_manager())
  with check (public.is_manager());

create policy pm_outbox_select_staff
  on public.pm_notification_outbox
  for select
  to authenticated
  using (public.is_active_staff());

-- ---------------------------------------------------------------------------
-- Private bucket pm-photos (asset pictures and work-order pictures)
-- ---------------------------------------------------------------------------

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'pm-photos',
  'pm-photos',
  false,
  10485760,
  array['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']
)
on conflict (id) do nothing;

create policy pm_photos_storage_read
  on storage.objects
  for select
  to authenticated
  using (bucket_id = 'pm-photos' and public.is_active_staff());

create policy pm_photos_storage_insert
  on storage.objects
  for insert
  to authenticated
  with check (bucket_id = 'pm-photos' and public.is_active_staff());

create policy pm_photos_storage_delete
  on storage.objects
  for delete
  to authenticated
  using (bucket_id = 'pm-photos' and public.is_manager());

-- ---------------------------------------------------------------------------
-- Sample hotel tasks. Marked is_sample so the screen can delete them in one tap.
-- Dates are relative to the day the migration runs, so the dashboard shows
-- overdue, due today, and upcoming on the first visit.
-- ---------------------------------------------------------------------------

insert into public.pm_notification_settings (id, enabled, channel, destination, note)
values (
  1,
  false,
  'none',
  '',
  'ยังไม่ส่งข้อความจริง เปิดคิวแล้วเลือกช่องทางได้โดยไม่ต้องใส่โทเคน'
)
on conflict (id) do nothing;

insert into public.pm_assets (
  id, name, building, floor, location_detail, category, notes, public_token, is_sample
) values
  (
    'a1111111-1111-4111-8111-111111111111',
    'แผ่นกรองแอร์โถงชั้น 2',
    'อาคาร A',
    2,
    'โถงต้อนรับ',
    'ปรับอากาศ',
    'ข้อมูลตัวอย่าง — ลบได้จากปุ่ม «ลบข้อมูลตัวอย่าง» ในหน้าบำรุงรักษา',
    'a1111111-1111-4111-8111-1111111111aa',
    true
  ),
  (
    'a2222222-2222-4222-8222-222222222222',
    'ถังดับเพลิงทางหนีไฟชั้น 1',
    'อาคาร A',
    1,
    'ทางหนีไฟฝั่งตะวันออก',
    'ความปลอดภัย',
    'ข้อมูลตัวอย่าง — ลบได้จากปุ่ม «ลบข้อมูลตัวอย่าง» ในหน้าบำรุงรักษา',
    'a2222222-2222-4222-8222-2222222222bb',
    true
  ),
  (
    'a3333333-3333-4333-8333-333333333333',
    'เครื่องกำเนิดไฟฟ้า',
    'อาคารบริการ',
    1,
    'ห้องเครื่อง',
    'ไฟฟ้า',
    'ข้อมูลตัวอย่าง — ลบได้จากปุ่ม «ลบข้อมูลตัวอย่าง» ในหน้าบำรุงรักษา',
    'a3333333-3333-4333-8333-3333333333cc',
    true
  ),
  (
    'a4444444-4444-4444-8444-444444444444',
    'ปั๊มสระว่ายน้ำ',
    'สระว่ายน้ำ',
    1,
    'ห้องปั๊ม',
    'สระว่ายน้ำ',
    'ข้อมูลตัวอย่าง — ลบได้จากปุ่ม «ลบข้อมูลตัวอย่าง» ในหน้าบำรุงรักษา',
    'a4444444-4444-4444-8444-4444444444dd',
    true
  )
on conflict (id) do nothing;

insert into public.pm_plans (
  id, asset_id, task_name, checklist, frequency, interval_days, next_due_date, active, is_sample
) values
  (
    'b1111111-1111-4111-8111-111111111111',
    'a1111111-1111-4111-8111-111111111111',
    'ล้างแผ่นกรองแอร์',
    '["ปิดเครื่องและปลดเบรกเกอร์","ถอดแผ่นกรอง","ล้างและผึ่งให้แห้ง","ใส่กลับและเปิดทดสอบลม"]'::jsonb,
    'weekly',
    null,
    public.pm_today(),
    true,
    true
  ),
  (
    'b2222222-2222-4222-8222-222222222222',
    'a2222222-2222-4222-8222-222222222222',
    'ตรวจถังดับเพลิง',
    '["เข็มความดันอยู่ในโซนเขียว","ซีลและสลักไม่ชำรุด","ป้ายและทางเข้าไม่ถูกบัง"]'::jsonb,
    'monthly',
    null,
    public.pm_today() - 1,
    true,
    true
  ),
  (
    'b3333333-3333-4333-8333-333333333333',
    'a3333333-3333-4333-8333-333333333333',
    'ทดสอบเครื่องปั่นไฟ',
    '["ตรวจระดับน้ำมันและน้ำ","สตาร์ททดสอบ 10 นาที","บันทึกแรงดัน","ปิดเครื่องและตรวจการรั่ว"]'::jsonb,
    'quarterly',
    null,
    public.pm_today() + 12,
    true,
    true
  ),
  (
    'b4444444-4444-4444-8444-444444444444',
    'a4444444-4444-4444-8444-444444444444',
    'บำรุงปั๊มสระ',
    '["ตรวจตะแกรงดักผม","ฟังเสียงลูกปืน","ตรวจแรงดันเกจ","เช็ดคราบและตรวจรั่ว"]'::jsonb,
    'days',
    30,
    public.pm_today() + 3,
    true,
    true
  )
on conflict (id) do nothing;

insert into public.pm_work_orders (
  id, asset_id, plan_id, kind, title, checklist, status, due_date, notes,
  is_sample, completed_at
) values
  (
    'c2222222-2222-4222-8222-222222222222',
    'a2222222-2222-4222-8222-222222222222',
    'b2222222-2222-4222-8222-222222222222',
    'pm',
    'ตรวจถังดับเพลิง',
    '[{"label":"เข็มความดันอยู่ในโซนเขียว","done":false},{"label":"ซีลและสลักไม่ชำรุด","done":false},{"label":"ป้ายและทางเข้าไม่ถูกบัง","done":false}]'::jsonb,
    'รอดำเนินการ',
    public.pm_today() - 1,
    '',
    true,
    null
  ),
  (
    'c1111111-1111-4111-8111-111111111111',
    'a1111111-1111-4111-8111-111111111111',
    'b1111111-1111-4111-8111-111111111111',
    'pm',
    'ล้างแผ่นกรองแอร์',
    '[{"label":"ปิดเครื่องและปลดเบรกเกอร์","done":true},{"label":"ถอดแผ่นกรอง","done":true},{"label":"ล้างและผึ่งให้แห้ง","done":true},{"label":"ใส่กลับและเปิดทดสอบลม","done":true}]'::jsonb,
    'เสร็จสิ้น',
    greatest(date_trunc('month', public.pm_today())::date, (public.pm_today() - 7)),
    'ข้อมูลตัวอย่างของงานที่ปิดแล้ว',
    true,
    (greatest(date_trunc('month', public.pm_today())::date, (public.pm_today() - 7))::timestamp + time '09:00') at time zone 'Asia/Bangkok'
  )
on conflict (id) do nothing;
