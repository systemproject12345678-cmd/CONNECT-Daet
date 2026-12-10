-- =====================================================================================
-- CONNECT-Daet: proposal serial IDs are stored in the database (audit fix)
--
-- Since 20261210150000_access_rules.sql, organizer proposals were saved without a serial ID
-- (the serial only lived in the organizer's own browser), so the Tourism Office saw a
-- different or empty "Proposal Serial ID". Now every new event gets a unique
-- DAET-PROP-YYYY-NNNN serial in the database. The one the proposal form generated is kept
-- when it is well-formed and not already used.
-- Existing events without a serial get one; for three events the serial the organizer was
-- already shown (from their screenshots) is reused so nothing changes on their side.
-- Also: only approved, non-suspended organizer accounts can create events (the proposal page
-- was open to anyone, and tourists or not-yet-approved organizers could submit proposals).
-- Run after 20261211090000_live_updates_and_checkin.sql. Safe to run again.
-- =====================================================================================

create or replace function public.daet_new_proposal_serial(p_date date)
returns text
language plpgsql
volatile
set search_path = public
as $$
declare
  v_year text := to_char(coalesce(p_date, (now() at time zone 'Asia/Manila')::date), 'YYYY');
  v_serial text;
  i int := 0;
begin
  loop
    i := i + 1;
    v_serial := 'DAET-PROP-' || v_year || '-' || (1000 + floor(random() * 9000))::int::text;
    exit when not exists (select 1 from public.tourism_programs where serial_id = v_serial);
    if i > 50 then
      -- 4 digits per year ran out: use a longer number
      v_serial := 'DAET-PROP-' || v_year || '-' || (100000 + floor(random() * 900000))::int::text;
      exit when not exists (select 1 from public.tourism_programs where serial_id = v_serial);
    end if;
  end loop;
  return v_serial;
end;
$$;

create or replace function public.daet_program_access_guard()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    if public.daet_is_restricted() then
      -- Only organizer accounts approved by the Tourism Office can submit proposals.
      if not exists (
        select 1 from public.profiles pr
         where pr.id = auth.uid()
           and lower(coalesce(pr.role, '')) = 'organizer'
           and pr.status = 'Approved'
           and not coalesce(pr.is_suspended, false)
      ) then
        raise exception 'Only approved event organizer accounts can submit event proposals.';
      end if;
      new.organizer_id := auth.uid();
      new.status := 'Pending';
      -- Keep the serial the proposal form showed, if it is well-formed and unused.
      if new.serial_id is not null
         and (new.serial_id !~ '^DAET-PROP-[0-9]{4}-[0-9]{4,6}$'
              or exists (select 1 from public.tourism_programs where serial_id = new.serial_id)) then
        new.serial_id := null;
      end if;
    end if;
    if nullif(trim(coalesce(new.serial_id, '')), '') is null then
      new.serial_id := public.daet_new_proposal_serial(new.event_date);
    end if;
    return new;
  end if;

  if not public.daet_is_restricted() then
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

-- Serials the organizer was already shown (taken from their screenshots).
update public.tourism_programs p
   set serial_id = v.serial
  from (values (60::bigint, 'DAET-PROP-2026-9219'), (66, 'DAET-PROP-2026-9388'), (67, 'DAET-PROP-2026-4969')) as v(id, serial)
 where p.id = v.id
   and p.serial_id is null
   and not exists (select 1 from public.tourism_programs q where q.serial_id = v.serial);

-- One row at a time, so each new serial is checked against the ones assigned just before it.
do $do$
declare
  r record;
begin
  for r in select id, event_date from public.tourism_programs
            where nullif(trim(coalesce(serial_id, '')), '') is null order by id loop
    update public.tourism_programs set serial_id = public.daet_new_proposal_serial(r.event_date) where id = r.id;
  end loop;
end
$do$;

-- -------------------------------------------------------------------------------------
-- Advisor clean-ups
-- -------------------------------------------------------------------------------------
alter function public.daet_norm_name(text) set search_path = public;

-- "Interested" sign-ups: same access as before (own rows; the event's organizer and the
-- administrator can read), written so auth.uid() is evaluated once per query, not per row.
drop policy if exists interested_select_admin on public.interested_events;
drop policy if exists interested_select_organizer on public.interested_events;
drop policy if exists interested_select_own on public.interested_events;
drop policy if exists interested_select on public.interested_events;
create policy interested_select on public.interested_events
  for select to authenticated
  using (
    user_id = (select auth.uid())
    or exists (select 1 from public.tourism_programs p
                where p.id = interested_events.event_id and p.organizer_id = (select auth.uid()))
    or (select public.is_admin())
  );

drop policy if exists interested_insert_own on public.interested_events;
create policy interested_insert_own on public.interested_events
  for insert to authenticated
  with check (user_id = (select auth.uid()));

drop policy if exists interested_delete_own on public.interested_events;
create policy interested_delete_own on public.interested_events
  for delete to authenticated
  using (user_id = (select auth.uid()));
