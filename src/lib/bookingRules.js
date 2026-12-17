// Shared booking rules used by the Tourist, Organizer, Admin and public pages.
// The same rules are enforced in the database by supabase/migrations/*_booking_integrity.sql,
// so these checks are for a clear UI message - the database has the final say.
import { getEventWindow, DAY_MS, formatTimeRange } from "@/lib/eventSchedule";

const norm = (s) => (s == null ? "" : String(s).trim().toLowerCase());

// ---- Phone numbers ----
// Accepts 09XXXXXXXXX, +639XXXXXXXXX, 639XXXXXXXXX and 9XXXXXXXXX, with spaces, dashes,
// dots or brackets, and always stores the 11-digit 09XXXXXXXXX form.
export const PHONE_HINT = "09XXXXXXXXX or +639XXXXXXXXX";

export const cleanPhoneTyping = (raw) => String(raw ?? "").replace(/[^\d+]/g, "").replace(/(?!^)\+/g, "").slice(0, 13);

export function normalizePhMobile(raw) {
  const compact = String(raw ?? "").replace(/[\s\-().]/g, "");
  if (!compact) return "";
  let digits = null;
  if (/^\+639\d{9}$/.test(compact)) digits = compact.slice(3);
  else if (/^639\d{9}$/.test(compact)) digits = compact.slice(2);
  else if (/^09\d{9}$/.test(compact)) digits = compact.slice(1);
  else if (/^9\d{9}$/.test(compact)) digits = compact;
  return digits ? `0${digits}` : null;
}

// ---- Schedule deadlines ----
export const CHANGE_DEADLINE_HOURS = 48;
export const CHANGE_DEADLINE_MS = 2 * DAY_MS;

// Builds a local Date from "YYYY-MM-DD" and "HH:MM" (or "HH:MM:SS"). Null when the date is unusable.
export function scheduleStart(dateStr, timeStr) {
  const win = getEventWindow({ event_date: dateStr, event_time: timeStr || "00:00" });
  return win ? win.start : null;
}

