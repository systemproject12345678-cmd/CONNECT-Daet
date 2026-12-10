-- =====================================================================================
-- CONNECT-Daet: live updates, attendance check-in and multi-day events (round 3)
--
--   1. Live updates: bookings, events and profiles are added to Supabase Realtime, so the
--      organizer, tourist and admin dashboards update without a manual refresh.
--      (Realtime still follows the row-level security rules: everyone only receives rows
--      they are allowed to read.)
--   2. Check-in: "Mark Your Attendance" from older app versions ("Marked", "Checked In") is
--      accepted and stored as Present.
--   3. Multi-day events run until their end date (end_date), not just the first day, for
--      registration, attendance and the "already ended" checks.
--   4. Event dates: the end date can never be earlier than the start date. When only the start
--      date moves (for example an approved reschedule), the end date moves with it and the
--      event keeps its length. Fixes the one event that was already affected.
-- Run after 20261210190000_event_and_booking_rules.sql. Safe to run again.
-- =====================================================================================

-- Last moment of an event: its end time on its last day (end_date, or event_date for one-day events).
create or replace function public.daet_program_end(p_date date, p_end_date date, p_time text, p_end_time text)
returns timestamptz
language sql
stable
set search_path = public
as $$
  select public.daet_event_end(
           greatest(p_date, coalesce(p_end_date, p_date))::text,
           p_time,
           p_end_time
         )
   where p_date is not null;
$$;

-- -------------------------------------------------------------------------------------
-- 1. Realtime
-- -------------------------------------------------------------------------------------
do $do$
declare
  t text;
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    foreach t in array array['event_registrations', 'tourism_programs', 'profiles', 'interested_events'] loop
      if not exists (
        select 1 from pg_publication_tables
         where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
      ) then
        execute format('alter publication supabase_realtime add table public.%I', t);
      end if;
    end loop;
  end if;
end
$do$;

-- -------------------------------------------------------------------------------------
-- 4. Event dates
-- -------------------------------------------------------------------------------------
create or replace function public.daet_program_dates()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'UPDATE'
     and new.event_date is distinct from old.event_date
     and new.end_date is not distinct from old.end_date
     and old.end_date is not null and old.event_date is not null and new.event_date is not null then
    new.end_date := new.event_date + greatest(old.end_date - old.event_date, 0);
  end if;
  if new.end_date is not null and new.event_date is not null and new.end_date < new.event_date then
    new.end_date := new.event_date;
  end if;
  return new;
end;
$$;

-- Triggers run in name order: "daet_program_dates" runs before "daet_program_schedule_guard", so the guard sees fixed dates.
drop trigger if exists daet_program_dates on public.tourism_programs;
create trigger daet_program_dates
  before insert or update on public.tourism_programs
  for each row execute function public.daet_program_dates();

update public.tourism_programs set end_date = event_date where end_date < event_date;

-- -------------------------------------------------------------------------------------
-- 2 + 3. Bookings (same rules as before, plus the two changes above)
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

  v_end := public.daet_program_end(ev.event_date, ev.end_date, ev.event_time::text, ev.event_end_time::text);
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

create or replace function public.daet_registration_before_update()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  ev public.tourism_programs%rowtype;
  v_uid uuid := auth.uid();
  v_is_owner boolean;
  v_ev_status text;
  v_start timestamptz;
  v_end timestamptz;
  v_old_status text := coalesce(nullif(lower(trim(old.registration_status)), ''), 'confirmed');
  v_new_status text := coalesce(nullif(lower(trim(new.registration_status)), ''), 'confirmed');
  v_old_refund text := lower(trim(coalesce(old.refund_status, '')));
  v_new_refund text := lower(trim(coalesce(new.refund_status, '')));
  v_old_choice text := lower(trim(coalesce(old.reschedule_choice, '')));
  v_new_choice text := lower(trim(coalesce(new.reschedule_choice, '')));
  v_refunded_values text[] := array['refunded', 'approved', 'refund approved', 'refund_approved', 'confirmed',
                                    'refund confirmed', 'refund_confirmed', 'completed', 'processed', 'sent'];
  v_requested_values text[] := array['requested', 'refund requested', 'refund_requested', 'pending', 'pending refund'];
