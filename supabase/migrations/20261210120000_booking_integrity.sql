-- =====================================================================================
-- CONNECT-Daet: booking, schedule, refund and attendance integrity
--
-- Run once in the Supabase Dashboard -> SQL Editor (project bztmttfqwqmbpjdnaegj).
-- Safe to run again: every statement is idempotent. Existing rows are not changed.
--
-- The frontend checks the same rules for friendly messages; these triggers make the rules
-- impossible to bypass by refreshing the page or sending requests directly to the API.
-- Event dates/times are stored without a time zone and are read as Philippine time.
-- =====================================================================================

begin;

-- -------------------------------------------------------------------------------------
-- 1. Attendance columns. The dashboards already read and write these, but they did not
--    exist, so tourist check-ins were only kept in the browser and organizers never saw them.
-- -------------------------------------------------------------------------------------
alter table public.event_registrations
  add column if not exists attendance_status text,
  add column if not exists checked_in_at timestamptz;

-- -------------------------------------------------------------------------------------
-- 2. No duplicate records.
--    If either index fails to build, duplicates already exist: remove them, then run again.
-- -------------------------------------------------------------------------------------
create unique index if not exists event_registrations_event_user_key
  on public.event_registrations (event_id, user_id);

create unique index if not exists profiles_email_lower_key
  on public.profiles (lower(email))
  where email is not null;

-- -------------------------------------------------------------------------------------
-- 3. Helpers
-- -------------------------------------------------------------------------------------

-- Start of an event in Philippine time, or null when the date is missing / unreadable.
create or replace function public.daet_event_start(p_date text, p_time text)
returns timestamptz
language plpgsql
stable
set search_path = public
as $$
begin
  if nullif(trim(coalesce(p_date, '')), '') is null then
    return null;
  end if;
  return ((left(trim(p_date), 10))::date
          + coalesce(nullif(trim(coalesce(p_time, '')), '')::time, time '00:00'))
         ::timestamp at time zone 'Asia/Manila';
exception when others then
  return null;
end;
$$;

-- End of an event: its end time (next day if it runs past midnight), otherwise the end of that day.
-- Mirrors getEventWindow() in src/lib/eventSchedule.js.
create or replace function public.daet_event_end(p_date text, p_time text, p_end_time text)
returns timestamptz
language plpgsql
stable
set search_path = public
as $$
declare
  v_start timestamptz := public.daet_event_start(p_date, p_time);
  v_end timestamptz;
begin
  if v_start is null then
    return null;
  end if;
  if nullif(trim(coalesce(p_end_time, '')), '') is null then
    return ((left(trim(p_date), 10))::date + time '23:59:59')::timestamp at time zone 'Asia/Manila';
  end if;
  v_end := public.daet_event_start(p_date, p_end_time);
  if v_end is null then
    return ((left(trim(p_date), 10))::date + time '23:59:59')::timestamp at time zone 'Asia/Manila';
  end if;
  if v_end <= v_start then
    v_end := v_end + interval '1 day';
  end if;
  return v_end;
end;
$$;

-- A registration holds a slot while pending / resubmitted / confirmed and not refunded.
-- Mirrors holdsSlot() in src/lib/bookingRules.js.
create or replace function public.daet_holds_slot(p_status text, p_refund text)
returns boolean
language sql
immutable
as $$
  select coalesce(nullif(lower(trim(p_status)), ''), 'confirmed') in ('confirmed', 'pending', 'resubmitted', 'approved')
     and coalesce(lower(trim(p_refund)), '') not in (
       'refunded', 'approved', 'refund approved', 'refund_approved', 'confirmed',
       'refund confirmed', 'refund_confirmed', 'completed', 'processed', 'sent'
     );
$$;

