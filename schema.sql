-- Flatmate Hub: shared-household schema for Supabase PostgreSQL
-- Run the entire file once in Supabase Dashboard → SQL Editor → New query.
-- All application tables have RLS enabled. Do not add a service-role key to the website.

create extension if not exists pgcrypto;

create table if not exists public.households (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(trim(name)) between 1 and 60),
  invite_code text not null unique default upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 16)),
  created_by uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

create table if not exists public.household_members (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  display_name text not null check (char_length(trim(display_name)) between 1 and 50),
  role text not null default 'member' check (role in ('admin', 'member')),
  joined_at timestamptz not null default now(),
  unique (household_id, user_id),
  unique (user_id) -- this starter app intentionally supports one household per account
);

create table if not exists public.chores (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  title text not null check (char_length(trim(title)) between 1 and 100),
  assignee_id uuid references auth.users(id) on delete set null,
  due_date date,
  frequency text not null default 'Once' check (frequency in ('Once', 'Daily', 'Weekly', 'Fortnightly', 'Monthly')),
  is_done boolean not null default false,
  completed_at timestamptz,
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now()
);

create table if not exists public.cleaning_tasks (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  title text not null check (char_length(trim(title)) between 1 and 100),
  assignee_id uuid references auth.users(id) on delete set null,
  due_date date,
  frequency text not null default 'Weekly' check (frequency in ('Once', 'Daily', 'Weekly', 'Fortnightly', 'Monthly')),
  icon text not null default '🧹',
  is_done boolean not null default false,
  completed_at timestamptz,
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now()
);

create table if not exists public.groceries (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  name text not null check (char_length(trim(name)) between 1 and 100),
  quantity text,
  category text not null default 'Other' check (category in ('Fresh', 'Pantry', 'Household', 'Other')),
  added_by uuid references auth.users(id) on delete set null,
  is_bought boolean not null default false,
  bought_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);

create table if not exists public.expenses (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  description text not null check (char_length(trim(description)) between 1 and 100),
  amount numeric(12,2) not null check (amount > 0),
  paid_by uuid references auth.users(id) on delete set null,
  category text not null default 'Other' check (category in ('Groceries', 'Utilities', 'Cleaning', 'Household', 'Other')),
  expense_date date not null default current_date,
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now()
);

create table if not exists public.contributions (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  member_id uuid not null references auth.users(id) on delete cascade,
  amount numeric(12,2) not null check (amount > 0),
  contribution_date date not null default current_date,
  note text,
  recorded_by uuid not null references auth.users(id),
  created_at timestamptz not null default now()
);

create table if not exists public.notifications (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null,
  message text not null,
  kind text not null default 'general',
  related_id uuid,
  is_read boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists household_members_user_idx on public.household_members(user_id);
create index if not exists chores_household_due_idx on public.chores(household_id, due_date);
create index if not exists cleaning_household_due_idx on public.cleaning_tasks(household_id, due_date);
create index if not exists groceries_household_created_idx on public.groceries(household_id, created_at desc);
create index if not exists expenses_household_date_idx on public.expenses(household_id, expense_date desc);
create index if not exists contributions_household_date_idx on public.contributions(household_id, contribution_date desc);
create index if not exists notifications_user_created_idx on public.notifications(user_id, created_at desc);

-- Helper functions are SECURITY DEFINER to avoid recursive RLS checks against household_members.
create or replace function public.is_household_member(p_household_id uuid)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.household_members hm
    where hm.household_id = p_household_id and hm.user_id = (select auth.uid())
  );
$$;

create or replace function public.is_household_admin(p_household_id uuid)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.household_members hm
    where hm.household_id = p_household_id
      and hm.user_id = (select auth.uid())
      and hm.role = 'admin'
  );
$$;

create or replace function public.is_user_in_household(p_household_id uuid, p_user_id uuid)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.household_members hm
    where hm.household_id = p_household_id and hm.user_id = p_user_id
  );
$$;

revoke all on function public.is_household_member(uuid) from public;
revoke all on function public.is_household_admin(uuid) from public;
revoke all on function public.is_user_in_household(uuid, uuid) from public;
grant execute on function public.is_household_member(uuid) to authenticated;
grant execute on function public.is_household_admin(uuid) to authenticated;
grant execute on function public.is_user_in_household(uuid, uuid) to authenticated;

