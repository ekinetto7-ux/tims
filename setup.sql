-- Supabase の SQL Editor に、全部まとめて貼り付けて Run してください

create table profiles (
  id uuid primary key references auth.users on delete cascade,
  username text unique not null,
  display_name text not null,
  memo text,
  role text not null default 'member' check (role in ('member','admin')),
  approved boolean not null default false,
  created_at timestamptz not null default now()
);

create table rooms (
  id bigint generated always as identity primary key,
  name text not null,
  created_at timestamptz not null default now()
);

create table messages (
  id bigint generated always as identity primary key,
  room_id bigint not null references rooms on delete cascade,
  user_id uuid not null references profiles(id),
  body text,
  media_path text,
  media_kind text,
  deleted boolean not null default false,
  created_at timestamptz not null default now()
);

create function is_approved() returns boolean
language sql security definer set search_path = public stable as
$$ select coalesce((select approved from profiles where id = auth.uid()), false) $$;

create function is_admin() returns boolean
language sql security definer set search_path = public stable as
$$ select coalesce((select approved and role = 'admin' from profiles where id = auth.uid()), false) $$;

alter table profiles enable row level security;
alter table rooms enable row level security;
alter table messages enable row level security;

create policy "profiles read" on profiles for select using (id = auth.uid() or is_approved());
create policy "profiles insert own" on profiles for insert
  with check (id = auth.uid() and role = 'member' and approved = false);
create policy "profiles admin update" on profiles for update using (is_admin());
create policy "profiles admin delete" on profiles for delete using (is_admin());

create policy "rooms read" on rooms for select using (is_approved());
create policy "rooms insert" on rooms for insert with check (is_approved());
create policy "rooms admin update" on rooms for update using (is_admin());
create policy "rooms admin delete" on rooms for delete using (is_admin());

create policy "messages read" on messages for select
  using (is_approved() and (not deleted or is_admin()));
create policy "messages insert own" on messages for insert
  with check (is_approved() and user_id = auth.uid() and not deleted);
create policy "messages admin update" on messages for update using (is_admin());

-- 画像・動画の保管庫(非公開)
insert into storage.buckets (id, name, public) values ('media', 'media', false);
create policy "media read" on storage.objects for select
  using (bucket_id = 'media' and is_approved());
create policy "media upload" on storage.objects for insert
  with check (bucket_id = 'media' and is_approved());

-- リアルタイム配信
alter publication supabase_realtime add table messages;