-- Raises when the event has no free slot left. Serialises bookings per event with an
-- advisory lock so two simultaneous requests cannot both take the last slot.
create or replace function public.daet_assert_slot_available(p_event_id bigint, p_exclude_reg text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_max int;
  v_held int;
begin
  perform pg_advisory_xact_lock(hashtext('daet_event_booking'), hashtext(p_event_id::text));

  select nullif(trim(coalesce(max_slots::text, '')), '')::int
    into v_max
    from public.tourism_programs
   where id = p_event_id;

  if v_max is null or v_max <= 0 then
    return;
  end if;

  select count(*)
    into v_held
    from public.event_registrations r
   where r.event_id = p_event_id
     and (p_exclude_reg is null or r.id::text <> p_exclude_reg)
     and public.daet_holds_slot(r.registration_status, r.refund_status);

  if v_held >= v_max then
    raise exception 'This event is fully booked. All % slots have been taken, so registration is closed.', v_max;
  end if;
end;
$$;

-- -------------------------------------------------------------------------------------
-- 4. New bookings: event must be open, not ended, not already booked, and not full.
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

  -- Takes the per-event lock first, so the duplicate check below also sees concurrent requests.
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

drop trigger if exists daet_registration_before_insert on public.event_registrations;
create trigger daet_registration_before_insert
  before insert on public.event_registrations
  for each row execute function public.daet_registration_before_insert();

-- -------------------------------------------------------------------------------------
-- 5. Changes to a booking.
--    * Attendance: only the tourist, once, while the event is happening (organizers cannot).
--    * Tourists may only: resubmit a rejected booking, request a refund (48h rule),
--      answer a schedule change once, and confirm a refund they received.
-- -------------------------------------------------------------------------------------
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
  v_end := public.daet_event_end(ev.event_date::text, ev.event_time::text, ev.event_end_time::text);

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
      if lower(trim(coalesce(new.attendance_status, ''))) <> 'present' then
        raise exception 'Attendance can only be recorded as Present.';
      end if;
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
        raise exception 'Please choose "Continue with the Event" before marking yourself present.';
      end if;
      if v_start is null or now() < v_start or (v_end is not null and now() >= v_end) then
        raise exception 'You can only mark yourself present while the event is happening.';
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
        raise exception 'Refund requests are no longer available. Refunds must be requested at least 48 hours (2 days) before the event starts.';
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
      -- Must come together with the refund request checked above.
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

drop trigger if exists daet_registration_before_update on public.event_registrations;
create trigger daet_registration_before_update
  before update on public.event_registrations
  for each row execute function public.daet_registration_before_update();

-- -------------------------------------------------------------------------------------
-- 6. Events: no backdated events or schedules, and reschedule requests close 48h before.
-- -------------------------------------------------------------------------------------
create or replace function public.daet_program_schedule_guard()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_new_start timestamptz := public.daet_event_start(new.event_date::text, new.event_time::text);
  v_old_start timestamptz;
begin
  if tg_op = 'INSERT' then
    if v_new_start is not null and v_new_start <= now() then
      raise exception 'Backdated events are not allowed. The event date and time must be in the future.';
    end if;
    return new;
  end if;

  if (new.event_date is distinct from old.event_date or new.event_time is distinct from old.event_time)
     and v_new_start is not null and v_new_start <= now() then
    raise exception 'The event date and time have already passed. Please choose a future schedule.';
  end if;

  v_old_start := public.daet_event_start(old.event_date::text, old.event_time::text);
  if lower(trim(coalesce(new.status, ''))) = 'reschedule requested'
     and lower(trim(coalesce(old.status, ''))) <> 'reschedule requested'
     and v_old_start is not null
     and v_old_start - now() < interval '48 hours' then
    raise exception 'Rescheduling is no longer available. Schedule changes must be requested at least 48 hours (2 days) before the event starts.';
  end if;

  return new;
end;
$$;

drop trigger if exists daet_program_schedule_guard on public.tourism_programs;
create trigger daet_program_schedule_guard
  before insert or update on public.tourism_programs
  for each row execute function public.daet_program_schedule_guard();

-- When a new schedule is approved, tourists who had continued with an earlier schedule
-- are asked again (refund requests are kept).
create or replace function public.daet_program_after_reschedule()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if lower(trim(coalesce(new.status, ''))) = 'rescheduled'
     and (lower(trim(coalesce(old.status, ''))) <> 'rescheduled'
          or new.event_date is distinct from old.event_date
          or new.event_time is distinct from old.event_time) then
    update public.event_registrations
       set reschedule_choice = null,
           reschedule_responded_at = null
     where event_id = new.id
       and lower(trim(coalesce(reschedule_choice, ''))) = 'continued';
  end if;
  return null;
end;
$$;

drop trigger if exists daet_program_after_reschedule on public.tourism_programs;
create trigger daet_program_after_reschedule
  after update on public.tourism_programs
  for each row execute function public.daet_program_after_reschedule();

-- The helpers are for the triggers only; keep them out of the public API.
revoke execute on function public.daet_assert_slot_available(bigint, text) from public, anon, authenticated;

commit;