begin
  if new.event_id is distinct from old.event_id or new.user_id is distinct from old.user_id then
    raise exception 'A registration cannot be moved to another event or account.';
  end if;

  v_is_owner := v_uid is not null and v_uid = old.user_id;

  select * into ev from public.tourism_programs where id = new.event_id;
  v_ev_status := lower(trim(coalesce(ev.status, '')));
  v_start := public.daet_event_start(ev.event_date::text, ev.event_time::text);
  v_end := public.daet_program_end(ev.event_date, ev.end_date, ev.event_time::text, ev.event_end_time::text);

  -- Attendance ------------------------------------------------------------------------
  if new.attendance_status is distinct from old.attendance_status
     or new.checked_in_at is distinct from old.checked_in_at then
    if v_uid is not null and not v_is_owner then
      raise exception 'Only the registered tourist can mark their own attendance.';
    end if;
    if v_is_owner then
      if old.attendance_status is not null then
        raise exception 'Your attendance has already been recorded for this event.';
      end if;
      -- Older app versions send "Marked" / "Checked In"; every check-in is stored as Present.
      if lower(trim(coalesce(new.attendance_status, ''))) not in
         ('present', 'marked', 'checked in', 'checked_in', 'checked-in', 'confirmed', 'pending_confirmation') then
        raise exception 'Attendance can only be recorded as Present.';
      end if;
      new.attendance_status := 'Present';
      if v_old_status not in ('confirmed', 'approved') then
        raise exception 'Only confirmed registrations can be marked present.';
      end if;
      if v_old_refund <> '' then
        raise exception 'A registration with a refund request cannot be marked present.';
      end if;
      if v_ev_status = 'cancelled' then
        raise exception 'This event was cancelled.';
      end if;
      if v_ev_status = 'rescheduled' and v_old_choice <> 'continued' then
        raise exception 'Please choose "Continue Schedule" before marking your attendance.';
      end if;
      if v_start is null or now() < v_start or (v_end is not null and now() >= v_end) then
        raise exception 'You can only mark your attendance while the event is happening.';
      end if;
      new.checked_in_at := now();
    end if;
  end if;

  -- Re-entering the slot pool (rejected -> resubmitted / pending) needs a free slot again.
  if not public.daet_holds_slot(old.registration_status, old.refund_status)
     and public.daet_holds_slot(new.registration_status, new.refund_status) then
    perform public.daet_assert_slot_available(new.event_id, new.id::text);
  end if;

  if not v_is_owner then
    -- Organizer rules (signed in, not the tourist, not an administrator).
    if v_uid is not null and public.daet_is_restricted() then
      if v_old_status in ('confirmed', 'approved') and v_new_status is distinct from v_old_status then
        raise exception 'This payment is already confirmed and cannot be moved back to pending or changed.';
      end if;
      if v_new_refund is distinct from v_old_refund
         and v_new_refund = any (v_refunded_values)
         and not (v_old_refund = any (v_requested_values)) then
        raise exception 'You can only confirm a refund after the tourist has requested one.';
      end if;
    end if;
    return new;
  end if;

  -- Tourist-only rules ------------------------------------------------------------------
  if v_new_status is distinct from v_old_status then
    if not (v_old_status = 'rejected' and v_new_status in ('resubmitted', 'pending')) then
      raise exception 'You cannot change the status of your registration.';
    end if;
  end if;

  if new.refunded_at is distinct from old.refunded_at then
    raise exception 'Only the organizer can mark a refund as completed.';
  end if;

  if v_new_refund is distinct from v_old_refund then
    if not (v_old_refund = '' and v_new_refund = any (v_requested_values)) then
      raise exception 'You cannot change the refund status of this registration.';
    end if;
    if not coalesce(ev.is_paid, false) then
      raise exception 'This event is free, so there is nothing to refund.';
    end if;
    -- Organizer-cancelled events can always be refunded. Otherwise: 48-hour deadline, one decision.
    if v_ev_status <> 'cancelled' then
      if v_start is not null and v_start - now() < interval '48 hours' then
        raise exception 'Refund requests are no longer available. Refunds must be requested at least 2 days (48 hours) before the event starts.';
      end if;
      if v_old_choice <> '' then
        raise exception 'You have already responded to this schedule change.';
      end if;
    end if;
  end if;

  if (new.tourist_refund_confirmed is distinct from old.tourist_refund_confirmed
      or new.tourist_refund_confirmed_at is distinct from old.tourist_refund_confirmed_at)
     and not (v_old_refund = any (v_refunded_values)) then
    raise exception 'You can confirm a refund only after the organizer has sent it.';
  end if;

  if v_new_choice is distinct from v_old_choice then
    if v_new_choice = 'refund_confirmed' then
      if not (v_old_refund = any (v_refunded_values)) then
        raise exception 'You can confirm a refund only after the organizer has sent it.';
      end if;
    elsif v_new_choice = 'continued' then
      if v_old_choice <> '' or v_old_refund <> '' then
        raise exception 'You have already responded to this schedule change.';
      end if;
      if v_ev_status <> 'rescheduled' then
        raise exception 'There is no schedule change to respond to.';
      end if;
    elsif v_new_choice = 'refund_requested' then
      if v_new_refund = '' or v_old_refund <> '' then
        raise exception 'You have already responded to this schedule change.';
      end if;
      if v_old_choice <> '' and not (v_ev_status = 'cancelled' and v_old_choice = 'continued') then
        raise exception 'You have already responded to this schedule change.';
      end if;
    else
      raise exception 'You have already responded to this schedule change.';
    end if;
  end if;

  return new;
end;
$$;

revoke execute on function public.daet_program_dates() from public, anon, authenticated;
