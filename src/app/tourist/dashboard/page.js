"use client";

import { useState, useEffect, useMemo, useRef } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";
import ImageLightbox from "@/components/ui/ImageLightbox";
import { useFeedback } from "@/components/ui/Feedback";
import DashboardShell from "@/components/ui/DashboardShell";
import AccountSecurityCard from "@/components/ui/AccountSecurityCard";
import { FilePicker } from "@/components/ui/Attachments";
import EventCalendar from "@/components/ui/EventCalendar";
import { uploadAttachments, validateFiles, peso, regState } from "@/lib/eventHelpers";
import {
  withLiveStatus,
  useNow,
  formatTime,
  formatTimeRange,
  msUntilStart,
  DAY_MS,
  regTypeOf,
  REG_TYPE_LABEL,
  teamMembersOf,
  getLiveStatus,
} from "@/lib/eventSchedule";
import {
  normalizePhMobile,
  cleanPhoneTyping,
  PHONE_HINT,
  isWithinChangeDeadline,
  REFUND_CLOSED_MESSAGE,
  bookingErrorMessage,
} from "@/lib/bookingRules";
import LoadingScreen from "@/components/ui/LoadingScreen";
import { useTabHistory } from "@/lib/useTabHistory";

const TOURIST_TABS = ["my-events", "interested", "calendar", "notifications", "account", "settings"];

const EVENT_THUMB =
  "relative w-full md:w-56 h-44 md:h-40 flex-shrink-0 self-start rounded-xl overflow-hidden bg-stone-100 dark:bg-slate-800 border border-stone-200/80 dark:border-slate-700 group";

const TOURIST_REG_OVERRIDE_KEY = "daet_tourist_reg_overrides_v1";

const getImageUrl = (urlField) => {
  if (!urlField) return "";
  if (typeof urlField === "string") {
    if (urlField.startsWith("[")) {
      try {
        const parsed = JSON.parse(urlField);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed[0];
      } catch (e) {}
    }
    return urlField;
  }
  if (Array.isArray(urlField) && urlField.length > 0) {
    return urlField[0];
  }
  return "";
};

const norm = (s) => (typeof s === "string" || typeof s === "number" ? String(s).trim().toLowerCase() : "");

const toEventDateKey = (raw) => {
  if (!raw || typeof raw === "function" || typeof raw === "object") return "";
  const match = String(raw).trim().match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : "";
};

const findDuplicateEvents = (targetEvent, allEvents) => {
  if (!targetEvent || !Array.isArray(allEvents)) return [];
  const targetId = String(targetEvent.id);
  const targetName = norm(targetEvent.event_name);
  const targetDate = toEventDateKey(targetEvent.event_date || targetEvent.date);
  const targetVenue = norm(targetEvent.venue);

  return allEvents.filter((other) => {
    if (String(other.id) === targetId) return false;
    const otherStatus = norm(other.status);
    if (otherStatus === "rejected" || otherStatus === "cancelled") return false;

    const otherName = norm(other.event_name);
    const otherDate = toEventDateKey(other.event_date || other.date);
    const otherVenue = norm(other.venue);

    const sameName = Boolean(targetName && otherName && targetName === otherName);
    const sameDate = Boolean(targetDate && otherDate && targetDate === otherDate);
    const sameVenue = Boolean(targetVenue && otherVenue && targetVenue === otherVenue);

    return sameName || (sameDate && sameVenue);
  });
};

const parseEventActionMeta = (ev) => {
  if (!ev) return {};
  const raw = String(ev.rejection_reason || "");
  const contactMatch = raw.match(/\[CONTACT:\s*([^\]]+)\]/i);
  const reschedMatch = raw.match(/\[RESCHEDULE:\s*([^\]]+)\]/i);
  const cleanReason = raw
    .replace(/\[CONTACT:\s*([^\]]+)\]/gi, "")
    .replace(/\[RESCHEDULE:\s*([^\]]+)\]/gi, "")
    .trim();

  const parsedSchedule = {};
  if (reschedMatch && reschedMatch[1]) {
    const parts = reschedMatch[1].split("|").map((p) => p.trim());
    parts.forEach((part) => {
      if (part.startsWith("date=")) parsedSchedule.reschedule_date = part.slice(5);
      if (part.startsWith("end_date=")) parsedSchedule.reschedule_end_date = part.slice(9);
      if (part.startsWith("time=")) parsedSchedule.reschedule_time = part.slice(5);
      if (part.startsWith("end_time=")) parsedSchedule.reschedule_end_time = part.slice(9);
    });
  }

  return {
    organizer_contact_info:
      ev.organizer_contact_info || (contactMatch ? contactMatch[1].trim() : ""),
    reschedule_date: ev.reschedule_date || parsedSchedule.reschedule_date || "",
    reschedule_end_date: ev.reschedule_end_date || parsedSchedule.reschedule_end_date || "",
    reschedule_time: ev.reschedule_time || parsedSchedule.reschedule_time || "",
    reschedule_end_time: ev.reschedule_end_time || parsedSchedule.reschedule_end_time || "",
    action_reason: ev.reschedule_reason || cleanReason,
  };
};

const parseOrganizerPaymentDetails = (ev) => {
  if (!ev) {
    return {
      onlineDetails: "",
      bankName: "",
      bankAccountName: "",
      bankAccountNumber: "",
      hasBank: false,
      hasOnline: false,
    };
  }

  const rawOnline = String(ev.online_payment_details || "");
  const lines = rawOnline.split(/\r?\n/);

  let parsedBankName = "";
  let parsedAccountName = "";
  let parsedAccountNumber = "";
  const remainingLines = [];

  lines.forEach((line) => {
    const trimmed = line.trim();
    const bankLineMatch = trimmed.match(
      /^Bank Payment\s*[—-]\s*Bank:\s*([^|]+)\|\s*Account Name:\s*([^|]+)\|\s*Account Number:\s*(.+)$/i
    );
    if (bankLineMatch) {
      parsedBankName = bankLineMatch[1].trim();
      parsedAccountName = bankLineMatch[2].trim();
      parsedAccountNumber = bankLineMatch[3].trim();
    } else if (trimmed) {
      remainingLines.push(trimmed);
    }
  });

  const bankName = String(ev.bank_name || parsedBankName || "").trim();
  const bankAccountName = String(ev.bank_account_name || parsedAccountName || "").trim();
  const bankAccountNumber = String(ev.bank_account_number || parsedAccountNumber || "").trim();
  const onlineDetails = remainingLines.join("\n").trim();

  return {
    onlineDetails,
    bankName,
    bankAccountName,
    bankAccountNumber,
    hasBank: Boolean(bankName || bankAccountName || bankAccountNumber),
    hasOnline: Boolean(onlineDetails),
  };
};

const resolveRegistrationSerial = (r) => {
  if (!r) return "";
  if (r.serial_id) return String(r.serial_id);
  if (r.ticket_serial) return String(r.ticket_serial);
  if (r.serial_number) return String(r.serial_number);
  if (regState(r) === "confirmed" && r.id != null) {
    const evPart = String(r.event_id || "0").replace(/[^a-zA-Z0-9]/g, "").slice(0, 4).toUpperCase() || "EV";
    const idPart = String(r.id).replace(/[^a-zA-Z0-9]/g, "").slice(-6).toUpperCase().padStart(6, "0");
    return `DAET-${evPart}-${idPart}`;
  }
  return "";
};

const cleanRegRejectionReason = (raw) => {
  if (!raw) return "";
  return String(raw)
    .replace(/\[REFUND:\s*[^\]]+\]/gi, "")
    .replace(/\[RESCHEDULE_CHOICE:\s*[^\]]+\]/gi, "")
    .trim();
};

const parseRegSyncMeta = (r) => {
  const raw = String(r?.rejection_reason || "");
  const refundMatch = raw.match(/\[REFUND:\s*([^\]]+)\]/i);
  const choiceMatch = raw.match(/\[RESCHEDULE_CHOICE:\s*([^\]]+)\]/i);
  return {
    refundTag: refundMatch ? norm(refundMatch[1]) : "",
    choiceTag: choiceMatch ? norm(choiceMatch[1]) : "",
  };
};

const buildFallbackSyncReason = (existingReason, { refundTag, choiceTag } = {}) => {
  const base = cleanRegRejectionReason(existingReason);
  const existingMeta = parseRegSyncMeta({ rejection_reason: existingReason });
  const nextRefund = refundTag !== undefined ? refundTag : existingMeta.refundTag;
  const nextChoice = choiceTag !== undefined ? choiceTag : existingMeta.choiceTag;
  const tags = [];
  if (nextRefund) tags.push(`[REFUND:${nextRefund.toUpperCase()}]`);
  if (nextChoice) tags.push(`[RESCHEDULE_CHOICE:${nextChoice}]`);
  const merged = [base, ...tags].filter(Boolean).join(" ").trim();
  return merged || null;
};

const resolveRescheduleChoice = (r) => {
  if (!r) return "";
  if (r.reschedule_choice) return norm(r.reschedule_choice);
  return parseRegSyncMeta(r).choiceTag;
};

const isTouristRefundConfirmed = (r) => {
  if (!r) return false;
  const meta = parseRegSyncMeta(r);
  const choice = resolveRescheduleChoice(r);
  return (
    r.tourist_refund_confirmed === true ||
    norm(r.tourist_refund_confirmed) === "true" ||
    Boolean(r.tourist_refund_confirmed_at) ||
    choice === "refund_confirmed" ||
    meta.refundTag === "confirmed" ||
    meta.refundTag === "tourist_confirmed"
  );
};

const resolveRefundState = (r) => {
  if (!r) return "none";
  const raw = norm(r.refund_status);
  const regRaw = norm(r.registration_status);
  const meta = parseRegSyncMeta(r);
  const choice = resolveRescheduleChoice(r);
  if (
    raw === "refunded" ||
    raw === "approved" ||
    raw === "refund approved" ||
    raw === "refund_approved" ||
    raw === "confirmed" ||
    raw === "refund confirmed" ||
    raw === "refund_confirmed" ||
    raw === "completed" ||
    raw === "processed" ||
    raw === "sent" ||
    regRaw === "refunded" ||
    regRaw === "refund approved" ||
    meta.refundTag === "refunded" ||
    meta.refundTag === "approved" ||
    meta.refundTag === "confirmed" ||
    meta.refundTag === "tourist_confirmed" ||
    r.refund_confirmed === true ||
    norm(r.refund_confirmed) === "true" ||
    r.organizer_refund_confirmed === true ||
    norm(r.organizer_refund_confirmed) === "true" ||
    Boolean(r.refunded_at) ||
    Boolean(r.refund_approved_at) ||
    isTouristRefundConfirmed(r)
  ) {
    return "refunded";
  }
  if (
    raw === "requested" ||
    raw === "refund requested" ||
    raw === "refund_requested" ||
    raw === "pending" ||
    raw === "pending refund" ||
    regRaw === "refund requested" ||
    meta.refundTag === "requested" ||
    choice === "refund_requested"
  ) {
    return "requested";
  }
  return "none";
};

// "confirmed" once the tourist has marked themselves present (only tourists can record attendance).
// Older rows may still say "Marked" from the previous two-step flow; it counts as present too.
const resolveAttendanceState = (r) => {
  if (!r) return "unmarked";
  const raw = norm(r.attendance_status);
  if (
    ["present", "confirmed", "marked", "checked_in", "pending_confirmation"].includes(raw) ||
    r.attendance_confirmed === true ||
    r.organizer_confirmed_attendance === true ||
    r.tourist_checked_in === true ||
    Boolean(r.checked_in_at)
  ) {
    return "confirmed";
  }
  return "unmarked";
};

// Fields that must always come from the database, never from the browser override cache.
const SERVER_ONLY_FIELDS = ["attendance_status", "checked_in_at", "reschedule_choice", "reschedule_responded_at"];
const stripServerOnly = (ov) => {
  const next = { ...ov };
  SERVER_ONLY_FIELDS.forEach((k) => delete next[k]);
  return next;
};

const isMissingColumnError = (err) => {
  const msg = norm(err?.message || "");
  const code = String(err?.code || "");
  return code === "PGRST204" || msg.includes("column") || msg.includes("schema cache");
};

const getPhase = (status) => {
  const st = norm(status);
  if (st === "cancelled") return "Cancelled";
  if (st === "ongoing") return "Ongoing";
  if (st === "completed") return "Completed";
  if (st === "rescheduled") return "Rescheduled";
  return "Upcoming";
};

const phaseBadge = {
  Upcoming: "bg-sky-50 text-sky-800 border border-sky-200/70 dark:bg-sky-950/60 dark:text-sky-300 dark:border-sky-800/70",
  Ongoing: "bg-emerald-50 text-emerald-800 border border-emerald-200/70 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800/70",
  Rescheduled: "bg-amber-50 text-amber-800 border border-amber-200/70 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800/70",
  Cancelled: "bg-rose-50 text-rose-700 border border-rose-200/70 dark:bg-rose-950/60 dark:text-rose-300 dark:border-rose-800/70",
  Completed: "bg-stone-100 text-slate-700 border border-stone-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700",
};

