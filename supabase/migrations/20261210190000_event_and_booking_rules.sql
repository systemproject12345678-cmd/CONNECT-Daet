-- =====================================================================================
-- CONNECT-Daet: event and booking rules (round 2)
--
--   1. Duplicate events: an event cannot be created (or edited/resubmitted) while an active,
--      not-yet-completed event with the same name exists from the same organizer, or with the
--      same name on the same date and start time from anyone.
--   2. Phone numbers: an organizer cannot sign up with, or switch to, a contact number that
--      another account already uses. (Existing duplicates in old data are left as they are.)
--   3. Rescheduling: organizers can request a new schedule only until 3 days (72 hours) before
--      the event starts.
--   4. Payments: once an organizer confirms a payment it cannot be moved back to pending or
--      changed; a refund can only be confirmed after the tourist requested one.
--   5. Tourists cannot cancel (delete) a registration after choosing to continue, requesting a
--      refund, or marking their attendance.
-- Run after 20261210150000_access_rules.sql. Safe to run again.
-- =====================================================================================

-- -------------------------------------------------------------------------------------
-- Helpers
-- -------------------------------------------------------------------------------------

-- Philippine mobile number in one shape (09XXXXXXXXX), so "+63 917 123 4567", "639171234567"
-- and "0917-123-4567" all compare equal. Returns null when there is nothing to compare.
create or replace function public.daet_norm_phone(p_phone text)
returns text
language sql
immutable
set search_path = public
as $$
  select case
           when d ~ '^63[0-9]{10}$' then '0' || substr(d, 3)
           when d ~ '^9[0-9]{9}$' then '0' || d
           else nullif(d, '')
         end
    from (select regexp_replace(coalesce(p_phone, ''), '[^0-9]', '', 'g') as d) x;
$$;

-- True when another account already uses this contact number. Answers yes/no only, so the
-- sign-up form can check before creating the login (profiles themselves stay private).
create or replace function public.daet_phone_registered(p_phone text, p_exclude uuid default null)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.daet_norm_phone(p_phone) is not null
     and exists (
       select 1 from public.profiles p
        where public.daet_norm_phone(p.contact_number) = public.daet_norm_phone(p_phone)
          and (p_exclude is null or p.id <> p_exclude)
     );
$$;

-- Event names compare without case or extra spaces.
create or replace function public.daet_norm_name(p_name text)
returns text
language sql
immutable
as $$
  select lower(regexp_replace(trim(coalesce(p_name, '')), '\s+', ' ', 'g'));
$$;

-- -------------------------------------------------------------------------------------
-- 1 + 3. Events: duplicates and the 3-day rescheduling deadline
--        (same backdating rules as before)
-- -------------------------------------------------------------------------------------
create or replace function public.daet_program_schedule_guard()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_new_start timestamptz := public.daet_event_start(new.event_date::text, new.event_time::text);
  v_old_start timestamptz;
  v_new_status text := lower(trim(coalesce(new.status, '')));
  v_check_duplicate boolean;
  v_dup record;
begin
  if tg_op = 'INSERT' then
    if v_new_start is not null and v_new_start <= now() then
      raise exception 'Backdated events are not allowed. The event date and time must be in the future.';
    end if;
    v_check_duplicate := true;
  else
    if (new.event_date is distinct from old.event_date or new.event_time is distinct from old.event_time)
       and v_new_start is not null and v_new_start <= now() then
      raise exception 'The event date and time have already passed. Please choose a future schedule.';
    end if;

    v_old_start := public.daet_event_start(old.event_date::text, old.event_time::text);
    if v_new_status = 'reschedule requested'
       and lower(trim(coalesce(old.status, ''))) <> 'reschedule requested'
       and v_old_start is not null
       and v_old_start - now() < interval '72 hours' then
      raise exception 'Rescheduling is no longer available. Schedule changes can only be requested until 3 days before the event starts.';
    end if;

    v_check_duplicate :=
      public.daet_norm_name(new.event_name) is distinct from public.daet_norm_name(old.event_name)
      or new.event_date is distinct from old.event_date
      or new.event_time is distinct from old.event_time
      or new.organizer_id is distinct from old.organizer_id
      or (lower(trim(coalesce(old.status, ''))) in ('rejected', 'cancelled', 'canceled')
          and v_new_status not in ('rejected', 'cancelled', 'canceled'));
  end if;

  if v_check_duplicate
     and public.daet_norm_name(new.event_name) <> ''
     and v_new_status not in ('rejected', 'cancelled', 'canceled', 'completed') then
    select p.event_name, p.event_date, p.event_time
      into v_dup
      from public.tourism_programs p
     where p.id is distinct from new.id
       and public.daet_norm_name(p.event_name) = public.daet_norm_name(new.event_name)
       and lower(trim(coalesce(p.status, ''))) not in ('rejected', 'cancelled', 'canceled', 'completed')
       and coalesce(
             public.daet_event_end(coalesce(p.end_date, p.event_date)::text, p.event_time::text, p.event_end_time::text),
             'infinity'::timestamptz
           ) > now()
       and (
         p.organizer_id is not distinct from new.organizer_id
         or (p.event_date is not distinct from new.event_date and p.event_time is not distinct from new.event_time)
       )
     limit 1;
    if found then
      raise exception 'The event "%" (% %) already exists and is not completed yet. You can create this event again once it is completed.',
        v_dup.event_name,
        coalesce(to_char(v_dup.event_date, 'Mon DD, YYYY'), 'date TBA'),
        coalesce(to_char(v_dup.event_time, 'HH12:MI AM'), '');
    end if;
  end if;

  return new;