-- Household creation and joining are transactional RPCs; members cannot self-insert membership rows.
create or replace function public.create_household(p_name text, p_display_name text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_household_id uuid;
begin
  if (select auth.uid()) is null then raise exception 'You must be signed in.'; end if;
  if exists (select 1 from public.household_members hm where hm.user_id = (select auth.uid())) then
    raise exception 'Your account already belongs to a household.';
  end if;
  if p_name is null or char_length(trim(p_name)) not between 1 and 60 then raise exception 'Enter a household name of 1 to 60 characters.'; end if;
  if p_display_name is null or char_length(trim(p_display_name)) not between 1 and 50 then raise exception 'Enter a display name of 1 to 50 characters.'; end if;
  insert into public.households(name, created_by) values (trim(p_name), (select auth.uid())) returning id into v_household_id;
  insert into public.household_members(household_id, user_id, display_name, role)
    values (v_household_id, (select auth.uid()), trim(p_display_name), 'admin');
  return v_household_id;
end;
$$;

create or replace function public.join_household(p_invite_code text, p_display_name text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_household_id uuid;
begin
  if (select auth.uid()) is null then raise exception 'You must be signed in.'; end if;
  if exists (select 1 from public.household_members hm where hm.user_id = (select auth.uid())) then
    raise exception 'Your account already belongs to a household.';
  end if;
  if p_display_name is null or char_length(trim(p_display_name)) not between 1 and 50 then raise exception 'Enter a display name of 1 to 50 characters.'; end if;
  select h.id into v_household_id from public.households h where h.invite_code = upper(trim(p_invite_code));
  if v_household_id is null then raise exception 'That invite code was not found. Check it with your flatmate.'; end if;
  insert into public.household_members(household_id, user_id, display_name, role)
    values (v_household_id, (select auth.uid()), trim(p_display_name), 'member');
  return v_household_id;
end;
$$;

revoke all on function public.create_household(text, text) from public;
revoke all on function public.join_household(text, text) from public;
grant execute on function public.create_household(text, text) to authenticated;
grant execute on function public.join_household(text, text) to authenticated;

-- Assignment notifications are inserted by the database, so every household member sees them.
create or replace function public.notify_task_assignment()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_changed boolean := false;
begin
  if tg_op = 'INSERT' then
    v_changed := true;
  else
    v_changed := old.assignee_id is distinct from new.assignee_id;
  end if;
  if v_changed
     and new.assignee_id is not null
     and new.assignee_id is distinct from coalesce((select auth.uid()), new.created_by) then
    insert into public.notifications(household_id, user_id, title, message, kind, related_id)
    values (
      new.household_id,
      new.assignee_id,
      'A task was assigned to you',
      'You have been assigned: ' || new.title,
      'assignment',
      new.id
    );
  end if;
  return new;
end;
$$;

 drop trigger if exists chores_assignment_notification on public.chores;
create trigger chores_assignment_notification
  after insert or update of assignee_id on public.chores
  for each row execute function public.notify_task_assignment();

drop trigger if exists cleaning_assignment_notification on public.cleaning_tasks;
create trigger cleaning_assignment_notification
  after insert or update of assignee_id on public.cleaning_tasks
  for each row execute function public.notify_task_assignment();

-- Enable RLS on every public application table.
alter table public.households enable row level security;
alter table public.household_members enable row level security;
alter table public.chores enable row level security;
alter table public.cleaning_tasks enable row level security;
alter table public.groceries enable row level security;
alter table public.expenses enable row level security;
alter table public.contributions enable row level security;
alter table public.notifications enable row level security;

-- Remove old policies if this setup file is being re-run.
drop policy if exists "members can read their household" on public.households;
drop policy if exists "admins can update household" on public.households;
drop policy if exists "members can read membership" on public.household_members;
drop policy if exists "members can update own display name" on public.household_members;
drop policy if exists "members can read chores" on public.chores;
drop policy if exists "members can create chores" on public.chores;
drop policy if exists "members can update chores" on public.chores;
drop policy if exists "members can delete chores" on public.chores;
drop policy if exists "members can read cleaning" on public.cleaning_tasks;
drop policy if exists "members can create cleaning" on public.cleaning_tasks;
drop policy if exists "members can update cleaning" on public.cleaning_tasks;
drop policy if exists "members can delete cleaning" on public.cleaning_tasks;
drop policy if exists "members can read groceries" on public.groceries;
drop policy if exists "members can create groceries" on public.groceries;
drop policy if exists "members can update groceries" on public.groceries;
drop policy if exists "members can delete groceries" on public.groceries;
drop policy if exists "members can read expenses" on public.expenses;
drop policy if exists "members can create expenses" on public.expenses;
drop policy if exists "members can update expenses" on public.expenses;
drop policy if exists "members can delete expenses" on public.expenses;
drop policy if exists "members can read contributions" on public.contributions;
drop policy if exists "members can create contributions" on public.contributions;
drop policy if exists "members can update contributions" on public.contributions;
drop policy if exists "members can delete contributions" on public.contributions;
drop policy if exists "users can read their notifications" on public.notifications;
drop policy if exists "users can update their notifications" on public.notifications;

create policy "members can read their household" on public.households
for select to authenticated using ((select public.is_household_member(id)));
create policy "admins can update household" on public.households
for update to authenticated using ((select public.is_household_admin(id)))
with check ((select public.is_household_admin(id)));

create policy "members can read membership" on public.household_members
for select to authenticated using ((select public.is_household_member(household_id)));
create policy "members can update own display name" on public.household_members
for update to authenticated using (user_id = (select auth.uid()) and (select public.is_household_member(household_id)))
with check (user_id = (select auth.uid()) and (select public.is_household_member(household_id)));

create policy "members can read chores" on public.chores
for select to authenticated using ((select public.is_household_member(household_id)));
create policy "members can create chores" on public.chores
for insert to authenticated with check (
  (select public.is_household_member(household_id)) and created_by = (select auth.uid())
  and (assignee_id is null or (select public.is_user_in_household(household_id, assignee_id)))
);
create policy "members can update chores" on public.chores
for update to authenticated using ((select public.is_household_member(household_id)))
with check ((select public.is_household_member(household_id)) and (assignee_id is null or (select public.is_user_in_household(household_id, assignee_id))));
create policy "members can delete chores" on public.chores
for delete to authenticated using ((select public.is_household_member(household_id)));

create policy "members can read cleaning" on public.cleaning_tasks
for select to authenticated using ((select public.is_household_member(household_id)));
create policy "members can create cleaning" on public.cleaning_tasks
for insert to authenticated with check (
  (select public.is_household_member(household_id)) and created_by = (select auth.uid())
  and (assignee_id is null or (select public.is_user_in_household(household_id, assignee_id)))
);
create policy "members can update cleaning" on public.cleaning_tasks
for update to authenticated using ((select public.is_household_member(household_id)))
with check ((select public.is_household_member(household_id)) and (assignee_id is null or (select public.is_user_in_household(household_id, assignee_id))));
create policy "members can delete cleaning" on public.cleaning_tasks
for delete to authenticated using ((select public.is_household_member(household_id)));

create policy "members can read groceries" on public.groceries
for select to authenticated using ((select public.is_household_member(household_id)));
create policy "members can create groceries" on public.groceries
for insert to authenticated with check ((select public.is_household_member(household_id)) and added_by = (select auth.uid()));
create policy "members can update groceries" on public.groceries
for update to authenticated using ((select public.is_household_member(household_id)))
with check ((select public.is_household_member(household_id)) and (bought_by is null or (select public.is_user_in_household(household_id, bought_by))));
create policy "members can delete groceries" on public.groceries
for delete to authenticated using ((select public.is_household_member(household_id)));

create policy "members can read expenses" on public.expenses
for select to authenticated using ((select public.is_household_member(household_id)));
create policy "members can create expenses" on public.expenses
for insert to authenticated with check (
  (select public.is_household_member(household_id)) and created_by = (select auth.uid())
  and (paid_by is null or (select public.is_user_in_household(household_id, paid_by)))
);
create policy "members can update expenses" on public.expenses
for update to authenticated using ((select public.is_household_member(household_id)))
with check ((select public.is_household_member(household_id)) and (paid_by is null or (select public.is_user_in_household(household_id, paid_by))));
create policy "members can delete expenses" on public.expenses
for delete to authenticated using ((select public.is_household_member(household_id)));

create policy "members can read contributions" on public.contributions
for select to authenticated using ((select public.is_household_member(household_id)));
create policy "members can create contributions" on public.contributions
for insert to authenticated with check (
  (select public.is_household_member(household_id)) and recorded_by = (select auth.uid())
  and (select public.is_user_in_household(household_id, member_id))
);
create policy "members can update contributions" on public.contributions
for update to authenticated using ((select public.is_household_member(household_id)))
with check ((select public.is_household_member(household_id)) and (select public.is_user_in_household(household_id, member_id)));
create policy "members can delete contributions" on public.contributions
for delete to authenticated using ((select public.is_household_member(household_id)));

create policy "users can read their notifications" on public.notifications
for select to authenticated using (user_id = (select auth.uid()) and (select public.is_household_member(household_id)));
create policy "users can update their notifications" on public.notifications
for update to authenticated using (user_id = (select auth.uid()) and (select public.is_household_member(household_id)))
with check (user_id = (select auth.uid()) and (select public.is_household_member(household_id)));

-- Browser clients need table privileges; RLS above decides which rows they can access.
grant usage on schema public to authenticated;
grant select on public.households to authenticated;
grant update (name) on public.households to authenticated;
grant select on public.household_members to authenticated;
grant update (display_name) on public.household_members to authenticated;
grant select, insert, update, delete on public.chores to authenticated;
grant select, insert, update, delete on public.cleaning_tasks to authenticated;
grant select, insert, update, delete on public.groceries to authenticated;
grant select, insert, update, delete on public.expenses to authenticated;
grant select, insert, update, delete on public.contributions to authenticated;
grant select on public.notifications to authenticated;
grant update (is_read) on public.notifications to authenticated;

-- Supabase Realtime: the frontend listens to these tables for live cross-device refreshes.
do $$
declare
  table_name text;
begin
  foreach table_name in array array['household_members','chores','groceries','cleaning_tasks','expenses','contributions','notifications'] loop
    begin
      execute format('alter publication supabase_realtime add table public.%I', table_name);
    exception when duplicate_object then
      null;
    end;
  end loop;
end;
$$;