const formatDate = (v) => {
  if (!v) return "TBA";
  const d = /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T00:00:00`) : new Date(v);
  return isNaN(d.getTime())
    ? v
    : d.toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" });
};

export default function TouristDashboardPage() {
  const router = useRouter();
  const { notify, confirm: askConfirm, feedbackUI } = useFeedback();

  const [activeTab, setActiveTab] = useState("my-events");
  useTabHistory(activeTab, setActiveTab, TOURIST_TABS);

  const [user, setUser] = useState(null);
  const [profile, setProfile] = useState(null);
  const [loading, setLoading] = useState(true);
  const [rawRegistrations, setRegistrations] = useState([]);
  const [regOverrides, setRegOverrides] = useState(() => {
    // The database now stores every field, so old browser copies are discarded: they could hide
    // later changes (for example an approved reschedule still showing as "Reschedule Requested").
    if (typeof window !== "undefined") {
      try {
        window.localStorage.removeItem(TOURIST_REG_OVERRIDE_KEY);
      } catch (e) {}
    }
    return {};
  });
  // Bookings are shown exactly as the database has them.
  const registrations = rawRegistrations;
  const [rawEventsMap, setEventsMap] = useState({});
  const [rawAllEvents, setRawAllEvents] = useState([]);
  const [interestedRaw, setInterestedRaw] = useState([]);
  const now = useNow(30000);
  const syncInFlightRef = useRef(false);
  const userIdRef = useRef(null);

  const [dismissedNotifs, setDismissedNotifs] = useState(new Set());
  const [hiddenCancelledIds, setHiddenCancelledIds] = useState(() => new Set());
  const [calendarSelectedEvent, setCalendarSelectedEvent] = useState(null);
  const [busyCheckInId, setBusyCheckInId] = useState(null);
  const [busyScheduleChoiceId, setBusyScheduleChoiceId] = useState(null);
  const [copiedSerialId, setCopiedSerialId] = useState("");

  const [isEditingProfile, setIsEditingProfile] = useState(false);
  const [savingProfile, setSavingProfile] = useState(false);
  const [editProfileForm, setEditProfileForm] = useState({
    full_name: "",
    contact_number: "",
    age: "",
    sex: "",
    civil_status: "",
    address: "",
  });

  const eventsMap = useMemo(() => {
    const live = {};
    Object.entries(rawEventsMap).forEach(([id, ev]) => {
      live[id] = withLiveStatus(ev, now);
    });
    return live;
  }, [rawEventsMap, now]);

  const allEvents = useMemo(
    () => rawAllEvents.map((ev) => withLiveStatus(ev, now)),
    [rawAllEvents, now]
  );

  const interestedEvents = useMemo(
    () => interestedRaw.map((ev) => withLiveStatus(ev, now)),
    [interestedRaw, now]
  );

  const [eventsFetchOk, setEventsFetchOk] = useState(true);
  const [viewerSrc, setViewerSrc] = useState(null);

  const [resubmitReg, setResubmitReg] = useState(null);
  const [resubForm, setResubForm] = useState({ method: "cash", reference: "" });
  const [resubProof, setResubProof] = useState([]);
  const [resubSaving, setResubSaving] = useState(false);

  const persistRegOverride = (regId, patch) => {
    setRegOverrides((prev) => {
      const key = String(regId);
      const next = { ...prev, [key]: { ...(prev[key] || {}), ...patch } };
      try {
        window.localStorage.setItem(TOURIST_REG_OVERRIDE_KEY, JSON.stringify(next));
      } catch (e) {}
      return next;
    });
  };

  const clearRegOverride = (regId) => {
    setRegOverrides((prev) => {
      const key = String(regId);
      if (!prev || !prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      try {
        window.localStorage.setItem(TOURIST_REG_OVERRIDE_KEY, JSON.stringify(next));
      } catch (e) {}
      return next;
    });
  };

  const reconcileRegOverrides = (rows) => {
    setRegOverrides((prev) => {
      if (!prev || Object.keys(prev).length === 0) return prev;
      let changed = false;
      const next = { ...prev };
      rows.forEach((row) => {
        const key = String(row.id);
        const cached = next[key];
        if (!cached) return;

        const updated = { ...cached };
        let entryChanged = false;

        const liveStatus = norm(row.registration_status);
        const cachedStatus = norm(updated.registration_status);
        if (
          (cachedStatus === "resubmitted" || cachedStatus === "pending") &&
          (liveStatus === "confirmed" || liveStatus === "rejected")
        ) {
          delete updated.registration_status;
          entryChanged = true;
        }

        const liveRefund = resolveRefundState(row);
        const cachedRefund = resolveRefundState(updated);
        if (liveRefund === "refunded" && cachedRefund !== "refunded") {
          delete updated.refund_status;
          delete updated.refund_requested_at;
          if (norm(updated.reschedule_choice) === "refund_requested") {
            delete updated.reschedule_choice;
          }
          entryChanged = true;
        } else if (
          liveRefund !== "refunded" &&
          (cachedRefund === "refunded" || isTouristRefundConfirmed(updated))
        ) {
          delete updated.refund_status;
          delete updated.refunded_at;
          delete updated.refund_confirmed;
          delete updated.tourist_refund_confirmed;
          delete updated.tourist_refund_confirmed_at;
          if (norm(updated.reschedule_choice) === "refund_confirmed") {
            delete updated.reschedule_choice;
          }
          entryChanged = true;
        } else if (liveRefund === "requested" && updated.refund_status) {
          delete updated.refund_status;
          delete updated.refund_requested_at;
          if (norm(updated.reschedule_choice) === "refund_requested") {
            delete updated.reschedule_choice;
          }
          entryChanged = true;
        }

        if (isTouristRefundConfirmed(row) && isTouristRefundConfirmed(updated)) {
          delete updated.tourist_refund_confirmed;
          delete updated.tourist_refund_confirmed_at;
          if (norm(updated.reschedule_choice) === "refund_confirmed") {
            delete updated.reschedule_choice;
          }
          entryChanged = true;
        }

        if (resolveAttendanceState(row) === "confirmed" && updated.attendance_status) {
          delete updated.attendance_status;
          delete updated.checked_in_at;
          entryChanged = true;
        }

        if (entryChanged) {
          changed = true;
          if (Object.keys(updated).length === 0) {
            delete next[key];
          } else {
            next[key] = updated;
          }
        }
      });

      if (changed) {
        try {
          window.localStorage.setItem(TOURIST_REG_OVERRIDE_KEY, JSON.stringify(next));
        } catch (e) {}
        return next;
      }
      return prev;
    });
  };

  const updateRegistrationWithFallback = async (regId, ownerId, candidatePayloads) => {
    let lastError = null;
    for (const payload of candidatePayloads) {
      const { error } = await supabase
        .from("event_registrations")
        .update(payload)
        .eq("id", regId)
        .eq("user_id", ownerId);

      if (!error) return null;
      lastError = error;
      if (!isMissingColumnError(error)) return error;
    }
    return lastError;
  };

  const handleCopySerial = async (serialText, label = "Serial ID") => {
    if (!serialText) return;
    try {
      await navigator.clipboard.writeText(serialText);
      setCopiedSerialId(serialText);
      setTimeout(() => setCopiedSerialId(""), 2000);
    } catch (e) {
      notify(`${label}: ${serialText}`, "info");
    }
  };

  const startEditingProfile = () => {
    const rawSex = profile?.sex || profile?.gender || "";
    const rawCivil = profile?.civil_status || "";
    setEditProfileForm({
      full_name: profile?.full_name || "",
      contact_number: profile?.contact_number || profile?.phone_number || profile?.phone || "",
      age: profile?.age != null && profile?.age !== "" ? String(profile.age) : "",
      sex: ["Male", "Female"].includes(rawSex) ? rawSex : "",
      civil_status: ["Single", "Married", "Widowed", "Separated"].includes(rawCivil) ? rawCivil : "",
      address: profile?.home_address || profile?.address || "",
    });
    setIsEditingProfile(true);
  };

  const handleSaveProfile = async (e) => {
    e.preventDefault();
    if (!user?.id) return;

    const trimmedName = editProfileForm.full_name.trim();
    const cleanPhone = normalizePhMobile(editProfileForm.contact_number);
    const parsedAge = parseInt(editProfileForm.age, 10);

    if (!trimmedName) {
      return notify("Please enter your full name.");
    }
    if (!editProfileForm.age || isNaN(parsedAge) || parsedAge < 13 || parsedAge > 120) {
      return notify("Please enter a valid age (13 to 120).");
    }
    if (!["Male", "Female"].includes(editProfileForm.sex)) {
      return notify("Please select your sex / gender.");
    }
    if (cleanPhone === null) {
      return notify(`Please enter a valid Philippine mobile number (${PHONE_HINT}).`);
    }

    setSavingProfile(true);
    try {
      const updatePayload = {
        full_name: trimmedName,
        contact_number: cleanPhone || null,
        age: parsedAge,
        sex: editProfileForm.sex,
        civil_status: editProfileForm.civil_status || null,
        address: editProfileForm.address.trim() || null,
      };

      const { data: updatedProfile, error } = await supabase
        .from("profiles")
        .update(updatePayload)
        .eq("id", user.id)
        .select()
        .single();

      if (error) throw error;

      if (trimmedName !== (profile?.full_name || "")) {
        await supabase.auth.updateUser({
          data: { full_name: trimmedName },
        });
      }

      setProfile((prev) => ({ ...(prev || {}), ...(updatedProfile || updatePayload) }));
      setIsEditingProfile(false);
      notify("Profile details updated successfully.", "info");
    } catch (err) {
      console.error("Update tourist profile error:", err);
      notify("Error updating profile: " + (err.message || "Unknown error"));
    } finally {
      setSavingProfile(false);
    }
  };

  const fetchData = async (silent = false) => {
    if (silent && syncInFlightRef.current) return;
    syncInFlightRef.current = true;
    if (!silent) setLoading(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();

      if (!session?.user) {
        router.replace("/login");
        return;
      }

      userIdRef.current = session.user.id;
      setUser(session.user);

      const { data: userProfile } = await supabase
        .from("profiles")
        .select("*")
        .eq("id", session.user.id)
        .single();

      // Keep the account details already shown if this refresh could not reach the server.
      if (userProfile) setProfile(userProfile);

      const { data: allProgramsData } = await supabase
        .from("tourism_programs")
        .select("*")
        .order("created_at", { ascending: false });

      setRawAllEvents(allProgramsData || []);

      const { data: regsData, error: regErr } = await supabase
        .from("event_registrations")
        .select("*")
        .eq("user_id", session.user.id)
        .order("created_at", { ascending: false });

      if (regErr) {
        console.error("Error fetching registrations:", regErr.message);
      }

      const userRegs = regsData || [];
      reconcileRegOverrides(userRegs);
      setRegistrations(userRegs);

      const eventIds = [...new Set(userRegs.map((r) => r.event_id))];
      if (eventIds.length > 0) {
        const { data: eventsData, error: evErr } = await supabase
          .from("tourism_programs")
          .select("*")
          .in("id", eventIds);

        setEventsFetchOk(!evErr);

        const map = {};
        (eventsData || []).forEach((ev) => {
          map[ev.id] = ev;
        });
        setEventsMap(map);
      } else {
        setEventsMap({});
      }

      const { data: interestRows, error: interestErr } = await supabase
        .from("interested_events")
        .select("event_id")
        .eq("user_id", session.user.id);
      if (interestErr) console.warn("Interested events warning:", interestErr.message);

      const interestedIds = (interestRows || []).map((r) => r.event_id);
      if (interestedIds.length > 0) {
        const { data: interestedData } = await supabase
          .from("tourism_programs")
          .select("*")
          .in("id", interestedIds);
        setInterestedRaw((interestedData || []).filter((ev) => norm(ev.status) !== "cancelled"));
      } else {
        setInterestedRaw([]);
      }
    } catch (err) {
      console.error("Dashboard data load error:", err);
    } finally {
      syncInFlightRef.current = false;
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchData();

    const channel = supabase
      .channel("tourist-dashboard-realtime")
      .on("postgres_changes", { event: "*", schema: "public", table: "tourism_programs" }, (payload) => {
        if (payload?.eventType === "UPDATE" && payload.new?.id != null) {
          const updatedEvent = payload.new;
          setEventsMap((prev) =>
            prev[updatedEvent.id]
              ? { ...prev, [updatedEvent.id]: { ...prev[updatedEvent.id], ...updatedEvent } }
              : prev
          );
          setRawAllEvents((prev) =>
            prev.map((ev) => (String(ev.id) === String(updatedEvent.id) ? { ...ev, ...updatedEvent } : ev))
          );
          setInterestedRaw((prev) =>
            norm(updatedEvent.status) === "cancelled"
              ? prev.filter((ev) => String(ev.id) !== String(updatedEvent.id))
              : prev.map((ev) => (String(ev.id) === String(updatedEvent.id) ? { ...ev, ...updatedEvent } : ev))
          );
        }
        fetchData(true);
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "event_registrations" }, (payload) => {
        const activeUserId = userIdRef.current;
        if (payload?.eventType === "UPDATE" && payload.new?.id != null) {
          const updatedRow = payload.new;
          if (!activeUserId || String(updatedRow.user_id) === String(activeUserId)) {
            reconcileRegOverrides([updatedRow]);
            setRegistrations((prev) =>
              prev.map((r) => (String(r.id) === String(updatedRow.id) ? { ...r, ...updatedRow } : r))
            );
          }
        } else if (payload?.eventType === "DELETE" && payload.old?.id != null) {
          const deletedId = String(payload.old.id);
          clearRegOverride(deletedId);
          setRegistrations((prev) => prev.filter((r) => String(r.id) !== deletedId));
        }
        fetchData(true);
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "interested_events" }, () => fetchData(true))
      .subscribe();

    const pollInterval = setInterval(() => {
      if (document.visibilityState === "visible") fetchData(true);
    }, 15000);

    const onVisible = () => {
      if (document.visibilityState === "visible") fetchData(true);
    };
    const onFocus = () => fetchData(true);
    const onOnline = () => fetchData(true);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onFocus);
    window.addEventListener("online", onOnline);

    return () => {
      clearInterval(pollInterval);
      supabase.removeChannel(channel);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("online", onOnline);
    };
  }, []);

  const handleLogout = async () => {
    await supabase.auth.signOut();
    router.push("/programs");
  };

  const handleCancelRegistration = async (registrationId) => {
    const reg = registrations.find((r) => r.id === registrationId);
    const eventName = eventsMap[reg?.event_id]?.event_name || "this event";

    const ok = await askConfirm({
      title: "Cancel your registration?",
      message: `You will be removed from the participant list of "${eventName}".`,
      confirmLabel: "Yes, cancel registration",
      cancelLabel: "Keep registration",
      tone: "danger",
    });
    if (!ok) return;

    try {
      const { error } = await supabase
        .from("event_registrations")
        .delete()
        .eq("id", registrationId)
        .eq("user_id", user.id);

      if (error) throw error;

      clearRegOverride(registrationId);
      setRegistrations((prev) => prev.filter((r) => r.id !== registrationId));
      await fetchData(true);
    } catch (err) {
      console.error("Cancel registration error:", err);
      notify("Error cancelling registration: " + err.message);
    }
  };

  // Reads the registration again from the database so a decision is never made on a stale screen.
  const fetchFreshRegistration = async (regId) => {
    const { data, error } = await supabase
      .from("event_registrations")
      .select("*")
      .eq("id", regId)
      .eq("user_id", user.id)
      .maybeSingle();
    if (error) throw error;
    return data;
  };

  const applyServerRow = (row) => {
    if (!row) return;
    reconcileRegOverrides([row]);
    setRegistrations((prev) => prev.map((r) => (String(r.id) === String(row.id) ? { ...r, ...row } : r)));
  };

  // A tourist answers a schedule change exactly once: continue, or request a refund.
  const hasDecided = (r) => Boolean(resolveRescheduleChoice(r)) || resolveRefundState(r) !== "none";

  const handleContinueRescheduledEvent = async (reg) => {
    if (busyScheduleChoiceId) return;
    const event = eventsMap[reg.event_id] || {};
    if (hasDecided(reg)) {
      notify("You have already responded to this schedule change.", "info");
      return;
    }
    const ok = await askConfirm({
      title: "Continue with the rescheduled date?",
      message: `Confirm that you will still attend "${event.event_name || "this event"}" on ${formatDate(event.event_date || event.date)}${formatTimeRange(event) ? ` (${formatTimeRange(event)})` : ""}? Your Serial ID remains active. This choice is final.`,
      confirmLabel: "Yes, continue attending",
    });
    if (!ok) return;

    setBusyScheduleChoiceId(reg.id);
    try {
      const fresh = await fetchFreshRegistration(reg.id);
      if (!fresh) throw new Error("This registration no longer exists. Please refresh the page.");
      if (hasDecided(fresh)) {
        applyServerRow(fresh);
        notify("You have already responded to this schedule change.", "info");
        return;
      }

      // Only updates the row while no decision is stored, so two clicks / tabs cannot both win.
      const { data: updatedRows, error } = await supabase
        .from("event_registrations")
        .update({ reschedule_choice: "continued", reschedule_responded_at: new Date().toISOString() })
        .eq("id", reg.id)
        .eq("user_id", user.id)
        .is("reschedule_choice", null)
        .select();
      if (error) throw error;
      if (!updatedRows || updatedRows.length === 0) {
        applyServerRow(await fetchFreshRegistration(reg.id));
        notify("You have already responded to this schedule change.", "info");
        return;
      }

      applyServerRow(updatedRows[0]);
      notify("Confirmed! You remain on the official attendee list for the new schedule.", "info");
      await fetchData(true);
    } catch (err) {
      console.error("Continue rescheduled event error:", err);
      notify("Error saving your choice: " + bookingErrorMessage(err, "Unknown error"));
    } finally {
      setBusyScheduleChoiceId(null);
    }
  };

  const handleRequestRefund = async (reg) => {
    if (busyScheduleChoiceId) return;
    const event = eventsMap[reg.event_id] || {};
    if (!event.is_paid) return;
    const eventCancelled = norm(event.status) === "cancelled";

    // On a cancelled event only an existing refund blocks a new request; on a rescheduled one any decision does.
    const isBlocked = (r) => (eventCancelled ? resolveRefundState(r) !== "none" : hasDecided(r));
    if (isBlocked(reg)) {
      notify("You have already responded to this event change.", "info");
      return;
    }
    // Cancelled events can always be refunded; otherwise refunds close 48 hours before the start.
    if (!eventCancelled && isWithinChangeDeadline(event, new Date())) {
      notify(REFUND_CLOSED_MESSAGE, "info");
      return;
    }

    const actionMeta = parseEventActionMeta(event);
    const serialId = resolveRegistrationSerial(reg);
    const contactText = actionMeta.organizer_contact_info || event.organizer_name || "the event organizer";

    const ok = await askConfirm({
      title: "Request a refund for this event?",
      message: `Your refund request will be flagged for "${event.event_name || "this event"}". Please contact ${contactText} and provide your Serial ID${serialId ? ` (${serialId})` : ""} so the organizer can verify and process your refund. This choice is final.`,
      confirmLabel: "Submit refund request",
      tone: "danger",
    });
    if (!ok) return;

    setBusyScheduleChoiceId(reg.id);
    try {
      const fresh = await fetchFreshRegistration(reg.id);
      if (!fresh) throw new Error("This registration no longer exists. Please refresh the page.");
      if (isBlocked(fresh)) {
        applyServerRow(fresh);
        notify("You have already responded to this event change.", "info");
        return;
      }
      if (!eventCancelled && isWithinChangeDeadline(event, new Date())) {
        notify(REFUND_CLOSED_MESSAGE, "info");
        return;
      }

      // Only updates while no refund (and, for a reschedule, no decision) is stored - no double requests.
      let query = supabase
        .from("event_registrations")
        .update({
          refund_status: "Requested",
          refund_requested_at: new Date().toISOString(),
          reschedule_choice: "refund_requested",
        })
        .eq("id", reg.id)
        .eq("user_id", user.id)
        .or("refund_status.is.null,refund_status.eq.");
      if (!eventCancelled) query = query.is("reschedule_choice", null);
      const { data: updatedRows, error } = await query.select();
      if (error) throw error;
      if (!updatedRows || updatedRows.length === 0) {
        applyServerRow(await fetchFreshRegistration(reg.id));
        notify("You have already responded to this event change.", "info");
        return;
      }

      applyServerRow(updatedRows[0]);
      notify(
        `Refund request recorded. Contact ${contactText} with Serial ID ${serialId || "on your ticket"} to complete your refund.`,
        "info"
      );
      await fetchData(true);
    } catch (err) {
      console.error("Request refund error:", err);
      notify("Error requesting refund: " + bookingErrorMessage(err, "Unknown error"));
    } finally {
      setBusyScheduleChoiceId(null);
    }
  };

  const handleConfirmRefundReceived = async (reg) => {
    const event = eventsMap[reg.event_id] || {};
    const serialId = resolveRegistrationSerial(reg);

    const ok = await askConfirm({
      title: "Confirm refund received?",
      message: `Confirm that you have received your refund for "${event.event_name || "this event"}"${serialId ? ` (Serial ID: ${serialId})` : ""}?`,
      confirmLabel: "Yes, I received my refund",
    });
    if (!ok) return;

    setBusyScheduleChoiceId(reg.id);
    const nowIso = new Date().toISOString();
    const patch = {
      tourist_refund_confirmed: true,
      tourist_refund_confirmed_at: nowIso,
      reschedule_choice: "refund_confirmed",
    };
    const fallbackReason = buildFallbackSyncReason(reg.rejection_reason, {
      refundTag: "confirmed",
      choiceTag: "refund_confirmed",
    });

    try {
      const error = await updateRegistrationWithFallback(reg.id, user.id, [
        patch,
        { tourist_refund_confirmed: true, reschedule_choice: "refund_confirmed" },
        { tourist_refund_confirmed: true },
        { reschedule_choice: "refund_confirmed" },
        { rejection_reason: fallbackReason },
      ]);

      if (error && !isMissingColumnError(error)) throw error;

      persistRegOverride(reg.id, patch);
      setRegistrations((prev) => prev.map((r) => (r.id === reg.id ? { ...r, ...patch } : r)));
      notify("Refund receipt confirmed!", "info");
      await fetchData(true);
    } catch (err) {
      console.error("Confirm refund received error:", err);
      notify("Error confirming refund: " + (err.message || "Unknown error"));
    } finally {
      setBusyScheduleChoiceId(null);
    }
  };

  // Tourists record their own attendance. It can be marked once and is not undone.
  const handleTouristCheckIn = async (reg) => {
    if (busyCheckInId) return;
    const event = eventsMap[reg.event_id] || {};
    if (resolveAttendanceState(reg) === "confirmed") {
      notify("You are already marked present for this event.", "info");
      return;
    }
    const serialId = resolveRegistrationSerial(reg);
    const ok = await askConfirm({
      title: "Mark yourself present at this event?",
      message: `Confirm that you are attending "${event.event_name || "this event"}"${serialId ? ` with Serial ID ${serialId}` : ""}. Your attendance is recorded right away and cannot be changed afterwards.`,
      confirmLabel: "Yes, I am present",
    });
    if (!ok) return;

    setBusyCheckInId(reg.id);
    try {
      const { data: updatedRows, error } = await supabase
        .from("event_registrations")
        .update({ attendance_status: "Present", checked_in_at: new Date().toISOString() })
        .eq("id", reg.id)
        .eq("user_id", user.id)
        .is("attendance_status", null)
        .select();

      if (error) {
        if (isMissingColumnError(error)) {
          console.error("Attendance columns are missing - run the booking integrity migration.", error);
          throw new Error("Attendance cannot be saved right now. Please contact the event organizer.");
        }
        throw error;
      }
      if (!updatedRows || updatedRows.length === 0) {
        applyServerRow(await fetchFreshRegistration(reg.id));
        notify("Your attendance was already recorded for this event.", "info");
        return;
      }

      applyServerRow(updatedRows[0]);
      notify("You are marked present. Show your Serial ID at the venue if asked.", "info");
      await fetchData(true);
    } catch (err) {
      console.error("Tourist check-in error:", err);
      notify("Error recording attendance: " + bookingErrorMessage(err, "Unknown error"));
    } finally {
      setBusyCheckInId(null);
    }
  };

  const openResubmit = (reg) => {
    const ev = eventsMap[reg.event_id] || {};
    const meta = parseOrganizerPaymentDetails(ev);
    const wasOnline = (reg.payment_method || "").toLowerCase() === "online";
    const defaultDigital = meta.hasBank && !meta.hasOnline ? "bank" : "online";
    setResubForm({
      method: wasOnline ? defaultDigital : "cash",
      reference: reg.payment_reference || "",
    });
    setResubProof([]);
    setResubmitReg(reg);
  };

  const handleResubmit = async () => {
    const reg = resubmitReg;
    const event = eventsMap[reg.event_id] || {};
    const isDigitalPayment = resubForm.method === "online" || resubForm.method === "bank";
    const method = isDigitalPayment ? "Online" : "Cash";

    if (event.is_paid && isDigitalPayment && !resubForm.reference.trim() && resubProof.length === 0 && !reg.payment_proof_url) {
      return notify(
        resubForm.method === "bank"
          ? "For bank payments, please enter your payment reference number or attach a screenshot of your receipt."
          : "For online payments, please enter your payment reference number or attach a screenshot of your receipt."
      );
    }
    const proofError = validateFiles(resubProof);
    if (proofError) return notify(proofError);

    setResubSaving(true);
    try {
      let proofUrl = reg.payment_proof_url || null;
      if (isDigitalPayment && resubProof.length > 0) {
        const [uploaded] = await uploadAttachments(resubProof, "payment-proofs", { private: true });
        proofUrl = uploaded.url;
      }

      const basePatch = {
        payment_method: method,
        payment_reference: isDigitalPayment ? resubForm.reference.trim() || null : null,
        payment_proof_url: isDigitalPayment ? proofUrl : null,
        rejection_reason: null,
      };

      let { data: updatedRows, error } = await supabase
        .from("event_registrations")
        .update({
          ...basePatch,
          registration_status: "Resubmitted",
        })
        .eq("id", reg.id)
        .eq("user_id", user.id)
        .select();

      if (error && norm(error.message).includes("check")) {
        ({ data: updatedRows, error } = await supabase
          .from("event_registrations")
          .update({
            ...basePatch,
            registration_status: "Pending",
          })
          .eq("id", reg.id)
          .eq("user_id", user.id)
          .select());
      }

      if (error) throw error;
      if (!updatedRows || updatedRows.length === 0) {
        throw new Error("Your resubmission could not be saved. Please refresh the page and try again.");
      }

      const savedRow = updatedRows[0];
      persistRegOverride(reg.id, savedRow);
      setRegistrations((prev) => prev.map((r) => (r.id === reg.id ? { ...r, ...savedRow } : r)));
      setResubmitReg(null);
      notify("Registration resubmitted! Waiting for the organizer to verify your payment.", "info");
      await fetchData(true);
    } catch (err) {
      console.error("Resubmit registration error:", err);
      notify("Error resubmitting registration: " + (err.message || "Unknown error"));
    } finally {
      setResubSaving(false);
    }
  };

  const dismissNotification = (id) => {
    setDismissedNotifs((prev) => {
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  };

  const visibleRegistrations = registrations.filter((reg) => {
    const ev = eventsMap[reg.event_id];
    if (!ev) return !eventsFetchOk;
    if (norm(ev.status) === "cancelled" && hiddenCancelledIds.has(String(reg.id))) return false;
    return true;
  });

  const duplicatesByEventId = useMemo(() => {
    const map = new Map();
    allEvents.forEach((ev) => {
      const matches = findDuplicateEvents(ev, allEvents);
      if (matches.length > 0) map.set(String(ev.id), matches);
    });
    return map;
  }, [allEvents]);

  const removeInterest = async (eventId) => {
    if (!user?.id) return;
    const { error } = await supabase.from("interested_events").delete().eq("user_id", user.id).eq("event_id", eventId);
    if (error) {
      console.error("Remove interest error:", error);
      notify("Could not remove this event: " + error.message);
      return;
    }
    setInterestedRaw((prev) => prev.filter((ev) => String(ev.id) !== String(eventId)));
  };

  const upcomingInterested = interestedEvents
    .filter((ev) => getPhase(ev.status) !== "Completed" && norm(ev.status) !== "cancelled")
    .sort((a, b) => (msUntilStart(a, now) ?? Infinity) - (msUntilStart(b, now) ?? Infinity));

  const reminders = upcomingInterested.filter((ev) => {
    if (getPhase(ev.status) === "Ongoing") return true;
    const diff = msUntilStart(ev, now);
    return diff !== null && diff > 0 && diff <= DAY_MS;
  });

  const activeRemindersCount = reminders.filter((ev) => !dismissedNotifs.has(`reminder-${ev.id}`)).length;
  const activeRegsNotifsCount = visibleRegistrations.filter((reg) => !dismissedNotifs.has(`reg-notif-${reg.id}`)).length;
  const totalActiveNotifications = activeRemindersCount + activeRegsNotifsCount;

  const startsLabel = (ev) => {
    if (getPhase(ev.status) === "Ongoing") return "Happening now";
    const diff = msUntilStart(ev, now);
    if (diff === null) return "Date to be announced";
    if (diff <= 0) return "Starting now";
    const hours = Math.floor(diff / (60 * 60 * 1000));
    if (hours < 1) return `Starts in ${Math.max(1, Math.round(diff / 60000))} min`;
    if (diff <= DAY_MS) return `Starts in ${hours} hour${hours === 1 ? "" : "s"}`;
    const days = Math.ceil(diff / DAY_MS);
    return `Starts in ${days} day${days === 1 ? "" : "s"}`;
  };

  const BackButton = ({ to = "my-events", label = "Back to My Events" }) => (
    <button
      onClick={() => setActiveTab(to)}
      className="px-4 py-2.5 bg-stone-100 hover:bg-stone-200 text-slate-700 border border-stone-200/80 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 dark:border-slate-700 rounded-xl font-bold text-xs transition-all whitespace-nowrap shadow-sm text-center"
    >
      ← {label}
    </button>
  );

  const accountRows = [
    ["Full name", profile?.full_name],
    ["Email address", user?.email || profile?.email],
    ["Phone number", profile?.contact_number || profile?.phone_number || profile?.phone],
    ["Age", profile?.age],
    ["Sex / gender", profile?.sex || profile?.gender],
    ["Civil status", profile?.civil_status],
    ["Home address", profile?.home_address || profile?.address],
    ["Account type", profile?.role ? profile.role.charAt(0).toUpperCase() + profile.role.slice(1) : "Tourist"],
    ["Verification status", profile?.status],
    ["Member since", user?.created_at ? formatDate(user.created_at) : profile?.created_at ? formatDate(profile.created_at) : null],
  ];

  if (loading) {
    return <LoadingScreen label="Loading tourist portal..." />;
  }

  return (
    <div className="daet-ui">
      <DashboardShell
        roleLabel="Tourist portal"
        name={profile?.full_name || "Tourist account"}
        subtitle={user?.email}
        activeKey={activeTab}
        onNavigate={(nextKey) => {
          setIsEditingProfile(false);
          setActiveTab(nextKey);
        }}
        nav={[
          { key: "my-events", label: "My events", icon: "ticket" },
          { key: "interested", label: "Interested events", icon: "calendar-check", badge: upcomingInterested.length, tone: "blue" },
          { key: "calendar", label: "Event calendar", icon: "calendar" },
          { key: "notifications", label: "Notifications", icon: "bell", badge: totalActiveNotifications, tone: "blue" },
          { key: "account", label: "Account details", icon: "user" },
          { key: "settings", label: "Account settings", icon: "settings" },
        ]}
        primaryAction={{ label: "Explore events", href: "/programs" }}
        onLogout={handleLogout}
      >
        {activeTab === "my-events" && (
          <div className="space-y-6">
            <div className="flex flex-col md:flex-row md:justify-between md:items-center gap-3 dash-pagehead">
              <div>
                <h1 className="text-xl font-black text-slate-900 dark:text-slate-100 uppercase tracking-tight">My Registered Events</h1>
                <p className="text-xs text-slate-500 dark:text-slate-400 font-semibold mt-0.5">
                  View your official Serial IDs, respond to schedule changes, check in when events are happening now, and manage your registrations.
                </p>
              </div>
              <Link href="/programs">
                <button className="px-4 py-2.5 bg-stone-800 hover:bg-stone-700 text-stone-50 dark:bg-slate-200 dark:hover:bg-white dark:text-slate-900 rounded-xl font-bold text-xs transition-all shadow-sm">
                  Browse More Events →
                </button>
              </Link>
            </div>

            {visibleRegistrations.length === 0 ? (
              <div className="bg-white dark:bg-slate-900 p-12 rounded-2xl border border-dashed border-stone-200 dark:border-slate-800 text-center space-y-3 shadow-sm">
                <p className="text-slate-400 dark:text-slate-500 text-xs font-bold uppercase">You haven&apos;t registered for any active events yet.</p>
                <Link href="/programs">
                  <button className="px-4 py-2.5 bg-stone-800 hover:bg-stone-700 text-stone-50 dark:bg-slate-200 dark:hover:bg-white dark:text-slate-900 rounded-xl font-bold text-xs transition-all shadow-sm">
                    Find an event to join
                  </button>
                </Link>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-4">
                {visibleRegistrations.map((reg) => {
                  const event = eventsMap[reg.event_id] || {};
                  const st = regState(reg);
                  const isResubmitted = norm(reg.registration_status) === "resubmitted" || st === "resubmitted";
                  const isPendingReview = st === "pending" || isResubmitted;
                  const evStatusNorm = norm(event.status);
                  const isCancelled = evStatusNorm === "cancelled";
                  const isRescheduled = evStatusNorm === "rescheduled";
                  // A rescheduled event keeps the "Rescheduled" status, so follow its new date and time here
                  // to know when it is happening (for Mark Your Attendance) or finished.
                  const rescheduledClock = isRescheduled ? getLiveStatus({ ...event, status: "Approved" }, now) : null;
                  const phase =
                    rescheduledClock === "Ongoing" || rescheduledClock === "Completed" ? rescheduledClock : getPhase(event.status);
                  const isOngoing = phase === "Ongoing";
                  const serialId = resolveRegistrationSerial(reg);
                  const refundState = resolveRefundState(reg);
                  const touristConfirmedRefund = isTouristRefundConfirmed(reg);
                  const rescheduleChoice = resolveRescheduleChoice(reg);
                  const hasPaidOrRefund = Boolean(event.is_paid) || refundState !== "none";
                  const attendance = resolveAttendanceState(reg);
                  const actionMeta = parseEventActionMeta(event);
                  const duplicateMatches = duplicatesByEventId.get(String(reg.event_id)) || [];
                  const resolvedImg = getImageUrl(event.image_url);
                  const startDateVal = event.event_date || event.date;
                  const endDateVal = [event.event_end_date || event.end_date].find((v) => v && String(v) >= String(startDateVal)) || null; // never before the start date
                  const members = teamMembersOf(reg);
                  const isChoiceBusy = busyScheduleChoiceId === reg.id;
                  const cleanRejectionNote = cleanRegRejectionReason(reg.rejection_reason);
                  // Schedule-change decision: shown once, until the tourist continues or asks for a refund.
                  const isPaidConfirmed = Boolean(event.is_paid) && st === "confirmed";
                  const refundWindowClosed = isWithinChangeDeadline(event, now);
                  const awaitingDecision =
                    isRescheduled && phase !== "Completed" && st !== "rejected" && refundState === "none" && !rescheduleChoice;
                  const canRequestRefundNow = awaitingDecision && isPaidConfirmed && !refundWindowClosed;
                  // Attendance: only the tourist marks it, and only for a confirmed booking they are keeping.
                  const attendanceEligible =
                    !isCancelled && st === "confirmed" && refundState === "none" && (!isRescheduled || rescheduleChoice === "continued");
                  const canMarkPresent = attendanceEligible && isOngoing && attendance === "unmarked";
                  const showCancelRegistration =
                    refundState === "none" && attendance === "unmarked" && (!isRescheduled || st === "rejected");

                  return (
                    <div
                      key={reg.id}
                      className={`bg-white dark:bg-slate-900 p-5 rounded-2xl border flex flex-col md:flex-row gap-5 shadow-sm transition-all ${
                        isCancelled
                          ? "border-rose-300 dark:border-rose-800/80"
                          : isRescheduled
                          ? "border-amber-300 dark:border-amber-800/80"
                          : "border-stone-200/90 dark:border-slate-800"
                      }`}
                    >
                      {resolvedImg ? (
                        <button
                          type="button"
                          onClick={() => setViewerSrc(resolvedImg)}
                          className={EVENT_THUMB}
                          aria-label={`View full photo of ${event.event_name}`}
                        >
                          <img
                            src={resolvedImg}
                            alt={event.event_name}
                            className="w-full h-full object-cover"
                            onError={(e) => {
                              e.target.src = "https://images.unsplash.com/photo-1540575467063-178a50c2df87?auto=format&fit=crop&w=600&q=80";
                            }}
                          />
                          <span className="absolute bottom-2 right-2 px-2.5 py-1 bg-black/60 text-white text-[10px] font-bold rounded-full opacity-0 group-hover:opacity-100 transition-opacity">
                            View full photo
                          </span>
                        </button>
                      ) : (
                        <div className={`${EVENT_THUMB} flex items-center justify-center text-slate-400 dark:text-slate-500 text-[10px] font-bold uppercase`}>
                          No Photo
                        </div>
                      )}

                      <div className="space-y-2.5 flex-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="font-black text-base text-slate-900 dark:text-slate-100">{event.event_name || "Municipal Event"}</h3>
                          <span
                            className={`px-2.5 py-1 text-[10px] font-black rounded-full uppercase ${
                              refundState === "refunded"
                                ? touristConfirmedRefund
                                  ? "bg-stone-200 text-slate-800 dark:bg-slate-800 dark:text-slate-200"
                                  : "bg-amber-100 text-amber-900 dark:bg-amber-950/70 dark:text-amber-300"
                                : refundState === "requested"
                                ? "bg-amber-100 text-amber-900 dark:bg-amber-950/70 dark:text-amber-300"
                                : isResubmitted
                                ? "bg-violet-100 text-violet-900 dark:bg-violet-950/70 dark:text-violet-300"
                                : st === "pending"
                                ? "bg-amber-100 text-amber-800 dark:bg-amber-950/70 dark:text-amber-300"
                                : st === "rejected"
                                ? "bg-rose-100 text-rose-700 dark:bg-rose-950/70 dark:text-rose-300"
                                : "bg-emerald-100 text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300"
                            }`}
                          >
                            {refundState === "refunded"
                              ? touristConfirmedRefund
                                ? "Refunded"
                                : "Refund Ready to Confirm"
                              : refundState === "requested"
                              ? "Refund Requested"
                              : isResubmitted
                              ? "Resubmitted"
                              : st === "pending"
                              ? "Pending approval"
                              : st === "rejected"
                              ? "Rejected"
                              : "Registered"}
                          </span>
                          <span className={`px-2.5 py-1 text-[10px] font-black rounded-full uppercase ${phaseBadge[phase]}`}>
                            {isOngoing ? "Happening now" : phase}
                          </span>
                          {isRescheduled && rescheduleChoice === "continued" && refundState === "none" && (
                            <span className="px-2.5 py-1 text-[10px] font-black rounded-full uppercase bg-sky-100 text-sky-900 dark:bg-sky-950/70 dark:text-sky-300">
                              Continuing with New Schedule
                            </span>
                          )}
                          {attendanceEligible && attendance === "confirmed" && (
                            <span className="px-2.5 py-1 text-[10px] font-black rounded-full uppercase bg-emerald-700 text-white dark:bg-emerald-800">
                              Marked Present
                            </span>
                          )}
                        </div>

                        {serialId && (st === "confirmed" || isCancelled || isRescheduled || refundState !== "none") && (
                          <div className="bg-stone-800 text-stone-50 dark:bg-slate-800 dark:border dark:border-slate-700 rounded-xl p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                            <div>
                              <span className="text-[10px] font-bold uppercase tracking-wider text-stone-300 dark:text-slate-400 block">
                                Official Attendee Serial ID
                              </span>
                              <span className="font-mono text-base font-black tracking-wider">{serialId}</span>
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-[11px] text-stone-200 dark:text-slate-300 font-medium">
                                {(isCancelled || refundState !== "none") && hasPaidOrRefund
                                  ? "Present this Serial ID to the organizer for refund verification."
                                  : "Present this Serial ID at the venue for attendance verification."}
                              </span>
                              <button
                                type="button"
                                onClick={() => handleCopySerial(serialId)}
                                className="px-3 py-1.5 bg-white/15 hover:bg-white/25 dark:bg-slate-700 dark:hover:bg-slate-600 text-white rounded-lg text-[10px] font-black uppercase tracking-wider transition-all"
                              >
                                {copiedSerialId === serialId ? "Copied ✓" : "Copy ID"}
                              </button>
                            </div>
                          </div>
                        )}

                        {isCancelled && (
                          <div className="bg-rose-50/90 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800/70 rounded-xl p-4 text-xs text-rose-950 dark:text-rose-200 space-y-2">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <p className="text-[11px] font-black uppercase tracking-wider text-rose-800 dark:text-rose-300">
                                Event Cancelled Notice
                              </p>
                              {hasPaidOrRefund && refundState === "refunded" ? (
                                <span
                                  className={`px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase ${
                                    touristConfirmedRefund
                                      ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300"
                                      : "bg-amber-100 text-amber-900 dark:bg-amber-950/70 dark:text-amber-300"
                                  }`}
                                >
                                  {touristConfirmedRefund ? "Refund Completed" : "Organizer Confirmed Refund"}
                                </span>
                              ) : hasPaidOrRefund && refundState === "requested" ? (
                                <span className="px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-900 dark:bg-amber-950/70 dark:text-amber-300 text-[10px] font-black uppercase">
                                  Refund Requested — Contact Organizer
                                </span>
                              ) : null}
                            </div>
                            <p className="font-medium leading-relaxed">
                              This event has been cancelled by the organizer and approved by the Municipal Tourism Office.
                              {actionMeta.action_reason ? (
                                <>
                                  {" "}
                                  <strong>Reason:</strong> {actionMeta.action_reason}
                                </>
                              ) : null}
                            </p>
                            <div className="bg-white/90 dark:bg-slate-900/90 border border-rose-200 dark:border-rose-900/60 rounded-lg p-3 space-y-1">
                              <p className="text-[10px] font-black uppercase tracking-wider text-slate-600 dark:text-slate-400">
                                {hasPaidOrRefund ? "Organizer Contact Details for Refunds & Inquiries" : "Organizer Contact Details for Inquiries"}
                              </p>
                              <p className="font-bold text-slate-900 dark:text-slate-100">
                                {actionMeta.organizer_contact_info || event.organizer_name || "Contact the Municipal Tourism Office"}
                              </p>
                              {serialId && hasPaidOrRefund && (
                                <p className="text-[11px] text-slate-600 dark:text-slate-300">
                                  Reference your Serial ID <strong className="font-mono text-slate-900 dark:text-white">{serialId}</strong> when reaching out to claim your refund.
                                </p>
                              )}
                            </div>
                          </div>
                        )}

                        {isRescheduled && (
                          <div className="bg-amber-50/90 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800/70 rounded-xl p-4 text-xs text-amber-950 dark:text-amber-200 space-y-2.5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <p className="text-[11px] font-black uppercase tracking-wider text-amber-900 dark:text-amber-300">
                                {awaitingDecision ? "Event Rescheduled — Action Required" : "Event Rescheduled"}
                              </p>
                              {rescheduleChoice === "continued" && refundState === "none" && (
                                <span className="px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300 text-[10px] font-black uppercase">
                                  You Confirmed Attendance
                                </span>
                              )}
                            </div>
                            <p className="font-medium leading-relaxed">
                              This event has been moved to{" "}
                              <strong>
                                {formatDate(startDateVal)}
                                {endDateVal && endDateVal !== startDateVal ? ` – ${formatDate(endDateVal)}` : ""}
                                {formatTimeRange(event) ? ` (${formatTimeRange(event)})` : ""}
                              </strong>
                              .
                              {actionMeta.action_reason ? (
                                <>
                                  {" "}
                                  <strong>Reason:</strong> {actionMeta.action_reason}
                                </>
                              ) : null}
                            </p>
                            {actionMeta.organizer_contact_info && (
                              <div className="bg-white/90 dark:bg-slate-900/90 border border-amber-200 dark:border-amber-900/60 rounded-lg p-3 space-y-0.5">
                                <p className="text-[10px] font-black uppercase tracking-wider text-slate-600 dark:text-slate-400">
                                  {hasPaidOrRefund ? "Organizer Contact Details (Refunds & Questions)" : "Organizer Contact Details (Questions)"}
                                </p>
                                <p className="font-bold text-slate-900 dark:text-slate-100">{actionMeta.organizer_contact_info}</p>
                              </div>
                            )}
                            {/* The decision buttons live only in the action column, so they never appear twice. */}
                            {awaitingDecision && (
                              <p className="font-semibold leading-relaxed">
                                Please choose one option on the right: <strong>Continue Schedule</strong>
                                {canRequestRefundNow ? <>, <strong>Request Refund</strong>,</> : null} or{" "}
                                <strong>Cancel Registration</strong>. Your choice is final and the other options disappear once you choose.
                              </p>
                            )}
                            {awaitingDecision && isPaidConfirmed && refundWindowClosed && (
                              <p className="font-semibold leading-relaxed text-rose-700 dark:text-rose-300">{REFUND_CLOSED_MESSAGE}</p>
                            )}
                            {rescheduleChoice === "continued" && refundState === "none" && (
                              <p className="font-semibold leading-relaxed">
                                You chose to continue with the new schedule.
                                {attendanceEligible && !isOngoing && phase !== "Completed"
                                  ? " A Mark Your Attendance button will appear here while the event is happening."
                                  : ""}
                              </p>
                            )}
                            {refundState !== "none" && (
                              <p className="font-semibold leading-relaxed">You chose to request a refund instead of attending the new schedule.</p>
                            )}
                          </div>
                        )}

                        {!isCancelled && duplicateMatches.length > 0 && (
                          <div className="bg-amber-50/90 dark:bg-amber-950/40 border border-amber-300/80 dark:border-amber-800/70 rounded-xl p-3 text-xs text-amber-950 dark:text-amber-200 space-y-0.5">
                            <p className="text-[10px] font-black uppercase tracking-wider text-amber-800 dark:text-amber-300">
                              Duplicate / Overlapping Event Notice
                            </p>
                            <p className="font-medium">
                              Another scheduled event matches this title or date/venue:{" "}
                              {duplicateMatches
                                .slice(0, 2)
                                .map((m) => `"${m.event_name}" (${m.event_date || "TBA"} at ${m.venue || "TBA"})`)
                                .join(", ")}
                              .
                            </p>
                          </div>
                        )}

                        <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">{event.description || "No event description provided."}</p>

                        <div className="text-xs font-semibold text-slate-600 dark:text-slate-300 space-y-1 bg-stone-50 dark:bg-slate-800 p-3 rounded-xl border border-stone-200/70 dark:border-slate-700 [&_strong]:text-slate-900 dark:[&_strong]:text-white">
                          <p><strong>Organizer:</strong> {event.organizer_name || "Municipal Tourism Office"}</p>
                          <p><strong>Venue:</strong> {event.venue || "TBA"}</p>
                          <p>
                            <strong>{isRescheduled ? "Updated Date & Time:" : "Date & Time:"}</strong> {formatDate(startDateVal)}
                            {endDateVal && endDateVal !== startDateVal ? ` – ${formatDate(endDateVal)}` : ""} | {formatTimeRange(event) || "TBA"}
                          </p>
                          {reg.team_name && (
                            <div className="pt-1 space-y-1">
                              <p><strong>Team:</strong> {reg.team_name} ({members.length} members)</p>
                              {serialId && members.length > 0 && (
                                <div className="flex flex-wrap gap-1.5 pt-0.5">
                                  {members.map((m, idx) => (
                                    <span
                                      key={idx}
                                      className="px-2 py-0.5 rounded-md bg-white dark:bg-slate-900 border border-stone-200 dark:border-slate-700 text-[10px] font-mono font-bold text-slate-700 dark:text-slate-200"
                                    >
                                      {serialId}-{idx + 1}: {m.first_name} {m.last_name}
                                    </span>
                                  ))}
                                </div>
                              )}
                            </div>
                          )}
                          {event.is_paid && <p><strong>Fee:</strong> {peso(event.fee_amount)}{regTypeOf(event) === "group" ? " per team" : ""}</p>}
                        </div>

                        {attendanceEligible && isOngoing && (
                          <div
                            className={`rounded-xl border p-3 text-xs space-y-1 ${
                              attendance === "confirmed"
                                ? "bg-emerald-50/80 border-emerald-200 text-emerald-900 dark:bg-emerald-950/40 dark:border-emerald-800/70 dark:text-emerald-200"
                                : "bg-stone-100 border-stone-200 text-slate-800 dark:bg-slate-800 dark:border-slate-700 dark:text-slate-200"
                            }`}
                          >
                            <p className="text-[10px] font-black uppercase tracking-wider">
                              {attendance === "confirmed" ? "You Are Marked Present" : "Event Is Happening Now — Mark Your Attendance"}
                            </p>
                            <p className="font-medium">
                              {attendance === "confirmed"
                                ? "Your attendance has been recorded. Show your Serial ID at the venue if asked."
                                : "Tap \"Mark Your Attendance\" on the right once you are at the venue. Only you can record your attendance."}
                            </p>
                          </div>
                        )}

                        {hasPaidOrRefund && (
                          <div
                            className={`rounded-xl border p-3 text-xs space-y-1.5 ${
                              refundState === "refunded"
                                ? touristConfirmedRefund
                                  ? "bg-stone-100 border-stone-300 text-slate-800 dark:bg-slate-800 dark:border-slate-700 dark:text-slate-200"
                                  : "bg-amber-50/80 border-amber-300 text-amber-950 dark:bg-amber-950/40 dark:border-amber-800/70 dark:text-amber-200"
                                : refundState === "requested"
                                ? "bg-amber-50/80 border-amber-200 text-amber-900 dark:bg-amber-950/40 dark:border-amber-800/70 dark:text-amber-200"
                                : isPendingReview
                                ? "bg-amber-50/80 border-amber-200 text-amber-900 dark:bg-amber-950/40 dark:border-amber-800/70 dark:text-amber-200"
                                : st === "rejected"
                                ? "bg-rose-50/80 border-rose-200 text-rose-800 dark:bg-rose-950/40 dark:border-rose-800/70 dark:text-rose-200"
                                : "bg-emerald-50/80 border-emerald-200 text-emerald-900 dark:bg-emerald-950/40 dark:border-emerald-800/70 dark:text-emerald-200"
                            }`}
                          >
                            <p className="text-[10px] font-black uppercase tracking-wider">
                              {refundState === "refunded"
                                ? touristConfirmedRefund
                                  ? "Refund completed & confirmed"
                                  : "Organizer confirmed your refund — please confirm receipt"
                                : refundState === "requested"
                                ? "Refund requested — awaiting organizer confirmation"
                                : isResubmitted
                                ? "Resubmitted — waiting for the organizer to confirm your payment"
                                : st === "pending"
                                ? "Waiting for the organizer to confirm your payment"
                                : st === "rejected"
                                ? "Your registration was rejected"
                                : "Payment confirmed by the organizer"}
                            </p>
                            <p className="font-semibold">
                              Payment method: {reg.payment_method || "N/A"}
                              {reg.payment_reference ? ` | Ref: ${reg.payment_reference}` : ""}
                            </p>

                            {refundState === "refunded" && !touristConfirmedRefund && (
                              <p className="font-medium">
                                The organizer has marked your refund as sent. Please verify that you have received the refunded amount and click <strong>Confirm Refund</strong>.
                              </p>
                            )}

                            {!isCancelled && isPendingReview && (
                              <p className="font-medium whitespace-pre-line">
                                {(reg.payment_method || "").toLowerCase() === "online"
                                  ? `Send your payment to: ${event.online_payment_details || "ask the organizer for payment details."}`
                                  : `Pay your cash at: ${event.cash_payment_details || "ask the organizer where to pay."}`}
                              </p>
                            )}
                            {!isCancelled && isPendingReview && (
                              <p className="font-medium">
                                You will receive your official Serial ID once the organizer approves your payment. Until then you are not on the official attendee list.
                              </p>
                            )}
                            {st === "rejected" && (
                              <p className="font-medium">
                                <strong>Reason:</strong> {cleanRejectionNote || "No reason was provided."} Please resubmit your registration.
                              </p>
                            )}
                          </div>
                        )}
                      </div>

                      <div className="flex flex-col justify-center items-stretch gap-2.5 min-w-[185px]">
                        {isCancelled ? (
                          <>
                            {Boolean(event.is_paid) && refundState === "none" && st === "confirmed" && (
                              <button
                                type="button"
                                onClick={() => handleRequestRefund(reg)}
                                disabled={isChoiceBusy}
                                className="w-full py-2.5 bg-rose-700 hover:bg-rose-600 dark:bg-rose-800 dark:hover:bg-rose-700 disabled:opacity-60 text-white text-xs font-bold rounded-xl uppercase transition-all shadow-sm text-center"
                              >
                                {isChoiceBusy ? "Submitting..." : "Request Refund"}
                              </button>
                            )}
                            {hasPaidOrRefund && refundState === "requested" && (
                              <span className="w-full py-2.5 px-3 bg-amber-100 text-amber-900 dark:bg-amber-950/70 dark:text-amber-300 text-[11px] font-black rounded-xl uppercase text-center">
                                Refund Requested
                              </span>
                            )}
                            {hasPaidOrRefund && refundState === "refunded" && !touristConfirmedRefund && (
                              <button
                                type="button"
                                onClick={() => handleConfirmRefundReceived(reg)}
                                disabled={isChoiceBusy}
                                className="w-full py-2.5 bg-emerald-700 hover:bg-emerald-600 dark:bg-emerald-800 dark:hover:bg-emerald-700 disabled:opacity-60 text-white text-xs font-bold rounded-xl uppercase transition-all shadow-sm text-center"
                              >
                                {isChoiceBusy ? "Confirming..." : "Confirm Refund"}
                              </button>
                            )}
                            {hasPaidOrRefund && refundState === "refunded" && touristConfirmedRefund && (
                              <span className="w-full py-2.5 px-3 bg-emerald-100 text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300 text-[11px] font-black rounded-xl uppercase text-center">
                                Refund Confirmed ✓
                              </span>
                            )}
                            <button
                              type="button"
                              onClick={() =>
                                setHiddenCancelledIds((prev) => {
                                  const next = new Set(prev);
                                  next.add(String(reg.id));
                                  return next;
                                })
                              }
                              className="w-full py-2.5 bg-stone-100 hover:bg-stone-200 text-slate-600 border border-stone-200/80 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-300 dark:border-slate-700 text-xs font-bold rounded-xl uppercase transition-all text-center"
                            >
                              Hide Notice
                            </button>
                          </>
                        ) : hasPaidOrRefund && refundState === "refunded" ? (
                          !touristConfirmedRefund ? (
                            <button
                              type="button"
                              onClick={() => handleConfirmRefundReceived(reg)}
                              disabled={isChoiceBusy}
                              className="w-full py-2.5 bg-emerald-700 hover:bg-emerald-600 dark:bg-emerald-800 dark:hover:bg-emerald-700 disabled:opacity-60 text-white text-xs font-bold rounded-xl uppercase transition-all shadow-sm text-center"
                            >
                              {isChoiceBusy ? "Confirming..." : "Confirm Refund"}
                            </button>
                          ) : (
                            <span className="w-full py-2.5 px-3 bg-emerald-100 text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300 text-[11px] font-black rounded-xl uppercase text-center">
                              Refund Confirmed ✓
                            </span>
                          )
                        ) : phase === "Completed" ? (
                          <span className="w-full py-2.5 bg-stone-100 text-slate-500 border border-stone-200/80 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700 text-xs font-bold rounded-xl uppercase text-center shadow-sm">
                            Event completed
                          </span>
                        ) : (
                          <>
                            {hasPaidOrRefund && refundState === "requested" && (
                              <span className="w-full py-2.5 px-3 bg-amber-100 text-amber-900 dark:bg-amber-950/70 dark:text-amber-300 text-[11px] font-black rounded-xl uppercase text-center">
                                Refund Requested
                              </span>
                            )}
                            {awaitingDecision && (
                              <>
                                {/* One choice only: Continue Schedule, Request Refund or Cancel Registration.
                                    After any of them, awaitingDecision is false and all three disappear. */}
                                <button
                                  type="button"
                                  onClick={() => handleContinueRescheduledEvent(reg)}
                                  disabled={isChoiceBusy}
                                  className="w-full py-2.5 bg-stone-800 hover:bg-stone-700 text-stone-50 dark:bg-slate-200 dark:hover:bg-white dark:text-slate-900 disabled:opacity-60 text-xs font-bold rounded-xl uppercase transition-all shadow-sm text-center"
                                >
                                  {isChoiceBusy ? "Saving..." : "Continue Schedule"}
                                </button>
                                {isPaidConfirmed &&
                                  (canRequestRefundNow ? (
                                    <button
                                      type="button"
                                      onClick={() => handleRequestRefund(reg)}
                                      disabled={isChoiceBusy}
                                      className="w-full py-2.5 bg-amber-100 hover:bg-amber-200 disabled:opacity-60 text-amber-900 dark:bg-amber-950/70 dark:hover:bg-amber-900/70 dark:text-amber-200 text-xs font-bold rounded-xl uppercase transition-all shadow-sm text-center"
                                    >
                                      Request Refund
                                    </button>
                                  ) : (
                                    <p className="text-[10px] font-semibold text-slate-500 dark:text-slate-400 leading-snug text-center">
                                      Refund requests close 2 days before the event.
                                    </p>
                                  ))}
                                <button
                                  type="button"
                                  onClick={() => handleCancelRegistration(reg.id)}
                                  disabled={isChoiceBusy}
                                  className="w-full py-2.5 bg-rose-50/80 hover:bg-rose-100 disabled:opacity-60 text-rose-700 border border-rose-200/80 dark:bg-rose-950/40 dark:hover:bg-rose-950/70 dark:text-rose-300 dark:border-rose-900/60 text-xs font-bold rounded-xl uppercase transition-all shadow-sm text-center"
                                >
                                  Cancel Registration
                                </button>
                              </>
                            )}
                            {canMarkPresent && (
                              <button
                                type="button"
                                onClick={() => handleTouristCheckIn(reg)}
                                disabled={busyCheckInId === reg.id}
                                className="w-full py-2.5 bg-emerald-700 hover:bg-emerald-600 dark:bg-emerald-800 dark:hover:bg-emerald-700 disabled:opacity-60 text-white text-xs font-bold rounded-xl uppercase transition-all shadow-sm text-center"
                              >
                                {busyCheckInId === reg.id ? "Saving..." : "Mark Your Attendance"}
                              </button>
                            )}
                            {attendanceEligible && attendance === "confirmed" && (
                              <span className="w-full py-2.5 px-3 bg-emerald-100 text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300 text-[11px] font-black rounded-xl uppercase text-center">
                                Marked Present ✓
                              </span>
                            )}
                            {st === "rejected" && (
                              <button
                                onClick={() => openResubmit(reg)}
                                className="w-full py-2.5 bg-stone-800 hover:bg-stone-700 text-stone-50 dark:bg-slate-200 dark:hover:bg-white dark:text-slate-900 text-xs font-bold rounded-xl uppercase transition-all shadow-sm text-center"
                              >
                                Resubmit Registration
                              </button>
                            )}
                            {showCancelRegistration && (
                              <button
                                onClick={() => handleCancelRegistration(reg.id)}
                                className="w-full py-2.5 bg-rose-50/80 hover:bg-rose-100 text-rose-700 border border-rose-200/80 dark:bg-rose-950/40 dark:hover:bg-rose-950/70 dark:text-rose-300 dark:border-rose-900/60 text-xs font-bold rounded-xl uppercase transition-all shadow-sm text-center"
                              >
                                Cancel Registration
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {activeTab === "interested" && (
          <div className="space-y-6">
            <div className="flex flex-col md:flex-row md:justify-between md:items-center gap-3 dash-pagehead">
              <div>
                <h1 className="text-xl font-black text-slate-900 dark:text-slate-100 uppercase tracking-tight">Interested Events</h1>
                <p className="text-xs text-slate-500 dark:text-slate-400 font-semibold mt-0.5">
                  Events you starred on the public schedule. You get a reminder here one day before they start.
                </p>
              </div>
              <BackButton />
            </div>

            {upcomingInterested.length === 0 ? (
              <div className="bg-white dark:bg-slate-900 p-12 rounded-2xl border border-dashed border-stone-200 dark:border-slate-800 text-center space-y-3 shadow-sm">
                <p className="text-slate-400 dark:text-slate-500 text-xs font-bold uppercase">You haven&apos;t marked any upcoming events as interested.</p>
                <Link href="/programs">
                  <button className="px-4 py-2.5 bg-stone-800 hover:bg-stone-700 text-stone-50 dark:bg-slate-200 dark:hover:bg-white dark:text-slate-900 rounded-xl font-bold text-xs transition-all shadow-sm">
                    Browse events
                  </button>
                </Link>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-4">
                {upcomingInterested.map((ev) => {
                  const img = getImageUrl(ev.image_urls?.[0] || ev.image_url);
                  const startDateVal = ev.event_date || ev.date;
                  const endDateVal = [ev.event_end_date || ev.end_date].find((v) => v && String(v) >= String(startDateVal)) || null; // never before the start date
                  const duplicateMatches = duplicatesByEventId.get(String(ev.id)) || [];

                  return (
                    <div key={ev.id} className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-stone-200/90 dark:border-slate-800 flex flex-col md:flex-row gap-5 shadow-sm">
                      {img ? (
                        <button type="button" onClick={() => setViewerSrc(img)} className={EVENT_THUMB} aria-label={`View full photo of ${ev.event_name}`}>
                          <img
                            src={img}
                            alt={ev.event_name}
                            className="w-full h-full object-cover"
                            onError={(e) => {
                              e.target.src = "https://images.unsplash.com/photo-1540575467063-178a50c2df87?auto=format&fit=crop&w=600&q=80";
                            }}
                          />
                        </button>
                      ) : (
                        <div className={`${EVENT_THUMB} flex items-center justify-center text-slate-400 dark:text-slate-500 text-[10px] font-bold uppercase`}>No Photo</div>
                      )}
                      <div className="space-y-2 flex-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-3">
                          <h3 className="font-black text-base text-slate-900 dark:text-slate-100">{ev.event_name}</h3>
                          <span className={`px-2.5 py-1 text-[10px] font-black rounded-full uppercase ${phaseBadge[getPhase(ev.status)]}`}>
                            {getPhase(ev.status) === "Ongoing" ? "Happening now" : getPhase(ev.status)}
                          </span>
                          <span className="px-2.5 py-1 text-[10px] font-black rounded-full uppercase bg-amber-100 text-amber-800 dark:bg-amber-950/70 dark:text-amber-300">{startsLabel(ev)}</span>
                        </div>
                        {duplicateMatches.length > 0 && (
                          <div className="bg-amber-50/90 dark:bg-amber-950/40 border border-amber-300/80 dark:border-amber-800/70 rounded-xl p-2.5 text-xs text-amber-950 dark:text-amber-200">
                            <strong className="uppercase text-[10px] tracking-wider text-amber-800 dark:text-amber-300 block">
                              Duplicate / Overlapping Event Notice
                            </strong>
                            Another scheduled event matches this title or date/venue:{" "}
                            {duplicateMatches
                              .slice(0, 2)
                              .map((m) => `"${m.event_name}" (${m.event_date || "TBA"} at ${m.venue || "TBA"})`)
                              .join(", ")}
                            .
                          </div>
                        )}
                        <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed line-clamp-2">{ev.description || "No event description provided."}</p>
                        <div className="text-xs font-semibold text-slate-600 dark:text-slate-300 space-y-0.5 bg-stone-50 dark:bg-slate-800 p-3 rounded-xl border border-stone-200/70 dark:border-slate-700 [&_strong]:text-slate-900 dark:[&_strong]:text-white">
                          <p><strong>Venue:</strong> {ev.venue || "TBA"}</p>
                          <p>
                            <strong>Date & Time:</strong> {formatDate(startDateVal)}
                            {endDateVal && endDateVal !== startDateVal ? ` – ${formatDate(endDateVal)}` : ""} | {formatTimeRange(ev) || "TBA"}
                          </p>
                          {ev.is_paid && <p><strong>Fee:</strong> {peso(ev.fee_amount)}</p>}
                        </div>
                      </div>
                      <div className="flex flex-col justify-center items-stretch gap-2.5 min-w-[160px]">
                        <Link href="/programs" className="w-full">
                          <button className="w-full py-2.5 bg-stone-800 hover:bg-stone-700 text-stone-50 dark:bg-slate-200 dark:hover:bg-white dark:text-slate-900 text-xs font-bold rounded-xl uppercase transition-all shadow-sm text-center">
                            {regTypeOf(ev) === "interested" ? "View event" : "View & join"}
                          </button>
                        </Link>
                        <button
                          onClick={() => removeInterest(ev.id)}
                          className="w-full py-2.5 bg-stone-100 hover:bg-stone-200 text-slate-700 border border-stone-200/80 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 dark:border-slate-700 text-xs font-bold rounded-xl uppercase transition-all shadow-sm text-center"
                        >
                          Remove
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {activeTab === "calendar" && (
          <div className="space-y-6">
            <div className="flex flex-col md:flex-row md:justify-between md:items-center gap-3 dash-pagehead">
              <div>
                <h1 className="text-xl font-black text-slate-900 dark:text-slate-100 uppercase tracking-tight">Official Event Calendar</h1>
                <p className="text-xs text-slate-500 dark:text-slate-400 font-semibold mt-0.5">
                  Explore the 1-year municipal event schedule across Daet and inspect same-day activities.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <BackButton />
                <Link href="/programs">
                  <button className="px-4 py-2.5 bg-stone-800 hover:bg-stone-700 text-stone-50 dark:bg-slate-200 dark:hover:bg-white dark:text-slate-900 rounded-xl font-bold text-xs transition-all whitespace-nowrap shadow-sm">
                    Join Events →
                  </button>
                </Link>
              </div>
            </div>

            <EventCalendar
              events={allEvents}
              role="tourist"
              onSelectEvent={(ev) => setCalendarSelectedEvent(ev)}
            />
          </div>
        )}

        {activeTab === "notifications" && (
          <div className="space-y-6">
            <div className="flex flex-col md:flex-row md:justify-between md:items-center gap-3 dash-pagehead">
              <div>
                <h1 className="text-xl font-black text-slate-900 dark:text-slate-100 uppercase tracking-tight">Notifications & Event Alerts</h1>
                <p className="text-xs text-slate-500 dark:text-slate-400 font-semibold mt-0.5">Real-time schedule updates, cancellation notices, and status alerts for your municipal activities.</p>
              </div>
              <BackButton />
            </div>

            {reminders.filter((ev) => !dismissedNotifs.has(`reminder-${ev.id}`)).length > 0 && (
              <div className="space-y-3">
                {reminders
                  .filter((ev) => !dismissedNotifs.has(`reminder-${ev.id}`))
                  .map((ev) => (
                    <div key={`reminder-${ev.id}`} className="bg-amber-50/90 dark:bg-amber-950/40 p-5 rounded-2xl border border-amber-200 dark:border-amber-800/70 shadow-sm relative flex gap-3 items-start">
                      <div className="flex-1 min-w-0 space-y-1">
                        <div className="flex items-center justify-between">
                          <span className="text-[10px] font-black text-amber-800 dark:text-amber-300 uppercase tracking-wider">Reminder - event you are interested in</span>
                          <span className="text-[10px] text-amber-800 dark:text-amber-300 font-bold uppercase">{startsLabel(ev)}</span>
                        </div>
                        <p className="text-xs font-bold text-slate-900 dark:text-slate-100">
                          <span className="underline">{ev.event_name}</span>{" "}
                          {getPhase(ev.status) === "Ongoing" ? "is happening now." : "starts within the next day."}
                        </p>
                        <p className="text-[11px] text-slate-600 dark:text-slate-300">
                          Location: {ev.venue || "TBA"} | {formatDate(ev.event_date || ev.date)}
                          {formatTime(ev.event_time) ? ` at ${formatTime(ev.event_time)}` : ""}
                        </p>
                      </div>
                      <button
                        onClick={() => dismissNotification(`reminder-${ev.id}`)}
                        className="text-slate-400 hover:text-rose-500 transition-colors p-1 flex-shrink-0"
                        aria-label="Dismiss notification"
                      >
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
                      </button>
                    </div>
                  ))}
              </div>
            )}

            {totalActiveNotifications === 0 ? (
              <div className="bg-white dark:bg-slate-900 p-12 rounded-2xl border border-dashed border-stone-200 dark:border-slate-800 text-center text-slate-400 dark:text-slate-500 text-xs font-bold uppercase shadow-sm">
                No active notifications or updates available.
              </div>
            ) : (
              <div className="space-y-3">
                {visibleRegistrations
                  .filter((reg) => !dismissedNotifs.has(`reg-notif-${reg.id}`))
                  .map((reg) => {
                    const event = eventsMap[reg.event_id] || {};
                    const evStatusNorm = norm(event.status);
                    const isCancelled = evStatusNorm === "cancelled";
                    const isRescheduled = evStatusNorm === "rescheduled";
                    const phase = getPhase(event.status);
                    const st = regState(reg);
                    const isResubmitted = norm(reg.registration_status) === "resubmitted" || st === "resubmitted";
                    const serialId = resolveRegistrationSerial(reg);
                    const refundState = resolveRefundState(reg);
                    const touristConfirmedRefund = isTouristRefundConfirmed(reg);
                    const hasPaidOrRefund = Boolean(event.is_paid) || refundState !== "none";
                    const attendance = resolveAttendanceState(reg);
                    const actionMeta = parseEventActionMeta(event);
                    const isChoiceBusy = busyScheduleChoiceId === reg.id;
                    const cleanRejectionNote = cleanRegRejectionReason(reg.rejection_reason);

                    return (
                      <div
                        key={reg.id}
                        className={`bg-white dark:bg-slate-900 p-5 rounded-2xl border shadow-sm relative flex gap-3 items-start ${
                          isCancelled
                            ? "border-rose-300 dark:border-rose-800/80 bg-rose-50/30 dark:bg-rose-950/20"
                            : isRescheduled
                            ? "border-amber-300 dark:border-amber-800/80 bg-amber-50/30 dark:bg-amber-950/20"
                            : "border-stone-200/90 dark:border-slate-800"
                        }`}
                      >
                        <div className="flex-1 min-w-0 space-y-1.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <span
                                className={`text-[10px] font-black uppercase tracking-wider ${
                                  isCancelled
                                    ? "text-rose-700 dark:text-rose-300"
                                    : isRescheduled
                                    ? "text-amber-800 dark:text-amber-300"
                                    : isResubmitted
                                    ? "text-violet-700 dark:text-violet-300"
                                    : "text-slate-700 dark:text-slate-200"
                                }`}
                              >
                                {isCancelled
                                  ? "Event Cancelled"
                                  : isRescheduled
                                  ? "Event Rescheduled"
                                  : isResubmitted
                                  ? "Registration Resubmitted"
                                  : st === "pending"
                                  ? "Awaiting Approval"
                                  : st === "rejected"
                                  ? "Registration Rejected"
                                  : phase === "Upcoming"
                                  ? "Registration Notice"
                                  : "Event Update"}
                              </span>
                              {serialId && (st === "confirmed" || isCancelled || isRescheduled || refundState !== "none") && (
                                <span className="px-2 py-0.5 rounded-md bg-stone-800 text-stone-50 dark:bg-slate-800 dark:text-slate-200 dark:border dark:border-slate-700 font-mono text-[10px] font-bold">
                                  Serial: {serialId}
                                </span>
                              )}
                              {hasPaidOrRefund && refundState === "requested" && (
                                <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-900 dark:bg-amber-950/70 dark:text-amber-300 text-[9px] font-black uppercase">
                                  Refund Requested
                                </span>
                              )}
                              {hasPaidOrRefund && refundState === "refunded" && (
                                <span
                                  className={`px-2 py-0.5 rounded-full text-[9px] font-black uppercase ${
                                    touristConfirmedRefund
                                      ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300"
                                      : "bg-amber-100 text-amber-900 dark:bg-amber-950/70 dark:text-amber-300"
                                  }`}
                                >
                                  {touristConfirmedRefund ? "Refunded" : "Confirm Refund in My Events"}
                                </span>
                              )}
                            </div>
                            <span className="text-[10px] text-slate-400 dark:text-slate-400 font-semibold">{new Date(reg.created_at).toLocaleDateString()}</span>
                          </div>
                          <p className="text-xs font-bold text-slate-900 dark:text-slate-100">
                            <span className="underline">{event.event_name || "Municipal Program"}</span>{" "}
                            {hasPaidOrRefund && refundState === "refunded" && !touristConfirmedRefund
                              ? "refund has been confirmed by the organizer. Click Confirm Refund once you have received it."
                              : isCancelled
                              ? hasPaidOrRefund
                                ? "has been cancelled. Use your Serial ID and the organizer contact details below to claim a refund."
                                : "has been cancelled by the organizer."
                              : isRescheduled
                              ? hasPaidOrRefund
                                ? `has been rescheduled to ${formatDate(event.event_date || event.date)}${formatTimeRange(event) ? ` (${formatTimeRange(event)})` : ""}. Open My Events to continue attending or request a refund.`
                                : `has been rescheduled to ${formatDate(event.event_date || event.date)}${formatTimeRange(event) ? ` (${formatTimeRange(event)})` : ""}. Open My Events to confirm your attendance or cancel your registration.`
                              : isResubmitted
                              ? "resubmission was received. The organizer is checking your updated payment details."
                              : st === "pending"
                              ? "registration is pending. The organizer is checking your payment."
                              : st === "rejected"
                              ? "registration was rejected. Please resubmit it from My Events."
                              : phase === "Ongoing"
                              ? attendance === "confirmed"
                                ? "is happening now and you are marked present."
                                : "is happening now. Go to My Events to mark yourself present."
                              : phase === "Completed"
                              ? "has been completed. Thank you for taking part."
                              : "registration is confirmed. You are on the official attendee list."}
                          </p>
                          {(isCancelled || isRescheduled) && actionMeta.action_reason && (
                            <p className="text-xs text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 border border-stone-200 dark:border-slate-700 rounded-xl p-3">
                              <strong>Reason:</strong> {actionMeta.action_reason}
                            </p>
                          )}
                          {(isCancelled || isRescheduled) && actionMeta.organizer_contact_info && (
                            <p className="text-xs text-slate-800 dark:text-slate-200 bg-stone-50 dark:bg-slate-800 border border-stone-200 dark:border-slate-700 rounded-xl p-3">
                              <strong>{hasPaidOrRefund ? "Organizer Refund & Inquiry Contact:" : "Organizer Inquiry Contact:"}</strong> {actionMeta.organizer_contact_info}
                            </p>
                          )}
                          {st === "rejected" && cleanRejectionNote && (
                            <p className="text-xs text-rose-700 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800/70 rounded-xl p-3 mt-1">
                              <strong>Organizer note:</strong> {cleanRejectionNote}
                            </p>
                          )}
                          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                            <p className="text-[11px] text-slate-500 dark:text-slate-400">
                              Location: {event.venue || "TBA"} | {isRescheduled ? "New Date:" : "Scheduled Date:"} {formatDate(event.event_date || event.date)}
                            </p>
                            <div className="flex flex-wrap items-center gap-2">
                              {hasPaidOrRefund && refundState === "refunded" && !touristConfirmedRefund && (
                                <button
                                  type="button"
                                  onClick={() => handleConfirmRefundReceived(reg)}
                                  disabled={isChoiceBusy}
                                  className="px-3 py-1.5 bg-emerald-700 hover:bg-emerald-600 dark:bg-emerald-800 dark:hover:bg-emerald-700 disabled:opacity-60 text-white rounded-lg text-[10px] font-bold uppercase transition-all"
                                >
                                  {isChoiceBusy ? "Confirming..." : "Confirm Refund"}
                                </button>
                              )}
                              {(isCancelled || isRescheduled || (hasPaidOrRefund && refundState === "refunded" && !touristConfirmedRefund)) && (
                                <button
                                  type="button"
                                  onClick={() => setActiveTab("my-events")}
                                  className="px-3 py-1.5 bg-stone-800 hover:bg-stone-700 text-stone-50 dark:bg-slate-200 dark:hover:bg-white dark:text-slate-900 rounded-lg text-[10px] font-bold uppercase transition-all"
                                >
                                  Manage in My Events →
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                        <button
                          onClick={() => dismissNotification(`reg-notif-${reg.id}`)}
                          className="text-slate-400 hover:text-rose-500 transition-colors p-1 flex-shrink-0"
                          aria-label="Dismiss notification"
                        >
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
                        </button>
                      </div>
                    );
                  })}
              </div>
            )}
          </div>
        )}

        {activeTab === "account" && (
          <div className="flex flex-col items-center justify-center min-h-[70vh] py-10">
            <div className="w-full max-w-xl bg-white dark:bg-slate-900 rounded-2xl border border-stone-200/90 dark:border-slate-800 shadow-xl overflow-hidden space-y-6">
              <div className="flex items-center justify-between gap-4 p-6 border-b border-stone-200/80 dark:border-slate-800 bg-stone-800 dark:bg-slate-800 text-stone-50">
                <div className="flex items-center gap-4 min-w-0">
                  <div className="w-14 h-14 rounded-2xl bg-white/15 flex items-center justify-center text-xl font-black flex-shrink-0">
                    {(profile?.full_name || user?.email || "T").trim().charAt(0).toUpperCase()}
                  </div>
                  <div className="min-w-0">
                    <p className="text-lg font-black truncate">{profile?.full_name || "Tourist Account"}</p>
                    <p className="text-xs text-stone-300 dark:text-slate-300 truncate">{user?.email}</p>
                  </div>
                </div>
                {!isEditingProfile ? (
                  <button
                    type="button"
                    onClick={startEditingProfile}
                    className="px-3.5 py-2 bg-white/15 hover:bg-white/25 text-white rounded-xl text-[11px] font-bold uppercase tracking-wider transition-all flex-shrink-0"
                  >
                    Edit Profile
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setIsEditingProfile(false)}
                    disabled={savingProfile}
                    className="px-3.5 py-2 bg-white/15 hover:bg-white/25 disabled:opacity-60 text-white rounded-xl text-[11px] font-bold uppercase tracking-wider transition-all flex-shrink-0"
                  >
                    Cancel
                  </button>
                )}
              </div>

              {isEditingProfile ? (
                <form onSubmit={handleSaveProfile} className="px-6 pb-2 space-y-4 text-xs font-semibold">
                  <div>
                    <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1.5">
                      Full Name *
                    </label>
                    <input
                      type="text"
                      required
                      placeholder="e.g. Juan Dela Cruz"
                      value={editProfileForm.full_name}
                      onChange={(e) => setEditProfileForm({ ...editProfileForm, full_name: e.target.value })}
                      className="w-full p-3 bg-stone-50 dark:bg-slate-800 border border-stone-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-stone-400/30"
                    />
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-1.5">
                      <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                        Email Address
                      </label>
                      <button
                        type="button"
                        onClick={() => {
                          setIsEditingProfile(false);
                          setActiveTab("settings");
                        }}
                        className="text-[10px] font-bold text-sky-700 dark:text-sky-400 hover:underline"
                      >
                        Change in Account Settings →
                      </button>
                    </div>
                    <input
                      type="email"
                      disabled
                      value={user?.email || profile?.email || ""}
                      className="w-full p-3 bg-stone-100 dark:bg-slate-800/80 border border-stone-200 dark:border-slate-700 rounded-xl font-bold text-slate-500 dark:text-slate-400 cursor-not-allowed"
                    />
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
                    <div>
                      <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1.5">
                        Age *
                      </label>
                      <input
                        type="number"
                        required
                        min="13"
                        max="120"
                        placeholder="e.g. 25"
                        value={editProfileForm.age}
                        onChange={(e) => setEditProfileForm({ ...editProfileForm, age: e.target.value })}
                        className="w-full p-3 bg-stone-50 dark:bg-slate-800 border border-stone-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-stone-400/30"
                      />
                    </div>

                    <div>
                      <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1.5">
                        Sex / Gender *
                      </label>
                      <select
                        required
                        value={editProfileForm.sex}
                        onChange={(e) => setEditProfileForm({ ...editProfileForm, sex: e.target.value })}
                        className={`w-full p-3 bg-stone-50 dark:bg-slate-800 border border-stone-200 dark:border-slate-700 rounded-xl focus:outline-none focus:ring-2 focus:ring-stone-400/30 ${
                          editProfileForm.sex ? "text-slate-900 dark:text-slate-100" : "text-slate-400 dark:text-slate-500"
                        }`}
                      >
                        <option value="" disabled>
                          Select sex / gender
                        </option>
                        <option value="Male">Male</option>
                        <option value="Female">Female</option>
                      </select>
                    </div>

                    <div>
                      <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1.5">
                        Civil Status
                      </label>
                      <select
                        value={editProfileForm.civil_status}
                        onChange={(e) => setEditProfileForm({ ...editProfileForm, civil_status: e.target.value })}
                        className={`w-full p-3 bg-stone-50 dark:bg-slate-800 border border-stone-200 dark:border-slate-700 rounded-xl focus:outline-none focus:ring-2 focus:ring-stone-400/30 ${
                          editProfileForm.civil_status ? "text-slate-900 dark:text-slate-100" : "text-slate-400 dark:text-slate-500"
                        }`}
                      >
                        <option value="">Select civil status</option>
                        <option value="Single">Single</option>
                        <option value="Married">Married</option>
                        <option value="Widowed">Widowed</option>
                        <option value="Separated">Separated</option>
                      </select>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                    <div>
                      <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1.5">
                        Phone / Contact Number
                      </label>
                      <input
                        type="tel"
                        inputMode="tel"
                        maxLength={13}
                        title={`Enter a valid Philippine mobile number (${PHONE_HINT})`}
                        placeholder="09XXXXXXXXX"
                        value={editProfileForm.contact_number}
                        onChange={(e) =>
                          setEditProfileForm({ ...editProfileForm, contact_number: cleanPhoneTyping(e.target.value) })
                        }
                        className="w-full p-3 bg-stone-50 dark:bg-slate-800 border border-stone-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-stone-400/30"
                      />
                    </div>

                    <div>
                      <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1.5">
                        Home Address
                      </label>
                      <input
                        type="text"
                        placeholder="Daet, Camarines Norte"
                        value={editProfileForm.address}
                        onChange={(e) => setEditProfileForm({ ...editProfileForm, address: e.target.value })}
                        className="w-full p-3 bg-stone-50 dark:bg-slate-800 border border-stone-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-stone-400/30"
                      />
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-3 pt-2">
                    <button
                      type="submit"
                      disabled={savingProfile}
                      className="flex-1 py-3 bg-stone-800 hover:bg-stone-700 text-stone-50 dark:bg-slate-200 dark:hover:bg-white dark:text-slate-900 disabled:opacity-60 rounded-xl font-black uppercase tracking-wider shadow-sm transition-all"
                    >
                      {savingProfile ? "Saving Changes..." : "Save Profile"}
                    </button>
                    <button
                      type="button"
                      disabled={savingProfile}
                      onClick={() => setIsEditingProfile(false)}
                      className="px-5 py-3 bg-stone-100 hover:bg-stone-200 text-slate-700 border border-stone-200/80 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 dark:border-slate-700 disabled:opacity-60 rounded-xl font-bold uppercase tracking-wider transition-all"
                    >
                      Cancel
                    </button>
                  </div>
                </form>
              ) : (
                <div className="px-6 pb-2">
                  <dl className="divide-y divide-stone-100 dark:divide-slate-800 text-xs">
                    {accountRows.map(([label, value]) => (
                      <div key={label} className="grid grid-cols-3 gap-4 py-3.5">
                        <dt className="font-bold text-slate-500 dark:text-slate-400">{label}</dt>
                        <dd className="col-span-2 font-semibold text-slate-800 dark:text-slate-200 break-words">
                          {value !== undefined && value !== null && value !== "" ? String(value) : <span className="text-slate-300 dark:text-slate-600">Not provided</span>}
                        </dd>
                      </div>
                    ))}
                    <div className="grid grid-cols-3 gap-4 py-3.5">
                      <dt className="font-bold text-slate-500 dark:text-slate-400">Active registrations</dt>
                      <dd className="col-span-2 font-semibold text-slate-800 dark:text-slate-200">{visibleRegistrations.length}</dd>
                    </div>
                  </dl>
                </div>
              )}

              <div className="px-6 pb-6 flex justify-center">
                <BackButton />
              </div>
            </div>
          </div>
        )}

        {activeTab === "settings" && (
          <div className="flex flex-col items-center justify-center min-h-[70vh] py-10">
            <div className="w-full max-w-xl space-y-6">
              <AccountSecurityCard
                user={user}
                onEmailUpdated={(updatedEmail) => {
                  setUser((prev) => (prev ? { ...prev, email: updatedEmail } : prev));
                  setProfile((prev) => (prev ? { ...prev, email: updatedEmail } : prev));
                }}
              />
              <div className="flex justify-center">
                <BackButton />
              </div>
            </div>
          </div>
        )}
      </DashboardShell>

      {calendarSelectedEvent && (() => {
        const img = getImageUrl(calendarSelectedEvent.image_urls?.[0] || calendarSelectedEvent.image_url);
        const startDateVal = calendarSelectedEvent.event_date || calendarSelectedEvent.date;
        const endDateVal = [calendarSelectedEvent.event_end_date || calendarSelectedEvent.end_date].find((v) => v && String(v) >= String(startDateVal)) || null; // never before the start date
        const matchedReg = registrations.find((r) => String(r.event_id) === String(calendarSelectedEvent.id));
        const alreadyRegistered = Boolean(matchedReg);
        const matchedSerial = matchedReg ? resolveRegistrationSerial(matchedReg) : "";
        const alreadyInterested = interestedEvents.some((ev) => String(ev.id) === String(calendarSelectedEvent.id));
        const duplicateMatches = duplicatesByEventId.get(String(calendarSelectedEvent.id)) || [];

        return (
          <div
            className="fixed inset-0 bg-slate-950/60 backdrop-blur-sm flex items-center justify-center p-4 z-50"
            onClick={() => setCalendarSelectedEvent(null)}
          >
            <div
              className="bg-white dark:bg-slate-900 rounded-2xl max-w-lg w-full overflow-hidden shadow-2xl max-h-[90vh] overflow-y-auto border border-stone-100 dark:border-slate-800 text-xs font-semibold"
              onClick={(e) => e.stopPropagation()}
            >
              {img && (
                <button
                  type="button"
                  onClick={() => setViewerSrc(img)}
                  className="relative w-full aspect-[16/9] bg-stone-100 dark:bg-slate-800 block group overflow-hidden"
                >
                  <img
                    src={img}
                    alt={calendarSelectedEvent.event_name}
                    className="w-full h-full object-cover"
                    onError={(e) => {
                      e.target.src = "https://images.unsplash.com/photo-1540575467063-178a50c2df87?auto=format&fit=crop&w=600&q=80";
                    }}
                  />
                  <span className="absolute bottom-2.5 right-2.5 px-2.5 py-1 bg-black/65 text-white text-[10px] font-bold rounded-full opacity-0 group-hover:opacity-100 transition-opacity">
                    View full photo
                  </span>
                </button>
              )}

              <div className="p-6 sm:p-8 space-y-4">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={`px-2.5 py-1 text-[10px] font-black rounded-full uppercase ${phaseBadge[getPhase(calendarSelectedEvent.status)]}`}>
                    {getPhase(calendarSelectedEvent.status) === "Ongoing" ? "Happening now" : getPhase(calendarSelectedEvent.status)}
                  </span>
                  <span className="px-2.5 py-1 text-[10px] font-bold rounded-full uppercase bg-stone-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                    {REG_TYPE_LABEL[regTypeOf(calendarSelectedEvent)]}
                  </span>
                  {alreadyRegistered && (
                    <span className="px-2.5 py-1 text-[10px] font-black rounded-full uppercase bg-emerald-100 text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300">
                      Registered
                    </span>
                  )}
                  {matchedSerial && (
                    <span className="px-2.5 py-1 text-[10px] font-mono font-bold rounded-full bg-stone-800 text-stone-50 dark:bg-slate-800 dark:text-slate-100 dark:border dark:border-slate-700">
                      {matchedSerial}
                    </span>
                  )}
                  {!alreadyRegistered && alreadyInterested && (
                    <span className="px-2.5 py-1 text-[10px] font-black rounded-full uppercase bg-amber-100 text-amber-800 dark:bg-amber-950/70 dark:text-amber-300">
                      ★ Interested
                    </span>
                  )}
                </div>

                <h3 className="text-xl font-black text-slate-900 dark:text-slate-100 leading-snug">{calendarSelectedEvent.event_name}</h3>

                {duplicateMatches.length > 0 && (
                  <div className="bg-amber-50/90 dark:bg-amber-950/40 border border-amber-300/80 dark:border-amber-800/70 rounded-xl p-3 text-xs text-amber-950 dark:text-amber-200 space-y-0.5">
                    <p className="text-[10px] font-black uppercase tracking-wider text-amber-800 dark:text-amber-300">
                      Duplicate / Overlapping Event Notice
                    </p>
                    <p className="font-medium">
                      Matches{" "}
                      {duplicateMatches
                        .slice(0, 2)
                        .map((m) => `"${m.event_name}" (${m.event_date || "TBA"} at ${m.venue || "TBA"})`)
                        .join(", ")}
                      .
                    </p>
                  </div>
                )}

                <p className="text-slate-600 dark:text-slate-300 leading-relaxed whitespace-pre-line">
                  {calendarSelectedEvent.description || "No event description provided."}
                </p>

                <div className="bg-stone-50 dark:bg-slate-800 border border-stone-200/80 dark:border-slate-700 rounded-xl p-4 space-y-1.5 text-slate-600 dark:text-slate-300 [&_strong]:text-slate-900 dark:[&_strong]:text-white">
                  <p><strong>Organizer:</strong> {calendarSelectedEvent.organizer_name || "Municipal Tourism Office"}</p>
                  <p><strong>Venue:</strong> {calendarSelectedEvent.venue || "TBA"}</p>
                  <p>
                    <strong>Date:</strong> {formatDate(startDateVal)}
                    {endDateVal && endDateVal !== startDateVal ? ` – ${formatDate(endDateVal)}` : ""}
                  </p>
                  <p><strong>Time:</strong> {formatTimeRange(calendarSelectedEvent) || "TBA"}</p>
                  <p>
                    <strong>Fee:</strong>{" "}
                    {calendarSelectedEvent.is_paid
                      ? `${peso(calendarSelectedEvent.fee_amount)}${regTypeOf(calendarSelectedEvent) === "group" ? " per team" : ""}`
                      : "Free"}
                  </p>
                </div>

                <div className="flex gap-3 pt-2">
                  <Link href="/programs" className="flex-1">
                    <button
                      type="button"
                      className="w-full py-3 bg-stone-800 hover:bg-stone-700 text-stone-50 dark:bg-slate-200 dark:hover:bg-white dark:text-slate-900 rounded-xl font-bold uppercase tracking-wider transition-all shadow-sm"
                    >
                      {alreadyRegistered ? "Open Public Schedule" : "Go to Programs to Join →"}
                    </button>
                  </Link>
                  <button
                    type="button"
                    onClick={() => setCalendarSelectedEvent(null)}
                    className="px-5 py-3 bg-stone-100 hover:bg-stone-200 text-slate-700 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 rounded-xl font-bold transition-all"
                  >
                    Close
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {resubmitReg && (() => {
        const event = eventsMap[resubmitReg.event_id] || {};
        const paymentMeta = parseOrganizerPaymentDetails(event);
        const cleanModalRejection = cleanRegRejectionReason(resubmitReg.rejection_reason);
        const methodOptions = [
          { value: "cash", label: "Cash" },
          ...(paymentMeta.hasBank ? [{ value: "bank", label: "Bank Payment" }] : []),
          ...(paymentMeta.hasOnline || !paymentMeta.hasBank
            ? [{ value: "online", label: "Online Payment" }]
            : []),
        ];

        return (
          <div className="fixed inset-0 bg-slate-950/60 backdrop-blur-sm flex items-center justify-center p-4 z-50">
            <div className="bg-white dark:bg-slate-900 rounded-[35px] max-w-md w-full p-8 shadow-2xl space-y-5 max-h-[90vh] overflow-y-auto border border-stone-100 dark:border-slate-800 text-xs font-semibold">
              <div>
                <span className="text-[10px] font-black text-slate-700 dark:text-slate-200 bg-stone-100 dark:bg-slate-800 border border-stone-200/80 dark:border-slate-700 px-3 py-1 rounded-full uppercase tracking-wider">
                  Resubmit Registration
                </span>
                <h2 className="text-xl font-black text-slate-900 dark:text-slate-100 mt-2">{event.event_name || "Event"}</h2>
                {cleanModalRejection && (
                  <p className="mt-2 text-rose-700 dark:text-rose-200 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800/70 rounded-xl p-3 font-medium">
                    <strong>Organizer note:</strong> {cleanModalRejection}
                  </p>
                )}
              </div>

              <div className="flex items-center justify-between">
                <span className="text-slate-600 dark:text-slate-400 uppercase">Registration fee</span>
                <span className="text-lg font-black text-slate-900 dark:text-slate-100">{peso(event.fee_amount)}</span>
              </div>

              <div className={`grid ${methodOptions.length === 3 ? "grid-cols-1 sm:grid-cols-3" : "grid-cols-2"} gap-2`}>
                {methodOptions.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => setResubForm({ ...resubForm, method: opt.value })}
                    className={`py-3 px-2 rounded-xl border-2 font-bold transition-all text-center ${
                      resubForm.method === opt.value
                        ? "border-stone-800 bg-stone-50 text-slate-900 shadow-sm dark:border-slate-200 dark:bg-slate-800 dark:text-slate-100"
                        : "border-stone-200 bg-white text-slate-500 hover:border-stone-400 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400 dark:hover:border-slate-500"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              {resubForm.method === "cash" && (
                <div className="bg-stone-50 dark:bg-slate-800 border border-stone-200 dark:border-slate-700 rounded-xl p-3 space-y-1">
                  <p className="text-[10px] font-black text-slate-400 dark:text-slate-400 uppercase tracking-wider">Pay your cash here</p>
                  <p className="text-slate-800 dark:text-slate-200 whitespace-pre-line">
                    {event.cash_payment_details || "The organizer has not stated a cash payment location yet."}
                  </p>
                </div>
              )}

              {resubForm.method === "bank" && (
                <div className="space-y-4">
                  <div className="bg-stone-50 dark:bg-slate-800 border border-stone-200 dark:border-slate-700 rounded-xl p-3.5 space-y-2.5">
                    <p className="text-[10px] font-black text-slate-400 dark:text-slate-400 uppercase tracking-wider">
                      Bank Transfer Account Details
                    </p>
                    <div className="space-y-1.5">
                      <div>
                        <span className="block text-[10px] font-bold uppercase text-slate-400 dark:text-slate-500">
                          Bank Name
                        </span>
                        <span className="font-black text-slate-900 dark:text-slate-100">
                          {paymentMeta.bankName || "N/A"}
                        </span>
                      </div>
                      <div>
                        <span className="block text-[10px] font-bold uppercase text-slate-400 dark:text-slate-500">
                          Account Name
                        </span>
                        <span className="font-bold text-slate-900 dark:text-slate-100">
                          {paymentMeta.bankAccountName || "N/A"}
                        </span>
                      </div>
                      <div>
                        <span className="block text-[10px] font-bold uppercase text-slate-400 dark:text-slate-500">
                          Account Number
                        </span>
                        <div className="flex items-center gap-2 mt-0.5">
                          <span className="font-mono font-black text-slate-900 dark:text-slate-100">
                            {paymentMeta.bankAccountNumber || "N/A"}
                          </span>
                          {paymentMeta.bankAccountNumber && (
                            <button
                              type="button"
                              onClick={() => handleCopySerial(paymentMeta.bankAccountNumber, "Account Number")}
                              className="px-2 py-0.5 rounded-md bg-stone-200 hover:bg-stone-300 text-slate-800 dark:bg-slate-700 dark:hover:bg-slate-600 dark:text-slate-100 text-[10px] font-bold transition-all"
                            >
                              {copiedSerialId === paymentMeta.bankAccountNumber ? "Copied ✓" : "Copy"}
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 mb-1">PAYMENT REFERENCE NO.</label>
                    <input
                      type="text"
                      placeholder="Reference number from your bank transfer receipt"
                      value={resubForm.reference}
                      onChange={(e) => setResubForm({ ...resubForm, reference: e.target.value })}
                      className="w-full p-3 bg-stone-50 dark:bg-slate-800 border border-stone-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-stone-400/30"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 mb-1">RECEIPT SCREENSHOT (OPTIONAL)</label>
                    <FilePicker files={resubProof} onChange={setResubProof} multiple={false} accept="image/*" label="Attach receipt photo" />
                  </div>
                </div>
              )}

              {resubForm.method === "online" && (
                <div className="space-y-4">
                  <div className="bg-stone-50 dark:bg-slate-800 border border-stone-200 dark:border-slate-700 rounded-xl p-3 space-y-1">
                    <p className="text-[10px] font-black text-slate-400 dark:text-slate-400 uppercase tracking-wider">Online Payment Details</p>
                    <p className="text-slate-800 dark:text-slate-200 whitespace-pre-line">
                      {paymentMeta.onlineDetails || "The organizer has not provided online e-wallet payment details yet."}
                    </p>
                  </div>
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 mb-1">PAYMENT REFERENCE NO.</label>
                    <input
                      type="text"
                      placeholder="Reference number from your receipt"
                      value={resubForm.reference}
                      onChange={(e) => setResubForm({ ...resubForm, reference: e.target.value })}
                      className="w-full p-3 bg-stone-50 dark:bg-slate-800 border border-stone-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-stone-400/30"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 mb-1">RECEIPT SCREENSHOT (OPTIONAL)</label>
                    <FilePicker files={resubProof} onChange={setResubProof} multiple={false} accept="image/*" label="Attach receipt photo" />
                  </div>
                </div>
              )}

              <div className="flex gap-3 pt-2">
                <button
                  onClick={handleResubmit}
                  disabled={resubSaving}
                  className="w-full py-3.5 bg-stone-800 hover:bg-stone-700 text-stone-50 dark:bg-slate-200 dark:hover:bg-white dark:text-slate-900 disabled:opacity-60 rounded-xl font-bold uppercase tracking-wider transition-all shadow-sm text-center"
                >
                  {resubSaving ? "Submitting..." : "Resubmit"}
                </button>
                <button
                  onClick={() => setResubmitReg(null)}
                  disabled={resubSaving}
                  className="px-5 py-3.5 bg-stone-100 hover:bg-stone-200 text-slate-700 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 rounded-xl font-bold transition-all text-center"
                >
                  Cancel
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {viewerSrc && <ImageLightbox src={viewerSrc} alt="Event photo" onClose={() => setViewerSrc(null)} />}
      {feedbackUI}
    </div>
  );
}