end;
$$;

-- Ensure only one copy of the trigger (created in the first migration).
drop trigger if exists daet_program_schedule_guard on public.tourism_programs;
create trigger daet_program_schedule_guard
  before insert or update on public.tourism_programs
  for each row execute function public.daet_program_schedule_guard();

-- -------------------------------------------------------------------------------------
-- 2. Profiles: admin-only fields (unchanged) + organizer contact numbers must be unique
-- -------------------------------------------------------------------------------------
create or replace function public.daet_profile_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if public.daet_is_restricted() then
    if tg_op = 'INSERT' then
      if lower(coalesce(new.role, '')) not in ('tourist', 'organizer') then
        new.role := 'tourist';
      end if;
      new.role := lower(new.role);
      new.status := case when new.role = 'organizer' then 'Pending' else 'Approved' end;
      new.is_suspended := false;
      new.rejection_reason := null;
      new.bir_status := case when new.role = 'organizer' then 'Pending Verification' else new.bir_status end;
    elsif new.id is distinct from old.id
       or new.role is distinct from old.role
       or new.status is distinct from old.status
       or new.is_suspended is distinct from old.is_suspended
       or new.rejection_reason is distinct from old.rejection_reason
       or new.bir_status is distinct from old.bir_status then
      raise exception 'Only the Municipal Tourism Office can change account role, approval or suspension.';
    end if;
  end if;

  if lower(coalesce(new.role, '')) = 'organizer'
     and public.daet_norm_phone(new.contact_number) is not null
     and (tg_op = 'INSERT'
          or public.daet_norm_phone(new.contact_number) is distinct from public.daet_norm_phone(old.contact_number))
     and public.daet_phone_registered(new.contact_number, new.id) then
    raise exception 'The contact number % is already used by another account. Please use a different number.',
      public.daet_norm_phone(new.contact_number);
  end if;

  return new;
end;
$$;

-- -------------------------------------------------------------------------------------
-- 4. Bookings: confirmed payments are final for organizers; refunds need a request first.
--    (Everything else is the same as in 20261210120000_booking_integrity.sql.)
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

-- -------------------------------------------------------------------------------------
-- 5. Tourists cannot cancel after making their choice or marking attendance.
-- -------------------------------------------------------------------------------------
create or replace function public.daet_registration_before_delete()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is not null and auth.uid() = old.user_id and public.daet_is_restricted() then
    if lower(trim(coalesce(old.reschedule_choice, ''))) <> ''
       or lower(trim(coalesce(old.refund_status, ''))) <> '' then
      raise exception 'You have already chosen what to do about this schedule change, so the registration can no longer be cancelled.';
    end if;
    if old.attendance_status is not null then
      raise exception 'Your attendance is already recorded, so the registration can no longer be cancelled.';
    end if;
  end if;
  return old;
end;
$$;

drop trigger if exists daet_registration_before_delete on public.event_registrations;
create trigger daet_registration_before_delete
  before delete on public.event_registrations
  for each row execute function public.daet_registration_before_delete();

-- -------------------------------------------------------------------------------------
-- Permissions
-- -------------------------------------------------------------------------------------
revoke execute on function public.daet_registration_before_delete() from public, anon, authenticated;
grant execute on function public.daet_phone_registered(text, uuid) to anon, authenticated;
