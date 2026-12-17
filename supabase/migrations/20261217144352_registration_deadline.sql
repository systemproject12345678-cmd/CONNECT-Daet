-- Registration deadline (optional) for events.
-- Organizers may set the last day tourists can register. Blank keeps today's behaviour
-- (registration open until the event ends). Existing events are unaffected (column is null).

alter table public.tourism_programs
  add column if not exists registration_deadline date;

comment on column public.tourism_programs.registration_deadline is
  'Optional last day (Asia/Manila) tourists can register; null = open until the event ends.';

-- Same function as 20261211090000_live_updates_and_checkin.sql, plus the deadline check.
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

  -- Optional organizer deadline: registration stays open through the whole deadline day (Philippine time).
  if ev.registration_deadline is not null
     and (now() at time zone 'Asia/Manila')::date > ev.registration_deadline then
    raise exception 'Registration for this event closed on %.', to_char(ev.registration_deadline, 'FMMonth FMDD, YYYY');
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
