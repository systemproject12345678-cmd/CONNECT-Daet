-- Venue and time clash: an organizer cannot submit a proposal for a venue that another active
-- event (pending review or approved, not yet over) already uses at overlapping hours.
-- * Venue names match ignoring capital letters and extra spaces (daet_norm_name).
-- * Blank / "To be announced" / "TBA" venues never block.
-- * Rejected, cancelled and completed events, and events that are already over, never block.
-- * Runs only for new proposals (INSERT) from signed-in users, never for admin actions or
--   updates, so existing events, approvals and reschedules are unaffected.
-- * Times are Philippine time, using the same helpers as the event status rules.

create or replace function public.daet_program_venue_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_venue text;
  v_start timestamptz;
  v_end timestamptz;
  v_clash record;
begin
  if not public.daet_is_restricted() then
    return new;
  end if;

  v_venue := public.daet_norm_name(new.venue);
  if v_venue in ('', 'to be announced', 'tba') then
    return new;
  end if;

  v_start := public.daet_event_start(new.event_date::text, new.event_time::text);
  v_end := public.daet_program_end(new.event_date, new.end_date, new.event_time::text, new.event_end_time::text);
  if v_start is null or v_end is null then
    return new;
  end if;

  -- Two proposals for the same venue submitted at the same moment are checked one after the other.
  perform pg_advisory_xact_lock(hashtext('daet_venue:' || v_venue));

  select p.event_name, p.event_date, p.venue
    into v_clash
    from public.tourism_programs p
   where public.daet_norm_name(p.venue) = v_venue
     and lower(trim(coalesce(p.status, ''))) not in ('rejected', 'cancelled', 'canceled', 'completed')
     and public.daet_program_end(p.event_date, p.end_date, p.event_time::text, p.event_end_time::text) > now()
     and public.daet_event_start(p.event_date::text, p.event_time::text) < v_end
     and public.daet_program_end(p.event_date, p.end_date, p.event_time::text, p.event_end_time::text) > v_start
   order by p.event_date
   limit 1;

  if found then
    raise exception 'The venue "%" is already booked for "%" (%) at an overlapping time. Please choose another venue, date or time.',
      trim(v_clash.venue), v_clash.event_name, to_char(v_clash.event_date, 'FMMonth FMDD, YYYY');
  end if;

  return new;
end;
$$;

revoke all on function public.daet_program_venue_guard() from public, anon, authenticated;

drop trigger if exists daet_program_venue_guard on public.tourism_programs;
create trigger daet_program_venue_guard
  before insert on public.tourism_programs
  for each row execute function public.daet_program_venue_guard();
