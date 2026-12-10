-- =====================================================================================
-- CONNECT-Daet: access rules (row level security)
--
-- Replaces the development-time "allow everything" policies, which let anyone holding the
-- public key read every user's personal data, edit or delete any event, and make themselves
-- an administrator. Run after 20261210120000_booking_integrity.sql. Safe to run again.
--
-- Who can do what afterwards:
--   profiles            - read/edit your own row; admins read/edit all. Role, approval status,
--                         suspension and rejection notes can only be changed by an admin.
--   tourism_programs    - everyone can read; organizers create and edit their own events but
--                         cannot approve, reject or reschedule them; admins can do everything.
--   event_registrations - tourists see and manage their own bookings, organizers see and manage
--                         bookings for their own events, admins see all. New bookings always
--                         belong to the person signed in, and paid bookings always start Pending.
-- =====================================================================================

-- -------------------------------------------------------------------------------------
-- 1. Helpers
-- -------------------------------------------------------------------------------------

-- Administrator check. The old version compared against 'Admin' and never matched.
create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(lower(auth.jwt() ->> 'email') = 'admin.daet@gmail.com', false)
      or exists (
        select 1 from public.profiles
         where id = auth.uid() and lower(coalesce(role, '')) = 'admin'
      );
$$;

-- True when the request comes from the website (signed in or not) rather than from the
-- server (service role) or the SQL editor, and the caller is not an administrator.
create or replace function public.daet_is_restricted()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(auth.jwt() ->> 'role', '') in ('anon', 'authenticated')
     and not public.is_admin();
$$;

-- A brand-new sign-up may save its profile before it has a session (when email confirmation
-- is turned on). Allowed only for an account created in the last 30 minutes with that email.
create or replace function public.daet_is_fresh_signup(p_id uuid, p_email text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from auth.users u
     where u.id = p_id
       and lower(u.email) = lower(coalesce(p_email, ''))
       and u.created_at > now() - interval '30 minutes'
  );
$$;

-- Lets the sign-up form say "this email is already registered" without reading profiles.
create or replace function public.daet_email_registered(p_email text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles where lower(email) = lower(trim(coalesce(p_email, '')))
  ) or exists (
    select 1 from auth.users where lower(email) = lower(trim(coalesce(p_email, '')))
  );
$$;

-- Slots held per event, for the public event list (bookings themselves stay private).
create or replace function public.event_slot_counts()
returns table (event_id bigint, held bigint)
language sql
stable
security definer
set search_path = public
as $$
  select r.event_id, count(*)::bigint
    from public.event_registrations r
   where r.event_id is not null
     and public.daet_holds_slot(r.registration_status, r.refund_status)
   group by r.event_id;
$$;

alter function public.daet_holds_slot(text, text) set search_path = public;

-- -------------------------------------------------------------------------------------
-- 2. Profiles: only admins may change role, approval status, suspension or review notes.
-- -------------------------------------------------------------------------------------
create or replace function public.daet_profile_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if not public.daet_is_restricted() then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if lower(coalesce(new.role, '')) not in ('tourist', 'organizer') then
      new.role := 'tourist';
    end if;
    new.role := lower(new.role);
    new.status := case when new.role = 'organizer' then 'Pending' else 'Approved' end;
    new.is_suspended := false;
    new.rejection_reason := null;
    new.bir_status := case when new.role = 'organizer' then 'Pending Verification' else new.bir_status end;
    return new;
  end if;

  if new.id is distinct from old.id
     or new.role is distinct from old.role
     or new.status is distinct from old.status
     or new.is_suspended is distinct from old.is_suspended
     or new.rejection_reason is distinct from old.rejection_reason
     or new.bir_status is distinct from old.bir_status then
    raise exception 'Only the Municipal Tourism Office can change account role, approval or suspension.';
  end if;
  return new;
end;
$$;

drop trigger if exists daet_profile_guard on public.profiles;
create trigger daet_profile_guard
  before insert or update on public.profiles
  for each row execute function public.daet_profile_guard();