// "YYYY-MM-DD" for today in the browser's time zone - used as the min= of date inputs.
export function todayKey(now = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

export function isScheduleInPast(dateStr, timeStr, now = new Date()) {
  const start = scheduleStart(dateStr, timeStr);
  return Boolean(start && start.getTime() <= now.getTime());
}

export const PAST_SCHEDULE_MESSAGE =
  "The event date and time have already passed. Please choose a future date and start time.";

// Organizers can ask for a new schedule only until 3 days (72 hours) before the event.
export const RESCHEDULE_DEADLINE_MS = 3 * DAY_MS;

// Refunds: true once the event is less than 48 hours away (or has started). Unknown dates are not locked.
export function isWithinChangeDeadline(event, now = new Date()) {
  const win = getEventWindow(event);
  if (!win) return false;
  return win.start.getTime() - now.getTime() < CHANGE_DEADLINE_MS;
}

// Rescheduling: true once the event is less than 3 days away (or has started).
export function isWithinRescheduleDeadline(event, now = new Date()) {
  const win = getEventWindow(event);
  if (!win) return false;
  return win.start.getTime() - now.getTime() < RESCHEDULE_DEADLINE_MS;
}

export const RESCHEDULE_CLOSED_MESSAGE =
  "Rescheduling is no longer available. Schedule changes can only be requested until 3 days before the event starts.";

export const REFUND_CLOSED_MESSAGE =
  "Refund requests are no longer available. Refunds must be requested at least 2 days (48 hours) before the event starts.";

// ---- Duplicate events ----
// Same rule as the database: an event blocks a new one with the same name while it is active
// (not rejected, cancelled or completed, and not yet ended) and it belongs to the same organizer,
// or it is on the same date and start time.
const normName = (s) => String(s ?? "").trim().replace(/\s+/g, " ").toLowerCase();
const INACTIVE_EVENT_STATUSES = ["rejected", "cancelled", "canceled", "completed"];

export function findActiveDuplicateEvent(events, candidate, now = new Date()) {
  const name = normName(candidate?.event_name);
  if (!name) return null;
  const sameTime = (a, b) => String(a || "").slice(0, 5) === String(b || "").slice(0, 5);
  return (
    (events || []).find((ev) => {
      if (!ev || (candidate.id != null && String(ev.id) === String(candidate.id))) return false;
      if (normName(ev.event_name) !== name) return false;
      if (INACTIVE_EVENT_STATUSES.includes(String(ev.status || "").trim().toLowerCase())) return false;
      const win = getEventWindow(ev);
      if (win && win.end.getTime() <= now.getTime()) return false;
      const sameOrganizer = String(ev.organizer_id ?? "") === String(candidate.organizer_id ?? "");
      const sameSchedule =
        String(ev.event_date || "") === String(candidate.event_date || "") && sameTime(ev.event_time, candidate.event_time);
      return sameOrganizer || sameSchedule;
    }) || null
  );
}

export function duplicateEventMessage(ev) {
  const when = [ev?.event_date, ev?.event_time ? String(ev.event_time).slice(0, 5) : ""].filter(Boolean).join(" ");
  return `The event "${ev?.event_name}"${when ? ` (${when})` : ""} already exists and is not completed yet. You can create this event again once it is completed.`;
}

// Venues left blank are saved as "To be announced"; those never block another proposal.
const UNSET_VENUES = ["", "to be announced", "tba"];

// Another active event (pending or approved, not yet over) at the same venue whose hours overlap
// the candidate's. Venue names match ignoring capital letters and extra spaces.
// The database enforces the same rule (daet_program_venue_guard).
export function findVenueTimeConflict(events, candidate, now = new Date()) {
  const venue = normName(candidate?.venue);
  if (UNSET_VENUES.includes(venue) || !candidate?.event_time) return null;
  const win = getEventWindow(candidate);
  if (!win) return null;
  return (
    (events || []).find((ev) => {
      if (!ev || (candidate.id != null && String(ev.id) === String(candidate.id))) return false;
      if (normName(ev.venue) !== venue) return false;
      if (INACTIVE_EVENT_STATUSES.includes(norm(ev.status))) return false;
      const other = getEventWindow(ev);
      if (!other || other.end.getTime() <= now.getTime()) return false;
      return other.start.getTime() < win.end.getTime() && win.start.getTime() < other.end.getTime();
    }) || null
  );
}

export function venueConflictMessage(ev) {
  const time = formatTimeRange(ev);
  const when = [ev?.event_date, time].filter(Boolean).join(", ");
  return `The venue "${ev?.venue}" is already booked for "${ev?.event_name}"${when ? ` (${when})` : ""} at an overlapping time. Please choose another venue, date or time.`;
}

// True while the event's own date and time say it is happening (works for Rescheduled events too).
export function isEventHappeningNow(event, now = new Date()) {
  const win = getEventWindow(event);
  return Boolean(win && now >= win.start && now < win.end);
}

// ---- Registrations ----
const REFUNDED_VALUES = ["refunded", "approved", "refund approved", "refund_approved", "confirmed", "refund confirmed", "refund_confirmed", "completed", "processed", "sent"];

// A registration holds a slot while it is pending, resubmitted or confirmed and has not been refunded.
export function holdsSlot(reg) {
  const st = norm(reg?.registration_status) || "confirmed";
  if (!["confirmed", "pending", "resubmitted", "approved"].includes(st)) return false;
  return !REFUNDED_VALUES.includes(norm(reg?.refund_status));
}

export function countHeldSlots(regs, eventId) {
  return (regs || []).filter((r) => String(r.event_id) === String(eventId) && holdsSlot(r)).length;
}

export function maxSlotsOf(event) {
  const raw = event?.max_slots;
  if (raw === null || raw === undefined || raw === "") return null;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// Turns database errors raised by the booking triggers / unique indexes into friendly text.
export function bookingErrorMessage(err, fallback = "Something went wrong. Please try again.") {
  const code = String(err?.code || "");
  const msg = String(err?.message || "");
  if (code === "23505") {
    if (/event_registrations/i.test(msg) || /event_id/i.test(msg)) return "You are already registered for this event.";
    if (/email/i.test(msg)) return "This email address is already registered. Please sign in instead.";
    return "This record already exists.";
  }
  // Messages raised by our own triggers are written for end users.
  if (code === "P0001" && msg) return msg;
  return msg || fallback;
}