-- -------------------------------------------------------------------------------------
-- 3. Events: organizers cannot approve their own events or take over someone else's.
-- -------------------------------------------------------------------------------------
create or replace function public.daet_program_access_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if not public.daet_is_restricted() then
    return new;
  end if;

  if tg_op = 'INSERT' then
    new.organizer_id := auth.uid();
    new.status := 'Pending';
    new.serial_id := null;
    return new;
  end if;

  if new.organizer_id is distinct from old.organizer_id then
    raise exception 'An event cannot be moved to another organizer.';
  end if;
  if new.serial_id is distinct from old.serial_id then
    raise exception 'The event serial ID is assigned by the Municipal Tourism Office.';
  end if;
  if new.status is distinct from old.status
     and lower(trim(coalesce(new.status, ''))) in
         ('approved', 'rejected', 'rescheduled', 'cancelled', 'canceled', 'completed', 'upcoming', 'ongoing') then
    raise exception 'Only the Municipal Tourism Office can set an event to "%".', new.status;
  end if;
  return new;
end;
$$;

drop trigger if exists daet_program_access_guard on public.tourism_programs;
create trigger daet_program_access_guard
  before insert or update on public.tourism_programs
  for each row execute function public.daet_program_access_guard();

-- -------------------------------------------------------------------------------------
-- 4. New bookings: always belong to the signed-in user; paid bookings start Pending.
--    (Same checks as before, plus the ownership/status rules at the top.)
-- -------------------------------------------------------------------------------------
create or replace function public.daet_registration_before_insert()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  ev public.tourism_programs%rowtype;
  v_status text;
  v_end timestamptz;
begin
  if new.event_id is null then
    raise exception 'Please choose an event to register for.';
  end if;

  select * into ev from public.tourism_programs where id = new.event_id;
  if not found then
    raise exception 'This event no longer exists.';
  end if;

  if public.daet_is_restricted() then
    if auth.uid() is null then
      raise exception 'Please log in to register for this event.';
    end if;
    new.user_id := auth.uid();
    new.registration_status := case when coalesce(ev.is_paid, false) then 'Pending' else 'Confirmed' end;
    new.confirmed_at := case when coalesce(ev.is_paid, false) then null else now() end;
    new.refund_status := null;
    new.refund_requested_at := null;
    new.refunded_at := null;
    new.tourist_refund_confirmed := false;
    new.tourist_refund_confirmed_at := null;
    new.reschedule_choice := null;
    new.reschedule_responded_at := null;
    new.attendance_status := null;
    new.checked_in_at := null;
  end if;

  v_status := lower(trim(coalesce(ev.status, '')));
  if v_status not in ('approved', 'upcoming', 'ongoing', 'rescheduled', 'cancellation requested') then
    raise exception 'This event is not open for registration.';
  end if;

  if lower(trim(coalesce(ev.registration_type, ''))) = 'interested' then
    raise exception 'This event only collects "Interested" sign-ups and does not take registrations.';
  end if;

  v_end := public.daet_event_end(ev.event_date::text, ev.event_time::text, ev.event_end_time::text);
  if v_end is not null and v_end <= now() then
    raise exception 'This event has already ended.';
  end if;

  perform public.daet_assert_slot_available(new.event_id, null);

  if new.user_id is not null and exists (
    select 1 from public.event_registrations
     where event_id = new.event_id and user_id = new.user_id
  ) then
    raise exception 'You are already registered for this event.';
  end if;

  return new;
end;
$$;

-- -------------------------------------------------------------------------------------
-- 5. Policies. Drop every existing policy on these tables, then create the new set.
-- -------------------------------------------------------------------------------------
do $$
declare
  p record;
begin
  for p in
    select policyname, tablename from pg_policies
     where schemaname = 'public'
       and tablename in ('profiles', 'tourism_programs', 'event_registrations')
  loop
    execute format('drop policy %I on public.%I', p.policyname, p.tablename);
  end loop;
end;
$$;

alter table public.profiles enable row level security;
alter table public.tourism_programs enable row level security;
alter table public.event_registrations enable row level security;

-- profiles
create policy profiles_select on public.profiles
  for select to authenticated
  using (id = (select auth.uid()) or (select public.is_admin()));

create policy profiles_insert on public.profiles
  for insert to anon, authenticated
  with check (id = (select auth.uid()) or public.daet_is_fresh_signup(id, email) or (select public.is_admin()));

create policy profiles_update on public.profiles
  for update to authenticated
  using (id = (select auth.uid()) or (select public.is_admin()))
  with check (id = (select auth.uid()) or (select public.is_admin()));

create policy profiles_delete on public.profiles
  for delete to authenticated
  using ((select public.is_admin()));

-- tourism_programs
create policy programs_select on public.tourism_programs
  for select to anon, authenticated
  using (true);

create policy programs_insert on public.tourism_programs
  for insert to authenticated
  with check (organizer_id = (select auth.uid()) or (select public.is_admin()));

create policy programs_update on public.tourism_programs
  for update to authenticated
  using (organizer_id = (select auth.uid()) or (select public.is_admin()))
  with check (organizer_id = (select auth.uid()) or (select public.is_admin()));

create policy programs_delete on public.tourism_programs
  for delete to authenticated
  using ((select public.is_admin()));

-- event_registrations
create policy registrations_select on public.event_registrations
  for select to authenticated
  using (
    user_id = (select auth.uid())
    or exists (select 1 from public.tourism_programs tp
                where tp.id = event_registrations.event_id and tp.organizer_id = (select auth.uid()))
    or (select public.is_admin())
  );

create policy registrations_insert on public.event_registrations
  for insert to authenticated
  with check (user_id = (select auth.uid()) or (select public.is_admin()));

create policy registrations_update on public.event_registrations
  for update to authenticated
  using (
    user_id = (select auth.uid())
    or exists (select 1 from public.tourism_programs tp
                where tp.id = event_registrations.event_id and tp.organizer_id = (select auth.uid()))
    or (select public.is_admin())
  )
  with check (
    user_id = (select auth.uid())
    or exists (select 1 from public.tourism_programs tp
                where tp.id = event_registrations.event_id and tp.organizer_id = (select auth.uid()))
    or (select public.is_admin())
  );

create policy registrations_delete on public.event_registrations
  for delete to authenticated
  using (user_id = (select auth.uid()) or (select public.is_admin()));

-- -------------------------------------------------------------------------------------
-- 6. Table and function permissions
-- -------------------------------------------------------------------------------------
-- Visitors who are not signed in only need to read events and create a profile at sign-up.
revoke all on public.profiles, public.event_registrations, public.interested_events from anon;
revoke insert, update, delete, truncate, references, trigger on public.tourism_programs from anon;
grant select on public.tourism_programs to anon;
grant insert on public.profiles to anon;
revoke truncate, references, trigger on public.profiles, public.tourism_programs,
  public.event_registrations, public.interested_events from authenticated;

-- Indexes for the foreign keys used by these policies.
create index if not exists tourism_programs_organizer_id_idx on public.tourism_programs (organizer_id);
create index if not exists event_registrations_user_id_idx on public.event_registrations (user_id);
create index if not exists interested_events_event_id_idx on public.interested_events (event_id);

-- Trigger and internal functions are not part of the public API.
revoke execute on function
  public.daet_registration_before_insert(),
  public.daet_registration_before_update(),
  public.daet_program_after_reschedule(),
  public.daet_program_schedule_guard(),
  public.daet_profile_guard(),
  public.daet_program_access_guard()
  from public, anon, authenticated;

grant execute on function public.daet_email_registered(text) to anon, authenticated;
grant execute on function public.event_slot_counts() to anon, authenticated;
revoke execute on function public.event_interested_list(text) from anon;
