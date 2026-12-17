"use client";

import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";
import Button from "@/components/ui/Button";
import ImageLightbox from "@/components/ui/ImageLightbox";
import { useFeedback } from "@/components/ui/Feedback";
import { FilePicker } from "@/components/ui/Attachments";
import { ImageCarousel } from "@/components/ui/ImageCarousel";
import EventCalendar from "@/components/ui/EventCalendar";
import { uploadAttachments, validateFiles, peso, getImageList } from "@/lib/eventHelpers";
import {
  withLiveStatus,
  useNow,
  formatTimeRange,
  loadInterested,
  saveInterested,
  msUntilStart,
  DAY_MS,
  regTypeOf,
  teamMembersOf,
} from "@/lib/eventSchedule";
import {
  normalizePhMobile,
  cleanPhoneTyping,
  PHONE_HINT,
  countHeldSlots,
  maxSlotsOf,
  bookingErrorMessage,
} from "@/lib/bookingRules";

const DEFAULT_EVENT_IMAGE =
  "https://images.unsplash.com/photo-1514525253161-7a46d19cd819?auto=format&fit=crop&w=800&q=80";

const PUBLIC_STATUSES = ["approved", "upcoming", "ongoing", "completed", "cancellation requested", "rescheduled"];
// Live statuses that still accept new bookings (kept in sync with the database trigger).
const BOOKABLE_STATUSES = ["approved", "upcoming", "ongoing", "cancellation requested", "rescheduled"];
const PH_MOBILE_REGEX = /^09\d{9}$/;
// Accepts 09XXXXXXXXX and +63 / 63 forms (also pasted with spaces or dashes) and stores 09XXXXXXXXX.
const sanitizePhoneInput = (value) => normalizePhMobile(value) || cleanPhoneTyping(value);

// Pre-fills the Event Participation Form from the signed-in tourist's account details.
// Only fields the profile actually has are returned, so nothing the tourist typed is blanked out.
const GENDER_OPTIONS = ["Male", "Female", "Other"];
const CIVIL_STATUS_OPTIONS = ["Single", "Married", "Widowed", "Separated"];
const matchOption = (value, options) =>
  options.find((o) => o.toLowerCase() === String(value ?? "").trim().toLowerCase()) || null;

function profileToRegForm(profile, email) {
  const patch = {};
  const fullName = String(profile?.full_name ?? "").trim().replace(/\s+/g, " ");
  if (fullName) {
    const parts = fullName.split(" ");
    patch.firstName = parts[0];
    patch.lastName = parts.slice(1).join(" ");
  }
  const gender = matchOption(profile?.sex, GENDER_OPTIONS);
  if (gender) patch.gender = gender;
  const age = parseInt(profile?.age, 10);
  if (age >= 1 && age <= 120) patch.age = String(age);
  const civil = matchOption(profile?.civil_status, CIVIL_STATUS_OPTIONS);
  if (civil) patch.civilStatus = civil;
  const address = String(profile?.address ?? "").trim();
  if (address) patch.homeAddress = address;
  const phone = normalizePhMobile(profile?.contact_number);
  if (phone) patch.phoneNumber = phone;
  const mail = String(email || profile?.email || "").trim();
  if (mail) patch.email = mail;
  return patch;
}
const PHONE_FORMAT_HINT = `Enter a valid PH mobile number (${PHONE_HINT})`;
const norm = (s) => (typeof s === "string" || typeof s === "number" ? String(s).trim().toLowerCase() : "");

const readCachedRole = (userId) => {
  if (!userId || typeof window === "undefined") return "";
  try {
    return norm(window.sessionStorage.getItem(`daet:role:${userId}`));
  } catch {
    return "";
  }
};

const writeCachedRole = (userId, role) => {
  if (!userId || typeof window === "undefined") return;
  try {
    if (role) {
      window.sessionStorage.setItem(`daet:role:${userId}`, norm(role));
    } else {
      window.sessionStorage.removeItem(`daet:role:${userId}`);
    }
  } catch {
  }
};

const resolveRegistrationSerial = (r) => {
  if (!r) return "";
  if (r.serial_id) return String(r.serial_id).trim().toUpperCase();
  if (r.ticket_serial) return String(r.ticket_serial).trim().toUpperCase();
  if (r.serial_number) return String(r.serial_number).trim().toUpperCase();
  const st = norm(r.registration_status);
  if ((st === "confirmed" || st === "approved") && r.id != null) {
    const evPart = String(r.event_id || "0").replace(/[^a-zA-Z0-9]/g, "").slice(0, 4).toUpperCase() || "EV";
    const idPart = String(r.id).replace(/[^a-zA-Z0-9]/g, "").slice(-6).toUpperCase().padStart(6, "0");
    return `DAET-${evPart}-${idPart}`;
  }
  return "";
};

const resolveAttendanceState = (r) => {
  if (!r) return "unmarked";
  const raw = norm(r.attendance_status);
  if (
    raw === "confirmed" ||
    raw === "present" ||
    r.attendance_confirmed === true ||
    r.organizer_confirmed_attendance === true
  ) {
    return "confirmed";
  }
  if (
    raw === "marked" ||
    raw === "checked_in" ||
    raw === "pending_confirmation" ||
    r.tourist_checked_in === true ||
    Boolean(r.checked_in_at)
  ) {
    return "marked";
  }
  return "unmarked";
};

const getPhase = (status) => {
  const s = norm(status);
  if (s === "ongoing") return "Ongoing";
  if (s === "completed") return "Completed";
  if (s === "rescheduled") return "Rescheduled";
  return "Upcoming";
};

// Registration deadlines are calendar days in Philippine time, the same as the database check.
const manilaDateKey = (d = new Date()) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);

const isRegistrationClosed = (ev, now = new Date()) =>
  Boolean(ev?.registration_deadline) && manilaDateKey(now) > String(ev.registration_deadline).slice(0, 10);

const parseDate = (v) => {
  if (!v) return null;
  const d = /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T00:00:00`) : new Date(v);
  return isNaN(d.getTime()) ? null : d;
};

const formatLongDate = (v) => {
  const d = parseDate(v);
  return d ? d.toLocaleDateString(undefined, { weekday: "short", month: "long", day: "numeric", year: "numeric" }) : "Date to be announced";
};

const formatEventDateRange = (startDateStr, endDateStr) => {
  const startFormatted = formatLongDate(startDateStr);
  if (!endDateStr || endDateStr === startDateStr) {
    return startFormatted;
  }
  const endFormatted = formatLongDate(endDateStr);
  return `${startFormatted} – ${endFormatted}`;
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

const phaseBadge = {
  Upcoming: "bg-blue-900 text-white dark:bg-blue-600 dark:text-white",
  Ongoing: "bg-emerald-600 text-white dark:bg-emerald-600 dark:text-white",
  Completed: "bg-slate-600 text-white dark:bg-slate-700 dark:text-slate-200",
  Rescheduled: "bg-amber-600 text-white dark:bg-amber-600 dark:text-white",
};

export default function ProgramsPage() {
  const router = useRouter();
  const { notify, feedbackUI } = useFeedback();

  const [user, setUser] = useState(null);
  const [userProfile, setUserProfile] = useState(null);
  const [loadingProfile, setLoadingProfile] = useState(true);
  const [cachedRoleState, setCachedRoleState] = useState({ userId: null, role: "" });

  const [rawEvents, setEvents] = useState([]);
  const now = useNow(30000);
  const events = useMemo(() => rawEvents.map((e) => withLiveStatus(e, now)), [rawEvents, now]);

  const [registrations, setRegistrations] = useState([]);
  // Slots held per event, from the database. Bookings themselves are private, so the list
  // cannot count them from rows any more.
  const [slotCounts, setSlotCounts] = useState({});
  const [interestedEvents, setInterestedEvents] = useState([]);
  const [fetchingEvents, setFetchingEvents] = useState(true);
  const [activeFilter, setActiveFilter] = useState("All");
  const [scheduleView, setScheduleView] = useState("list");
  const [search, setSearch] = useState("");

  const [viewingDetailsEvent, setViewingDetailsEvent] = useState(null);
  const [activeImageIdx, setActiveImageIdx] = useState(0);
  const [participatingEvent, setParticipatingEvent] = useState(null);
  const [authRequiredEvent, setAuthRequiredEvent] = useState(null);
  const [viewerSrc, setViewerSrc] = useState(null);

  const [myRegisteredIds, setMyRegisteredIds] = useState([]);
  const [myRegStatus, setMyRegStatus] = useState({});
  const [myRegistrationsByEventId, setMyRegistrationsByEventId] = useState({});

  const [issuedPassInfo, setIssuedPassInfo] = useState(null);
  const [verifyModalOpen, setVerifyModalOpen] = useState(false);
  const [verifyQuery, setVerifyQuery] = useState("");
  const [verifyingSerial, setVerifyingSerial] = useState(false);
  const [verifyResult, setVerifyResult] = useState(null);

  const [payForm, setPayForm] = useState({ method: "cash", reference: "" });
  const [proofFile, setProofFile] = useState([]);
  const [acceptedTC, setAcceptedTC] = useState(false);

  const [regForm, setRegForm] = useState({
    firstName: "",
    lastName: "",
    gender: "Male",
    age: "",
    civilStatus: "Single",
    homeAddress: "",
    phoneNumber: "",
    email: "",
  });
  const [submittingReg, setSubmittingReg] = useState(false);
  const regSubmitLockRef = useRef(false);

  const [teamName, setTeamName] = useState("");
  const [teamMembers, setTeamMembers] = useState([]);
  const [interestBusy, setInterestBusy] = useState(null);

  const OFFICIAL_ADMIN_EMAIL = "admin.daet@gmail.com";

  const applyUserRegistrations = useCallback((rows) => {
    const ordered = [...(rows || [])].sort((a, b) => {
      const ca = a.created_at ? new Date(a.created_at).getTime() : 0;
      const cb = b.created_at ? new Date(b.created_at).getTime() : 0;
      if (ca !== cb) return ca - cb;
      return (Number(a.id) || 0) - (Number(b.id) || 0);
    });

    setMyRegisteredIds([...new Set(ordered.map((r) => String(r.event_id)))]);
    const map = {};
    const regMap = {};
    ordered.forEach((r) => {
      map[String(r.event_id)] = r.registration_status || "Confirmed";
      regMap[String(r.event_id)] = r;
    });
    setMyRegStatus(map);
    setMyRegistrationsByEventId(regMap);
  }, []);

  const refreshUserRegistrations = useCallback(
    async (uid) => {
      if (!uid) return;
      const { data, error } = await supabase
        .from("event_registrations")
        .select("*")
        .eq("user_id", uid);
      if (!error && data) {
        applyUserRegistrations(data);
      }
    },
    [applyUserRegistrations]
  );

  useEffect(() => {
    let active = true;

    const fetchProfileWithRetry = async (userId) => {
      const { data, error } = await supabase
        .from("profiles")
        .select("*")
        .eq("id", userId)
        .single();
      if (!error && data) return data;
      const retry = await supabase
        .from("profiles")
        .select("*")
        .eq("id", userId)
        .single();
      return retry.data || null;
    };

    const loadProfile = async (sessionUser) => {
      if (!active) return;
      if (!sessionUser) {
        setUser(null);
        setUserProfile(null);
        setCachedRoleState({ userId: null, role: "" });
        setLoadingProfile(false);
        return;
      }

      setUser(sessionUser);
      setUserProfile((prev) => (prev?.id === sessionUser.id ? prev : null));
      setCachedRoleState({ userId: sessionUser.id, role: readCachedRole(sessionUser.id) });
      setLoadingProfile(true);

      const profile = await fetchProfileWithRetry(sessionUser.id);
      if (!active) return;

      if (profile) {
        setUserProfile(profile);
        if (profile.role) {
          writeCachedRole(sessionUser.id, profile.role);
          setCachedRoleState({ userId: sessionUser.id, role: norm(profile.role) });
        }
        setRegForm((prev) => ({ ...prev, ...profileToRegForm(profile, sessionUser.email) }));
      }
      setLoadingProfile(false);
    };

    supabase.auth.getSession().then(({ data: { session } }) => loadProfile(session?.user || null));

    // Supabase calls are started just after this callback returns; calling them inside it can freeze later requests.
    const { data: authListener } = supabase.auth.onAuthStateChange((_event, session) => {
      const sessionUser = session?.user || null;
      setTimeout(() => loadProfile(sessionUser), 0);
    });

    return () => {
      active = false;
      authListener.subscription.unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!user?.id) {
      setMyRegisteredIds([]);
      setMyRegStatus({});
      setMyRegistrationsByEventId({});
      setInterestedEvents([]);
      return;
    }

    refreshUserRegistrations(user.id);

    const loadInterestedEvents = async () => {
      const { data, error } = await supabase.from("interested_events").select("event_id").eq("user_id", user.id);
      if (error) {
        setInterestedEvents(loadInterested(user.id));
        return;
      }
      let ids = (data || []).map((r) => String(r.event_id));

      const local = loadInterested(user.id).filter((id) => !ids.includes(id));
      if (local.length > 0) {
        const { error: importError } = await supabase
          .from("interested_events")
          .upsert(local.map((id) => ({ user_id: user.id, event_id: id })), { onConflict: "user_id,event_id", ignoreDuplicates: true });
        if (!importError) {
          ids = [...ids, ...local];
          saveInterested(user.id, []);
        }
      }
      setInterestedEvents(ids);
    };
    loadInterestedEvents();

    const channel = supabase
      .channel(`programs-reg-sync-${user.id}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "event_registrations",
          filter: `user_id=eq.${user.id}`,
        },
        () => {
          refreshUserRegistrations(user.id);
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [user?.id, refreshUserRegistrations]);

  useEffect(() => {
    if (!user?.id || events.length === 0 || interestedEvents.length === 0) return;
    const due = events.filter((ev) => {
      if (!interestedEvents.includes(String(ev.id))) return false;
      const phase = getPhase(ev.status);
      if (phase === "Completed") return false;
      if (phase === "Ongoing") return true;
      const diff = msUntilStart(ev, new Date());
      return diff !== null && diff > 0 && diff <= DAY_MS;
    });
    if (due.length === 0) return;

    const seenKey = `daet:reminded:${user.id}`;
    let seen = [];
    try {
      seen = JSON.parse(window.sessionStorage.getItem(seenKey) || "[]");
    } catch {
      seen = [];
    }
    const fresh = due.filter((ev) => !seen.includes(String(ev.id)));
    if (fresh.length === 0) return;
    try {
      window.sessionStorage.setItem(seenKey, JSON.stringify([...seen, ...fresh.map((ev) => String(ev.id))]));
    } catch {
    }
    notify(
      fresh.length === 1
        ? `Reminder: "${fresh[0].event_name}" ${getPhase(fresh[0].status) === "Ongoing" ? "is happening now." : "starts within the next day."}`
        : `Reminder: ${fresh.length} events you are interested in start within the next day.`,
      "info"
    );
  }, [user?.id, events, interestedEvents]);

  const fetchEvents = useCallback(
    async (silent = false) => {
      if (!silent) setFetchingEvents(true);
      try {
        const [evRes, regRes, countRes] = await Promise.all([
          supabase.from("tourism_programs").select("*").order("created_at", { ascending: false }),
          // Only the visitor's own bookings (slot totals come from event_slot_counts). Signed-out visitors have none.
          user?.id
            ? supabase.from("event_registrations").select("*").eq("user_id", user.id)
            : Promise.resolve({ data: [], error: null }),
          supabase.rpc("event_slot_counts"),
        ]);

        if (evRes.error) throw evRes.error;
        setEvents((evRes.data || []).filter((e) => PUBLIC_STATUSES.includes(norm(e.status))));
        const allRegs = regRes.data || [];
        setRegistrations(allRegs);
        if (!countRes.error) {
          setSlotCounts(Object.fromEntries((countRes.data || []).map((c) => [String(c.event_id), Number(c.held) || 0])));
        }

        if (user?.id) {
          const mine = allRegs.filter((r) => String(r.user_id) === String(user.id));
          if (mine.length > 0) {
            applyUserRegistrations(mine);
          } else {
            refreshUserRegistrations(user.id);
          }
        }
      } catch (error) {
      } finally {
        setFetchingEvents(false);
      }
    },
    [user?.id, applyUserRegistrations, refreshUserRegistrations]
  );

  useEffect(() => {
    fetchEvents();
    const onVisible = () => {
      if (document.visibilityState === "visible") fetchEvents(true);
    };
    const onFocus = () => fetchEvents(true);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onFocus);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onFocus);
    };
  }, [fetchEvents]);

  const handleLogout = async () => {
    if (user?.id) writeCachedRole(user.id, "");
    await supabase.auth.signOut();
    setUser(null);
    setUserProfile(null);
    setCachedRoleState({ userId: null, role: "" });
    router.push("/programs");
  };

  const resolvedRole = norm(
    userProfile?.role ||
      (cachedRoleState.userId === user?.id ? cachedRoleState.role : "") ||
      user?.user_metadata?.role
  );

  const isAdmin =
    !!user && (user.email?.toLowerCase() === OFFICIAL_ADMIN_EMAIL.toLowerCase() || resolvedRole === "admin");

  const isOrganizer = !!user && !isAdmin && resolvedRole === "organizer";

  const isRoleReady =
    !user ||
    isAdmin ||
    Boolean(resolvedRole) ||
    !loadingProfile;

  // Slots held by pending, resubmitted and confirmed registrations (refunded ones free their slot).
  const getConfirmedCount = (eventId) => {
    const key = String(eventId);
    if (Object.prototype.hasOwnProperty.call(slotCounts, key)) return slotCounts[key];
    return Object.keys(slotCounts).length > 0 ? 0 : countHeldSlots(registrations, eventId);
  };

  const copyText = async (text, label = "Serial ID") => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      notify(`${label} copied to clipboard: ${text}`, "info");
    } catch {
      notify(`${label}: ${text}`, "info");
    }
  };

  const openVerifyWithSerial = (serial = "") => {
    setVerifyQuery(serial);
    setVerifyResult(null);
    setVerifyModalOpen(true);
    if (serial) {
      runSerialVerification(serial);
    }
  };

  const runSerialVerification = async (rawCode) => {
    const code = String(rawCode ?? verifyQuery).trim().toUpperCase();
    if (!code) {
      notify("Please enter a Serial ID (e.g. DAET-12-000045) to verify.", "info");
      return;
    }

    setVerifyingSerial(true);
    setVerifyResult(null);

    try {
      const eventMatch = events.find(
        (ev) => ev.serial_id && String(ev.serial_id).trim().toUpperCase() === code
      );
      if (eventMatch) {
        setVerifyResult({
          status: "verified_event",
          serial: code,
          event: eventMatch,
        });
        return;
      }

      const poolMap = new Map();
      [...registrations, ...Object.values(myRegistrationsByEventId)].forEach((r) => {
        if (r && r.id != null) poolMap.set(String(r.id), r);
      });

      const subMatch = code.match(/^(DAET-[A-Z0-9]+-[A-Z0-9]+)-(\d+)$/);
      const baseCode = subMatch ? subMatch[1] : code;
      const memberSlot = subMatch ? parseInt(subMatch[2], 10) : null;

      let matchedReg = null;
      for (const r of poolMap.values()) {
        const regSerial = resolveRegistrationSerial(r);
        if (regSerial && (regSerial === code || regSerial === baseCode)) {
          matchedReg = r;
          break;
        }
      }

      if (!matchedReg) {
        const idTokenMatch = baseCode.match(/^DAET-[A-Z0-9]+-0*([A-Z0-9]+)$/);
        const rawIdCandidate = idTokenMatch ? idTokenMatch[1] : "";
        if (rawIdCandidate) {
          const { data: directRows } = await supabase
            .from("event_registrations")
            .select("*")
            .eq("id", /^\d+$/.test(rawIdCandidate) ? Number(rawIdCandidate) : rawIdCandidate)
            .limit(1);

          if (directRows && directRows[0]) {
            const candidate = directRows[0];
            const computed = resolveRegistrationSerial(candidate);
            if (!computed || computed === baseCode || computed === code) {
              matchedReg = candidate;
            }
          }
        }
      }

      if (!matchedReg) {
        setVerifyResult({
          status: "not_found",
          serial: code,
        });
        return;
      }

      let matchedEvent = events.find((ev) => String(ev.id) === String(matchedReg.event_id)) || null;
      if (!matchedEvent && matchedReg.event_id != null) {
        const { data: evRow } = await supabase
          .from("tourism_programs")
          .select("*")
          .eq("id", matchedReg.event_id)
          .single();
        if (evRow) matchedEvent = withLiveStatus(evRow, now);
      }

      const members = teamMembersOf(matchedReg);
      let memberEntry = null;
      if (memberSlot && members.length > 0) {
        memberEntry = members[memberSlot - 1] || null;
        if (!memberEntry) {
          setVerifyResult({
            status: "not_found",
            serial: code,
          });
          return;
        }
      }

      const regStatusNorm = norm(matchedReg.registration_status) || "confirmed";
      setVerifyResult({
        status:
          regStatusNorm === "confirmed" || regStatusNorm === "approved"
            ? "verified"
            : regStatusNorm === "pending"
            ? "pending"
            : "rejected",
        serial: code,
        baseSerial: resolveRegistrationSerial(matchedReg) || baseCode,
        memberSlot,
        memberEntry,
        registration: matchedReg,
        event: matchedEvent,
        attendance: resolveAttendanceState(matchedReg),
      });
    } catch (err) {
      console.error("Serial verification error:", err);
      notify("Unable to complete Serial ID verification right now.");
    } finally {
      setVerifyingSerial(false);
    }
  };

  const toggleInterest = async (e, eventId) => {
    e?.stopPropagation?.();
    if (!user) {
      notify("Please log in to mark events as interested.", "info");
      return;
    }
    const key = String(eventId);
    if (interestBusy === key) return;
    const isAlready = interestedEvents.includes(key);
    setInterestBusy(key);

    try {
      if (isAlready) {
        const { error } = await supabase.from("interested_events").delete().eq("user_id", user.id).eq("event_id", eventId);
        if (error) throw error;
        setInterestedEvents((prev) => prev.filter((id) => id !== key));
        notify("Removed from your interested list.", "info");
      } else {
        const { error } = await supabase.from("interested_events").insert([{ user_id: user.id, event_id: eventId }]);
        if (error && error.code !== "23505") throw error;
        setInterestedEvents((prev) => (prev.includes(key) ? prev : [...prev, key]));
        if (isAdmin || isOrganizer) {
          notify("Saved to your interested list.", "info");
        } else {
          notify("Marked as interested! You will get a reminder in your Tourist Portal 1 day before the event.", "info");
        }
      }
    } catch (err) {
      notify("Could not update your interest: " + (err.message || "Unknown error"));
    } finally {
      setInterestBusy(null);
    }
  };

  const handleParticipateClick = (e, event) => {
    e?.stopPropagation?.();
    if (regTypeOf(event) === "interested") {
      toggleInterest(e, event.id);
      return;
    }
    if (!user) {
      setAuthRequiredEvent(event);
    } else if (!isRoleReady) {
      notify("Verifying your account role, please try again in a moment.", "info");
    } else if (isAdmin) {
      notify("Administrators manage events from the Admin Control Center and cannot register as participants.", "info");
    } else if (isOrganizer) {
      notify("Event organizers manage programs from the Organizer Control Center and cannot join as tourists.", "info");
    } else if (userProfile && userProfile.status !== "Approved") {
      notify("Your account is still pending admin verification.", "info");
    } else if (norm(event.status) === "completed") {
      notify("This event has already been completed.", "info");
    } else if (myRegisteredIds.includes(String(event.id))) {
      const st = norm(myRegStatus[String(event.id)]) || "confirmed";
      notify(
        st === "pending"
          ? "Your registration is pending until the organizer confirms your payment. You can follow it in your Tourist Portal."
          : st === "rejected"
          ? "Your registration was rejected. Open your Tourist Portal to resubmit it."
          : "You are already registered for this event. You can review your Serial ID in your Tourist Portal.",
        "info"
      );
    } else if (isRegistrationClosed(event)) {
      notify(`Registration for this event closed on ${formatLongDate(event.registration_deadline)}.`, "info");
    } else {
      const max = event.max_slots ? parseInt(event.max_slots, 10) : null;
      const current = getConfirmedCount(event.id);
      if (max !== null && current >= max) {
        notify("The quota limit for this event has been reached. Registration is now closed.", "info");
        return;
      }
      openRegistration(event);
    }
  };

  const openRegistration = (event) => {
    // Always start from the tourist's saved account details.
    if (userProfile) setRegForm((prev) => ({ ...prev, ...profileToRegForm(userProfile, user?.email) }));
    setPayForm({ method: "cash", reference: "" });
    setProofFile([]);
    setAcceptedTC(false);
    setTeamName("");
    if (regTypeOf(event) === "group") {
      const others = Math.max(0, (parseInt(event.team_size, 10) || 2) - 1);
      setTeamMembers(
        Array.from({ length: others }, () => ({ firstName: "", lastName: "", gender: "Male", age: "", homeAddress: "", phoneNumber: "" }))
      );
    } else {
      setTeamMembers([]);
    }
    setActiveImageIdx(0);
    setParticipatingEvent(event);
  };

  const updateMember = (i, patch) => setTeamMembers((prev) => prev.map((m, idx) => (idx === i ? { ...m, ...patch } : m)));

  const regInfo = (eventId) => {
    const key = String(eventId);
    if (!myRegisteredIds.includes(key)) return null;
    const st = norm(myRegStatus[key]) || "confirmed";
    if (st === "pending") return { label: "Pending approval", cls: "bg-amber-100 text-amber-800 border border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800/60" };
    if (st === "rejected") return { label: "Rejected - open portal", cls: "bg-red-100 text-red-700 border border-red-200 dark:bg-red-950/60 dark:text-red-300 dark:border-red-800/60" };
    return { label: "Registered ✓", cls: "bg-emerald-100 text-emerald-800 border border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800/60" };
  };

  const handleRegisterSubmit = async (e) => {
    e.preventDefault();
    // A second click / Enter while the first request is running must not create a second booking.
    if (regSubmitLockRef.current || submittingReg) return;
    if (!acceptedTC) {
      return notify("You must read and agree to the Terms and Conditions before registering.", "info");
    }
    regSubmitLockRef.current = true;
    setSubmittingReg(true);

    try {
      // Re-check availability against the database right before booking - the list on screen may be stale.
      const [liveEventRes, liveCountRes] = await Promise.all([
        supabase.from("tourism_programs").select("*").eq("id", participatingEvent.id).single(),
        supabase.rpc("event_slot_counts"),
      ]);
      const liveEvent = liveEventRes.data || participatingEvent;
      const liveStatus = norm(withLiveStatus(liveEvent, new Date()).status);
      if (!BOOKABLE_STATUSES.includes(liveStatus)) {
        notify(
          liveStatus === "completed"
            ? "This event has already been completed."
            : "This event is no longer open for registration.",
          "info"
        );
        setParticipatingEvent(null);
        fetchEvents(true);
        return;
      }

      const max = maxSlotsOf(liveEvent);
      const liveCount = liveCountRes.error
        ? null
        : (liveCountRes.data || []).find((c) => String(c.event_id) === String(liveEvent.id));
      const current = liveCountRes.error ? getConfirmedCount(liveEvent.id) : Number(liveCount?.held) || 0;
      if (max !== null && current >= max) {
        notify("This event is fully booked. All available slots have been taken, so registration is now closed.", "info");
        setParticipatingEvent(null);
        fetchEvents(true);
        return;
      }

      const { data: existing } = await supabase
        .from("event_registrations")
        .select("id")
        .eq("event_id", participatingEvent.id)
        .eq("user_id", user.id)
        .limit(1);

      if (existing && existing.length > 0) {
        setMyRegisteredIds((prev) => [...new Set([...prev, String(participatingEvent.id)])]);
        setParticipatingEvent(null);
        notify("You are already registered for this event. You can review it in your Tourist Portal.", "info");
        return;
      }

      const paid = !!participatingEvent.is_paid;
      const isDigitalPayment = payForm.method === "online" || payForm.method === "bank";
      const method = isDigitalPayment ? "Online" : "Cash";

      if (paid && isDigitalPayment && !payForm.reference.trim() && proofFile.length === 0) {
        notify(
          payForm.method === "bank"
            ? "For bank payments, please enter your payment reference number or attach a screenshot of your receipt."
            : "For online payments, please enter your payment reference number or attach a screenshot of your receipt.",
          "info"
        );
        setSubmittingReg(false);
        return;
      }
      const proofError = validateFiles(proofFile);
      if (paid && proofError) {
        notify(proofError);
        setSubmittingReg(false);
        return;
      }

      const cleanLeaderPhone = sanitizePhoneInput(regForm.phoneNumber);
      if (!PH_MOBILE_REGEX.test(cleanLeaderPhone)) {
        notify(`Please enter a valid Philippine mobile number (${PHONE_HINT}).`, "info");
        setSubmittingReg(false);
        return;
      }

      const isGroup = regTypeOf(participatingEvent) === "group";
      let teamPayload = {};
      if (isGroup) {
        if (!teamName.trim()) {
          notify("Please enter your team / group name.", "info");
          setSubmittingReg(false);
          return;
        }
        for (let i = 0; i < teamMembers.length; i += 1) {
          const m = teamMembers[i];
          if (!m.firstName.trim() || !m.lastName.trim() || !m.age || !m.homeAddress.trim()) {
            notify(`Please complete the name, age and address of member ${i + 2}.`, "info");
            setSubmittingReg(false);
            return;
          }
          const cleanMemberPhone = sanitizePhoneInput(m.phoneNumber);
          if (cleanMemberPhone && !PH_MOBILE_REGEX.test(cleanMemberPhone)) {
            notify(`Member ${i + 2}'s phone number must be a valid Philippine mobile number (${PHONE_HINT}).`, "info");
            setSubmittingReg(false);
            return;
          }
        }

        teamPayload = {
          team_name: teamName.trim(),
          team_members: [
            {
              first_name: regForm.firstName.trim(),
              last_name: regForm.lastName.trim(),
              gender: regForm.gender,
              age: parseInt(regForm.age, 10),
              civil_status: regForm.civilStatus,
              home_address: regForm.homeAddress.trim(),
              phone_number: cleanLeaderPhone,
              email: regForm.email.trim(),
            },
            ...teamMembers.map((m) => ({
              first_name: m.firstName.trim(),
              last_name: m.lastName.trim(),
              gender: m.gender,
              age: parseInt(m.age, 10),
              home_address: m.homeAddress.trim(),
              phone_number: sanitizePhoneInput(m.phoneNumber) || null,
            })),
          ],
        };
      }

      let proofUrl = null;
      if (paid && isDigitalPayment && proofFile.length > 0) {
        const [uploaded] = await uploadAttachments(proofFile, "payment-proofs", { private: true });
        proofUrl = uploaded.url;
      }

      const insertRow = {
        event_id: participatingEvent.id,
        user_id: user.id,
        first_name: regForm.firstName.trim(),
        last_name: regForm.lastName.trim(),
        gender: regForm.gender,
        age: parseInt(regForm.age, 10),
        civil_status: regForm.civilStatus,
        home_address: regForm.homeAddress.trim(),
        phone_number: cleanLeaderPhone,
        email: regForm.email.trim(),
        registration_status: paid ? "Pending" : "Confirmed",
        payment_method: paid ? method : null,
        payment_reference: paid && isDigitalPayment ? payForm.reference.trim() || null : null,
        payment_proof_url: proofUrl,
        amount_due: paid ? participatingEvent.fee_amount : null,
        ...teamPayload,
      };

      const { data: insertedRows, error } = await supabase
        .from("event_registrations")
        .insert([insertRow])
        .select();

      if (error) throw error;

      const createdReg = Array.isArray(insertedRows) && insertedRows[0] ? insertedRows[0] : insertRow;
      const targetEvent = participatingEvent;
      const generatedSerial = !paid ? resolveRegistrationSerial(createdReg) : "";

      setMyRegisteredIds((prev) => [...new Set([...prev, String(targetEvent.id)])]);
      setMyRegStatus((prev) => ({ ...prev, [String(targetEvent.id)]: paid ? "Pending" : "Confirmed" }));
      setMyRegistrationsByEventId((prev) => ({ ...prev, [String(targetEvent.id)]: createdReg }));
      setParticipatingEvent(null);

      if (paid) {
        notify(
          "Registration submitted. It stays pending until the organizer confirms your payment - you will see your Serial ID in your Tourist Portal once approved.",
          "info"
        );
      } else if (generatedSerial) {
        setIssuedPassInfo({
          serial: generatedSerial,
          event: targetEvent,
          registration: createdReg,
        });
      } else {
        notify("Registration successful!", "info");
      }
      fetchEvents(true);
    } catch (err) {
      console.error("Registration submission error:", err);
      if (String(err?.code) === "23505") {
        // The database already holds a booking for this tourist and event.
        setMyRegisteredIds((prev) => [...new Set([...prev, String(participatingEvent.id)])]);
        setParticipatingEvent(null);
        refreshUserRegistrations(user.id);
      }
      notify("Registration not saved: " + bookingErrorMessage(err));
      fetchEvents(true);
    } finally {
      regSubmitLockRef.current = false;
      setSubmittingReg(false);
    }
  };

  const isGroupReg = !!participatingEvent && regTypeOf(participatingEvent) === "group";

  const paymentMeta = useMemo(
    () => parseOrganizerPaymentDetails(participatingEvent),
    [participatingEvent]
  );

  const visibleEvents = useMemo(() => {
    const q = search.trim().toLowerCase();

    return events
      .filter((event) => {
        const phase = getPhase(event.status);
        if (activeFilter !== "All" && phase !== activeFilter) return false;
        if (!q) return true;
        return [event.event_name, event.venue, event.organizer_name, event.description]
          .filter(Boolean)
          .some((field) => field.toLowerCase().includes(q));
      })
      .sort((a, b) => {
        // Completed events always sit at the very bottom; everything else keeps its usual order.
        const doneA = getPhase(a.status) === "Completed" ? 1 : 0;
        const doneB = getPhase(b.status) === "Completed" ? 1 : 0;
        if (doneA !== doneB) return doneA - doneB;
        const ca = a.created_at ? new Date(a.created_at).getTime() : 0;
        const cb = b.created_at ? new Date(b.created_at).getTime() : 0;
        if (cb !== ca) return cb - ca;
        const ia = Number(a.id) || 0;
        const ib = Number(b.id) || 0;
        return ib - ia;
      });
  }, [events, activeFilter, search]);

  const counts = useMemo(() => {
    const c = { All: events.length, Upcoming: 0, Ongoing: 0, Rescheduled: 0, Completed: 0 };
    events.forEach((e) => {
      if (c[getPhase(e.status)] !== undefined) {
        c[getPhase(e.status)] += 1;
      }
    });
    return c;
  }, [events]);

  const featuredEvent = useMemo(() => {
    const live = events.filter((e) => getPhase(e.status) !== "Completed");
    if (live.length === 0) return null;
    return [...live].sort((a, b) => {
      const oa = getPhase(a.status) === "Ongoing" ? 0 : 1;
      const ob = getPhase(b.status) === "Ongoing" ? 0 : 1;
      if (oa !== ob) return oa - ob;
      const da = parseDate(a.event_date || a.date)?.getTime() ?? Infinity;
      const db = parseDate(b.event_date || b.date)?.getTime() ?? Infinity;
      return da - db;
    })[0];
  }, [events]);

  const getImages = (ev) => {
    if (Array.isArray(ev?.image_url) && ev.image_url.length > 0) {
      return ev.image_url.map((u) => getImageList(u)[0]).filter(Boolean);
    }
    if (Array.isArray(ev?.image_urls) && ev.image_urls.length > 0) {
      return ev.image_urls.map((u) => getImageList(u)[0]).filter(Boolean);
    }
    const parsed = getImageList(ev?.image_url || ev?.image_urls);
    if (parsed.length > 0) return parsed;
    return [DEFAULT_EVENT_IMAGE];
  };

  return (
    <div className="daet-ui min-h-screen w-full bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 transition-colors">
      <div className="max-w-6xl mx-auto py-8 px-4 space-y-10">
        <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4 border-b border-slate-200 dark:border-slate-800 pb-6">
          <div className="space-y-1">
            <p className="text-xs font-semibold text-slate-500 dark:text-slate-400">
              Municipal Tourism Office <span className="text-slate-400 dark:text-slate-600 mx-1">/</span> <span className="text-slate-800 dark:text-slate-200 font-bold">Programs & Events</span>
            </p>
            <h1 className="text-2xl sm:text-3xl font-black !text-slate-900 dark:!text-white tracking-tight leading-tight">
              Tourism programs and events
            </h1>
            <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-300 font-medium">
              Verified by the Municipal Tourism Office of Daet
            </p>
          </div>

          <div className="flex flex-wrap items-center justify-center gap-3">
            {user ? (
              <>
                {!isRoleReady ? (
                  <span className="px-4 py-2 bg-slate-200/80 dark:bg-slate-800 text-slate-600 dark:text-slate-300 rounded-xl text-xs font-bold animate-pulse">
                    Loading portal...
                  </span>
                ) : isAdmin ? (
                  <Link href="/admin">
                    <button className="px-4 py-2 bg-blue-900 hover:bg-blue-800 dark:bg-blue-600 dark:hover:bg-blue-500 text-white font-bold rounded-xl text-xs transition-all shadow-sm">
                      ← Back to Admin Control Center
                    </button>
                  </Link>
                ) : isOrganizer ? (
                  <Link href="/organizer/dashboard">
                    <button className="px-4 py-2 bg-blue-900 hover:bg-blue-800 dark:bg-blue-600 dark:hover:bg-blue-500 text-white font-bold rounded-xl text-xs transition-all shadow-sm">
                      ← Back to Organizer Dashboard
                    </button>
                  </Link>
                ) : (
                  <Link href="/tourist/dashboard">
                    <button className="px-4 py-2 bg-blue-900 hover:bg-blue-800 dark:bg-blue-600 dark:hover:bg-blue-500 text-white rounded-xl text-xs font-bold transition-all shadow-sm">
                      Open Tourist Portal →
                    </button>
                  </Link>
                )}
                <button
                  onClick={handleLogout}
                  className="px-4 py-2 bg-white hover:bg-rose-50 text-slate-700 hover:text-rose-600 border border-slate-200 hover:border-rose-200 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 dark:hover:text-rose-300 dark:border-slate-700 rounded-xl text-xs font-bold transition-all shadow-sm"
                >
                  Log Out
                </button>
              </>
            ) : (
              <div className="flex items-center gap-2">
                <Link href="/login">
                  <Button variant="secondary" className="text-xs py-2 px-5 bg-white hover:bg-slate-100 text-blue-900 border border-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 dark:border-slate-700">
                    Log In
                  </Button>
                </Link>
                <Link href="/register">
                  <button className="px-5 py-2 bg-blue-900 hover:bg-blue-800 dark:bg-blue-600 dark:hover:bg-blue-500 text-white rounded-xl text-xs font-bold shadow-sm transition-all">
                    Register Account
                  </button>
                </Link>
              </div>
            )}
          </div>
        </div>

        <section className="relative overflow-hidden rounded-2xl bg-gradient-to-br from-blue-950 via-blue-900 to-slate-900 dark:from-slate-900 dark:via-blue-950/90 dark:to-slate-900 border border-blue-900/30 dark:border-slate-800 text-white shadow-xl">
          <div className="grid grid-cols-1 lg:grid-cols-5 gap-0">
            <div className="lg:col-span-3 p-8 md:p-12 flex flex-col justify-center space-y-6">
              <div className="space-y-3">
                <h2 className="text-3xl md:text-4xl font-black uppercase tracking-tight leading-[1.1] text-white">
                  Festivals, fiestas and activities across Daet
                </h2>
                <p className="text-blue-100/90 dark:text-slate-300 text-sm leading-relaxed max-w-lg">
                  Browse every verified event, check attendee quotas, and sign up with a tourist account when you are ready to join.
                </p>
              </div>

              <div className="relative max-w-md">
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search by event, venue or organizer"
                  className="w-full pl-4 pr-4 py-3.5 rounded-2xl bg-white dark:bg-slate-950/90 text-slate-800 dark:text-slate-100 border border-white/20 dark:border-slate-700/80 text-sm placeholder:text-slate-400 dark:placeholder:text-slate-500 shadow-lg focus:outline-none focus:ring-2 focus:ring-blue-400/50 dark:focus:ring-blue-500/40"
                />
              </div>

              <dl className="flex gap-8 text-sm">
                <div>
                  <dt className="text-blue-200 dark:text-slate-400 text-xs">Upcoming</dt>
                  <dd className="text-2xl font-black text-white">{counts.Upcoming}</dd>
                </div>
                <div>
                  <dt className="text-blue-200 dark:text-slate-400 text-xs">Happening now</dt>
                  <dd className="text-2xl font-black text-white">{counts.Ongoing}</dd>
                </div>
                <div>
                  <dt className="text-blue-200 dark:text-slate-400 text-xs">Completed</dt>
                  <dd className="text-2xl font-black text-white">{counts.Completed}</dd>
                </div>
              </dl>

              {isOrganizer && (
                <div>
                  <Link href="/programs/submit">
                    <button className="px-5 py-3 bg-white text-blue-900 hover:bg-blue-50 dark:bg-blue-600 dark:text-white dark:hover:bg-blue-500 rounded-2xl font-black text-xs uppercase tracking-wider shadow-lg transition-all">
                      Submit Event Proposal →
                    </button>
                  </Link>
                </div>
              )}
            </div>

            <div className="lg:col-span-2 p-6 md:p-8 lg:pl-0 flex items-center">
              {featuredEvent ? (
                <div className="w-full bg-white dark:bg-slate-900/95 rounded-2xl overflow-hidden shadow-xl border border-white/20 dark:border-slate-800 text-slate-900 dark:text-slate-100">
                  <ImageCarousel
                    images={getImages(featuredEvent)}
                    onPreview={setViewerSrc}
                    className="aspect-[16/9] w-full"
                  />
                  <div className="p-5 space-y-2">
                    <span className={`inline-block px-2.5 py-0.5 text-[10px] font-black rounded-full ${phaseBadge[getPhase(featuredEvent.status)]}`}>
                      {getPhase(featuredEvent.status) === "Ongoing" ? "Happening now" : "Next up"}
                    </span>
                    <h3 className="text-lg font-black text-blue-900 dark:text-slate-100 leading-snug">{featuredEvent.event_name}</h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400 font-medium">
                      {formatEventDateRange(featuredEvent.event_date || featuredEvent.date, featuredEvent.end_date)}{formatTimeRange(featuredEvent) ? ` · ${formatTimeRange(featuredEvent)}` : ""} · {featuredEvent.venue || "Venue to be announced"}
                    </p>
                    <button
                      onClick={() => setViewingDetailsEvent(featuredEvent)}
                      className="mt-2 w-full py-2.5 bg-blue-900 hover:bg-blue-800 dark:bg-blue-600 dark:hover:bg-blue-500 text-white rounded-xl text-xs font-bold transition-all"
                    >
                      See details
                    </button>
                  </div>
                </div>
              ) : (
                <div className="w-full rounded-2xl border border-white/15 bg-white/10 dark:bg-slate-950/50 dark:border-slate-800 p-8 text-center text-blue-100 dark:text-slate-400 text-sm">
                  No upcoming events are listed yet. Check back soon.
                </div>
              )}
            </div>
          </div>
        </section>

        <section id="public-schedule" className="space-y-6">
          <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-4">
            <div>
              <h2 className="text-xl sm:text-2xl font-black !text-slate-900 dark:!text-white tracking-tight">Official Event Schedule</h2>
              <p className="text-xs sm:text-sm font-medium text-slate-600 dark:text-slate-300 mt-0.5">
                {scheduleView === "calendar"
                  ? `Viewing 1-year official schedule (${events.length} verified ${events.length === 1 ? "event" : "events"})`
                  : `Showing ${visibleEvents.length} verified ${visibleEvents.length === 1 ? "event" : "events"}${
                      search.trim() ? ` matching "${search.trim()}"` : ""
                    }`}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              {scheduleView === "list" && (
                <div className="flex flex-wrap gap-1.5 bg-slate-100/90 dark:bg-slate-900 p-1.5 rounded-2xl border border-slate-200/80 dark:border-slate-800" role="tablist" aria-label="Filter events by status">
                  {["All", "Upcoming", "Ongoing", "Rescheduled", "Completed"].map((filter) => (
                    <button
                      key={filter}
                      role="tab"
                      aria-selected={activeFilter === filter}
                      onClick={() => setActiveFilter(filter)}
                      className={`px-4 py-1.5 text-xs font-bold rounded-xl transition-all ${
                        activeFilter === filter
                          ? "bg-blue-900 text-white dark:bg-blue-600 dark:text-white shadow-sm"
                          : "text-slate-600 dark:text-slate-400 hover:bg-white/80 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-200"
                      }`}
                    >
                      {filter}{" "}
                      <span className={activeFilter === filter ? "text-blue-100 font-semibold" : "text-slate-400 dark:text-slate-500 font-semibold"}>
                        {counts[filter]}
                      </span>
                    </button>
                  ))}
                </div>
              )}

              <div className="inline-flex bg-slate-100/90 dark:bg-slate-900 p-1.5 rounded-2xl border border-slate-200/80 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setScheduleView("list")}
                  className={`px-3.5 py-1.5 text-xs font-bold rounded-xl transition-all ${
                    scheduleView === "list"
                      ? "bg-white dark:bg-slate-800 text-blue-900 dark:text-blue-400 border border-slate-200/60 dark:border-slate-700 shadow-sm"
                      : "text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200"
                  }`}
                >
                  Card List
                </button>
                <button
                  type="button"
                  onClick={() => setScheduleView("calendar")}
                  className={`px-3.5 py-1.5 text-xs font-bold rounded-xl transition-all ${
                    scheduleView === "calendar"
                      ? "bg-blue-900 text-white dark:bg-blue-600 dark:text-white shadow-sm"
                      : "text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200"
                  }`}
                >
                  1-Year Calendar
                </button>
              </div>
            </div>
          </div>

          {fetchingEvents && (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6" aria-busy="true">
              {[0, 1, 2].map((i) => (
                <div key={i} className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 overflow-hidden animate-pulse">
                  <div className="aspect-[16/9] bg-slate-100 dark:bg-slate-800" />
                  <div className="p-6 space-y-3">
                    <div className="h-4 bg-slate-100 dark:bg-slate-800 rounded w-3/4" />
                    <div className="h-3 bg-slate-100 dark:bg-slate-800 rounded w-full" />
                    <div className="h-3 bg-slate-100 dark:bg-slate-800 rounded w-1/2" />
                  </div>
                </div>
              ))}
            </div>
          )}

          {!fetchingEvents && scheduleView === "calendar" && (
            <EventCalendar
              events={events}
              role="guest"
              onSelectEvent={(ev) => {
                setActiveImageIdx(0);
                setViewingDetailsEvent(ev);
              }}
            />
          )}

          {!fetchingEvents && scheduleView === "list" && visibleEvents.length === 0 && (
            <div className="text-center py-14 bg-white dark:bg-slate-900 rounded-2xl border border-dashed border-slate-200 dark:border-slate-800 space-y-3">
              <p className="text-sm font-bold text-slate-500 dark:text-slate-400">
                {search.trim() || activeFilter !== "All"
                  ? "No events match these filters."
                  : "No events are scheduled right now."}
              </p>
              {(search.trim() || activeFilter !== "All") && (
                <button
                  onClick={() => { setSearch(""); setActiveFilter("All"); }}
                  className="px-4 py-2 bg-blue-50 hover:bg-blue-100 text-blue-900 border border-blue-200/70 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-blue-400 dark:border-slate-700 rounded-xl text-xs font-bold transition-all"
                >
                  Clear filters
                </button>
              )}
            </div>
          )}

          {!fetchingEvents && scheduleView === "list" && visibleEvents.length > 0 && (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
              {visibleEvents.map((item) => {
                const phase = getPhase(item.status);
                const date = parseDate(item.event_date || item.date);
                const imgs = getImages(item);
                const max = item.max_slots !== null && item.max_slots !== undefined && item.max_slots !== "" ? parseInt(item.max_slots, 10) : null;
                const confirmed = getConfirmedCount(item.id);
                const remaining = max !== null ? Math.max(0, max - confirmed) : null;
                const isFull = max !== null && remaining === 0;
                const isInterested = interestedEvents.includes(String(item.id));
                const regType = regTypeOf(item);
                const isInterestOnly = regType === "interested";
                const isGroup = regType === "group";
                const isFreeWithoutLimit = isInterestOnly || (!item.is_paid && max === null && !isGroup);
                const myReg = myRegistrationsByEventId[String(item.id)];
                const mySerial = myReg ? resolveRegistrationSerial(myReg) : "";
                const hasDeadline = !isInterestOnly && Boolean(item.registration_deadline);
                const registrationClosed = hasDeadline && isRegistrationClosed(item, now);

                return (
                  <article
                    key={item.id}
                    onClick={() => { setActiveImageIdx(0); setViewingDetailsEvent(item); }}
                    className="bg-white dark:bg-slate-900 rounded-2xl overflow-hidden shadow-sm border border-slate-200/90 dark:border-slate-800 hover:border-blue-400 dark:hover:border-blue-500/60 hover:shadow-md transition-all cursor-pointer flex flex-col"
                  >
                    <div className="relative aspect-[16/9] w-full bg-slate-900 dark:bg-slate-800 overflow-hidden group">
                      <ImageCarousel
                        images={imgs}
                        onPreview={setViewerSrc}
                        className="absolute inset-0 w-full h-full"
                      />

                      {date && (
                        <div className="absolute top-3 left-3 bg-white/95 dark:bg-slate-900/95 backdrop-blur-sm border border-slate-200/80 dark:border-slate-700 rounded-2xl px-3 py-1.5 text-center shadow-md leading-none pointer-events-none z-20">
                          <div className="text-[10px] font-bold text-blue-900 dark:text-blue-400">{date.toLocaleDateString(undefined, { month: "short" })}</div>
                          <div className="text-xl font-black text-slate-900 dark:text-slate-100">{date.getDate()}</div>
                        </div>
                      )}

                      {!isInterestOnly && (
                        <button
                          onClick={(e) => toggleInterest(e, item.id)}
                          className={`absolute bottom-3 left-3 px-3 py-1 rounded-full text-xs font-bold shadow-lg transition-all z-20 ${
                            isInterested
                              ? "bg-emerald-100 hover:bg-emerald-200/80 text-emerald-800 border border-emerald-200 dark:bg-emerald-950/90 dark:hover:bg-emerald-900/90 dark:text-emerald-300 dark:border-emerald-800/60"
                              : "bg-white/95 dark:bg-slate-900/95 text-slate-700 dark:text-slate-200 border border-slate-200/70 dark:border-slate-700 hover:bg-white dark:hover:bg-slate-800"
                          }`}
                          title="Mark as Interested (receive 1-day reminder)"
                        >
                          {isInterested ? "★ Interested" : "☆ Interested"}
                        </button>
                      )}
                    </div>

                    <div className="p-5 space-y-2 flex-grow">
                      <span className={`inline-block text-[10px] font-black px-2.5 py-0.5 rounded-full ${phaseBadge[phase]}`}>
                        {phase}
                      </span>
                      <h3 className="font-black text-slate-900 dark:text-slate-100 text-lg leading-snug">{item.event_name}</h3>
                      <p className="text-slate-500 dark:text-slate-400 text-xs leading-relaxed line-clamp-2">
                        {item.description || "No description provided."}
                      </p>

                      {mySerial && (
                        <div className="pt-1">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              openVerifyWithSerial(mySerial);
                            }}
                            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-blue-950 hover:bg-blue-900 dark:bg-blue-950/90 dark:hover:bg-blue-900 dark:border dark:border-blue-800/70 text-blue-50 font-mono text-[10px] font-bold transition-all"
                          >
                            <span>Serial ID: {mySerial}</span>
                          </button>
                        </div>
                      )}

                      {isInterestOnly && (
                        <div className="flex flex-wrap gap-1.5 pt-1">
                          <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase bg-sky-100 text-sky-800 dark:bg-sky-950/60 dark:text-sky-300 dark:border dark:border-sky-800/50">No registration needed</span>
                        </div>
                      )}
                      {!isFreeWithoutLimit && (
                        <div className="flex flex-wrap gap-1.5 pt-1">
                          {isGroup && (
                            <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase bg-indigo-100 text-indigo-800 dark:bg-indigo-950/60 dark:text-indigo-300 dark:border dark:border-indigo-800/50">
                              Teams of {item.team_size || "?"}
                            </span>
                          )}
                          <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase ${item.is_paid ? "bg-purple-100 text-purple-800 dark:bg-purple-950/60 dark:text-purple-300 dark:border dark:border-purple-800/50" : "bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border dark:border-emerald-800/50"}`}>
                            {item.is_paid ? `Paid: ${peso(item.fee_amount)}${isGroup ? " per team" : ""}` : "Free"}
                          </span>
                          {max !== null && (
                            <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase ${isFull ? "bg-red-100 text-red-800 dark:bg-red-950/60 dark:text-red-300 dark:border dark:border-red-800/50" : "bg-blue-100 text-blue-800 dark:bg-blue-950/60 dark:text-blue-300 dark:border dark:border-blue-800/50"}`}>
                              {isFull ? "Quota Full" : isGroup ? `${remaining} team spots remaining` : `${remaining} slots remaining`}
                            </span>
                          )}
                        </div>
                      )}

                      <dl className="text-xs text-slate-600 dark:text-slate-300 space-y-1 pt-2 font-medium">
                        <div className="flex gap-2"><dt className="font-bold text-slate-800 dark:text-slate-200">Venue</dt><dd className="truncate">{item.venue || "To be announced"}</dd></div>
                        <div className="flex gap-2"><dt className="font-bold text-slate-800 dark:text-slate-200">Host</dt><dd className="truncate">{item.organizer_name || "Municipal Tourism Office"}</dd></div>
                        <div className="flex gap-2"><dt className="font-bold text-slate-800 dark:text-slate-200">Date</dt><dd>{formatEventDateRange(item.event_date || item.date, item.end_date)}</dd></div>
                        <div className="flex gap-2"><dt className="font-bold text-slate-800 dark:text-slate-200">Time</dt><dd>{formatTimeRange(item) || "To be announced"}</dd></div>
                        {hasDeadline && (
                          <div className="flex gap-2">
                            <dt className="font-bold text-slate-800 dark:text-slate-200">Register by</dt>
                            <dd className={registrationClosed ? "text-red-600 dark:text-red-400" : undefined}>
                              {formatLongDate(item.registration_deadline)}
                              {registrationClosed && phase !== "Completed" ? " (closed)" : ""}
                            </dd>
                          </div>
                        )}
                      </dl>
                    </div>

                    <div className="px-5 pb-5 pt-3 border-t border-slate-100 dark:border-slate-800 flex gap-2">
                      {isInterestOnly ? (
                        <button
                          onClick={(e) => toggleInterest(e, item.id)}
                          disabled={phase === "Completed" || interestBusy === String(item.id)}
                          className={`flex-1 py-2.5 rounded-xl font-bold text-xs transition-all shadow-sm disabled:cursor-not-allowed ${
                            phase === "Completed"
                              ? "bg-slate-200 text-slate-500 dark:bg-slate-800 dark:text-slate-500"
                              : isInterested
                              ? "bg-emerald-100 hover:bg-emerald-200/80 text-emerald-800 border border-emerald-200 dark:bg-emerald-950/60 dark:hover:bg-emerald-900/60 dark:text-emerald-300 dark:border-emerald-800/60"
                              : "bg-blue-900 hover:bg-blue-800 dark:bg-blue-600 dark:hover:bg-blue-500 text-white"
                          }`}
                        >
                          {phase === "Completed" ? "Event ended" : isInterested ? "★ Interested" : "☆ Interested"}
                        </button>
                      ) : (
                        <button
                          onClick={(e) => handleParticipateClick(e, item)}
                          disabled={phase === "Completed" || myRegisteredIds.includes(String(item.id)) || isFull || registrationClosed}
                          className={`flex-1 py-2.5 disabled:cursor-not-allowed rounded-xl font-bold text-xs transition-all shadow-sm ${
                            regInfo(item.id)
                              ? regInfo(item.id).cls
                              : isFull
                              ? "bg-slate-200 text-slate-500 dark:bg-slate-800 dark:text-slate-500"
                              : "bg-blue-900 hover:bg-blue-800 disabled:bg-slate-200 disabled:text-slate-500 dark:bg-blue-600 dark:hover:bg-blue-500 dark:disabled:bg-slate-800 dark:disabled:text-slate-500 text-white"
                          }`}
                        >
                          {regInfo(item.id)
                            ? regInfo(item.id).label
                            : isFull
                            ? "Quota Full"
                            : phase === "Completed"
                            ? "Event ended"
                            : registrationClosed
                            ? "Registration closed"
                            : isGroup
                            ? item.is_paid
                              ? `Register a team - ${peso(item.fee_amount)}`
                              : "Register a team"
                            : item.is_paid
                            ? `Join - ${peso(item.fee_amount)}`
                            : "Join this event"}
                        </button>
                      )}
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setActiveImageIdx(0);
                          setViewingDetailsEvent(item);
                        }}
                        className="px-4 py-2.5 bg-blue-50 hover:bg-blue-100 text-blue-900 border border-blue-200/60 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 dark:border-slate-700 rounded-xl font-bold text-xs transition-all"
                      >
                        Details
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>

        {viewingDetailsEvent && (() => {
          const matchedMyReg = myRegistrationsByEventId[String(viewingDetailsEvent.id)];
          const matchedMySerial = matchedMyReg ? resolveRegistrationSerial(matchedMyReg) : "";
          const matchedMembers = matchedMyReg ? teamMembersOf(matchedMyReg) : [];
          const matchedStatus = matchedMyReg ? norm(matchedMyReg.registration_status) || "confirmed" : "";

          return (
            <div
              className="fixed inset-0 bg-slate-950/70 backdrop-blur-sm flex items-center justify-center p-4 z-50"
              onClick={() => setViewingDetailsEvent(null)}
            >
              <div
                className="bg-white dark:bg-slate-900 rounded-2xl max-w-xl w-full overflow-hidden shadow-2xl max-h-[90vh] overflow-y-auto border border-slate-200/90 dark:border-slate-800"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="relative aspect-[16/9] bg-slate-900 dark:bg-slate-800">
                  <ImageCarousel
                    images={getImages(viewingDetailsEvent)}
                    onPreview={setViewerSrc}
                    className="absolute inset-0 w-full h-full"
                  />
                  <button
                    onClick={() => setViewingDetailsEvent(null)}
                    className="absolute top-4 left-4 bg-slate-950/70 hover:bg-slate-950 text-white px-3.5 py-1.5 rounded-full text-xs font-bold transition-all z-20"
                  >
                    ← Back to schedule
                  </button>
                </div>

                <div className="p-8 space-y-4">
                  <span className={`inline-block px-3 py-1 text-[10px] font-black rounded-full ${phaseBadge[getPhase(viewingDetailsEvent.status)]}`}>
                    {getPhase(viewingDetailsEvent.status)}
                  </span>

                  <h2 className="text-2xl font-black text-slate-900 dark:text-slate-100 leading-tight">{viewingDetailsEvent.event_name}</h2>

                  {matchedMyReg && (
                    <div className="rounded-2xl border border-blue-900/30 dark:border-blue-800/50 bg-gradient-to-br from-blue-950 to-slate-900 dark:from-slate-800 dark:to-blue-950/80 text-white p-4 space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <span className="block text-[10px] font-bold uppercase tracking-widest text-blue-200 dark:text-blue-300">
                            {matchedStatus === "confirmed" || matchedStatus === "approved"
                              ? "Your Official Attendee Serial ID"
                              : matchedStatus === "pending"
                              ? "Registration Pending Payment Approval"
                              : "Registration Status"}
                          </span>
                          <span className="font-mono text-lg font-black tracking-wider">
                            {matchedMySerial || "Issued upon payment confirmation"}
                          </span>
                        </div>
                        {matchedMySerial && (
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => copyText(matchedMySerial)}
                              className="px-3 py-1.5 rounded-xl bg-white/15 hover:bg-white/25 text-white text-[11px] font-bold transition-all"
                            >
                              Copy ID
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setViewingDetailsEvent(null);
                                openVerifyWithSerial(matchedMySerial);
                              }}
                              className="px-3 py-1.5 rounded-xl bg-white text-blue-950 hover:bg-blue-50 dark:bg-blue-600 dark:text-white dark:hover:bg-blue-500 text-[11px] font-bold transition-all"
                            >
                              Verify
                            </button>
                          </div>
                        )}
                      </div>
                      {matchedMySerial && matchedMembers.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 pt-1">
                          {matchedMembers.map((m, idx) => (
                            <span
                              key={idx}
                              className="px-2 py-0.5 rounded-md bg-white/10 dark:bg-slate-900/70 text-[10px] font-mono font-bold text-blue-100 dark:text-slate-300"
                            >
                              {matchedMySerial}-{idx + 1}: {m.first_name} {m.last_name}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
                    {viewingDetailsEvent.description || "No full description provided for this municipal activity."}
                  </p>

                  <div className="bg-slate-50 dark:bg-slate-800/70 p-4 rounded-2xl text-xs space-y-2 border border-slate-200/80 dark:border-slate-700/80 font-medium text-slate-600 dark:text-slate-300 [&_strong]:text-slate-900 dark:[&_strong]:text-white">
                    <p><strong>Organizer / Host:</strong> {viewingDetailsEvent.organizer_name || "N/A"}</p>
                    <p><strong>Venue:</strong> {viewingDetailsEvent.venue || "N/A"}</p>
                    <p><strong>Date:</strong> {formatEventDateRange(viewingDetailsEvent.event_date || viewingDetailsEvent.date, viewingDetailsEvent.end_date)}</p>
                    {formatTimeRange(viewingDetailsEvent) && <p><strong>Time:</strong> {formatTimeRange(viewingDetailsEvent)}</p>}
                    {regTypeOf(viewingDetailsEvent) === "interested" ? (
                      <p><strong>Registration:</strong> None needed. Tap Interested to let the organizer know you plan to come.</p>
                    ) : (
                      <>
                        {regTypeOf(viewingDetailsEvent) === "group" && (
                          <p><strong>Registration:</strong> Group - teams of {viewingDetailsEvent.team_size || "?"} members</p>
                        )}
                        <p>
                          <strong>{regTypeOf(viewingDetailsEvent) === "group" ? "Fee per team" : "Participation fee"}:</strong>{" "}
                          {viewingDetailsEvent.is_paid ? peso(viewingDetailsEvent.fee_amount) : "Free"}
                        </p>
                        {viewingDetailsEvent.max_slots && (
                          <p>
                            <strong>{regTypeOf(viewingDetailsEvent) === "group" ? "Team spots" : "Attendee Quota Limit"}:</strong>{" "}
                            {viewingDetailsEvent.max_slots} {regTypeOf(viewingDetailsEvent) === "group" ? "teams" : "slots"}
                          </p>
                        )}
                      </>
                    )}
                  </div>

                  <div className="flex gap-3 pt-2">
                    {regTypeOf(viewingDetailsEvent) === "interested" ? (
                      <button
                        onClick={(e) => toggleInterest(e, viewingDetailsEvent.id)}
                        disabled={getPhase(viewingDetailsEvent.status) === "Completed" || interestBusy === String(viewingDetailsEvent.id)}
                        className={`flex-1 py-3 font-bold rounded-xl text-xs transition-all disabled:cursor-not-allowed ${
                          getPhase(viewingDetailsEvent.status) === "Completed"
                            ? "bg-slate-200 text-slate-500 dark:bg-slate-800 dark:text-slate-500"
                            : interestedEvents.includes(String(viewingDetailsEvent.id))
                            ? "bg-emerald-100 hover:bg-emerald-200/80 text-emerald-800 border border-emerald-200 dark:bg-emerald-950/60 dark:hover:bg-emerald-900/60 dark:text-emerald-300 dark:border-emerald-800/60"
                            : "bg-blue-900 hover:bg-blue-800 dark:bg-blue-600 dark:hover:bg-blue-500 text-white"
                        }`}
                      >
                        {getPhase(viewingDetailsEvent.status) === "Completed"
                          ? "Event ended"
                          : interestedEvents.includes(String(viewingDetailsEvent.id))
                          ? "★ Interested"
                          : "☆ Interested"}
                      </button>
                    ) : (
                      <button
                        onClick={(e) => {
                          const ev = viewingDetailsEvent;
                          setViewingDetailsEvent(null);
                          handleParticipateClick(e, ev);
                        }}
                        className={`flex-1 py-3 font-bold rounded-xl text-xs transition-all shadow-sm ${
                          regInfo(viewingDetailsEvent.id)
                            ? regInfo(viewingDetailsEvent.id).cls
                            : "bg-blue-900 hover:bg-blue-800 dark:bg-blue-600 dark:hover:bg-blue-500 text-white"
                        }`}
                      >
                        {regInfo(viewingDetailsEvent.id)
                          ? regInfo(viewingDetailsEvent.id).label
                          : regTypeOf(viewingDetailsEvent) === "group"
                          ? "Register a team"
                          : "Join this event"}
                      </button>
                    )}
                    <button
                      onClick={() => setViewingDetailsEvent(null)}
                      className="px-5 py-3 bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-200/80 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 dark:border-slate-700 font-bold rounded-xl text-xs transition-all"
                    >
                      Close
                    </button>
                  </div>
                </div>
              </div>
            </div>
          );
        })()}

        {participatingEvent && (
          <div className="fixed inset-0 bg-slate-950/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
            <div className={`bg-white dark:bg-slate-900 rounded-2xl ${isGroupReg ? "max-w-2xl" : "max-w-lg"} w-full p-8 shadow-2xl space-y-6 max-h-[90vh] overflow-y-auto border border-slate-200/90 dark:border-slate-800`}>
              <div>
                <button
                  type="button"
                  onClick={() => setParticipatingEvent(null)}
                  className="text-xs font-bold text-blue-900 dark:text-blue-400 hover:text-blue-700 dark:hover:text-blue-300 mb-3 transition-colors"
                >
                  ← Back to schedule
                </button>
                <span className="block text-[10px] font-black text-emerald-700 dark:text-emerald-300 bg-emerald-100 dark:bg-emerald-950/60 border border-emerald-200/70 dark:border-emerald-800/50 px-3 py-1 rounded-full uppercase tracking-wider w-fit">
                  {isGroupReg ? "Team Registration Form" : "Event Participation Form"}
                </span>
                <h2 className="text-2xl font-black text-slate-900 dark:text-slate-100 mt-2">
                  {isGroupReg ? "Register a team for" : "Join"} {participatingEvent.event_name}
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                  {isGroupReg
                    ? `Enter your team name, then the details of all ${participatingEvent.team_size || ""} members. You are the team leader.`
                    : "Please complete your personal details to finalize event participation."}
                </p>
              </div>

              <form onSubmit={handleRegisterSubmit} className="space-y-4 text-xs font-semibold">
                {isGroupReg && (
                  <>
                    <div>
                      <label className="block text-slate-600 dark:text-slate-400 mb-1">TEAM / GROUP NAME *</label>
                      <input
                        type="text"
                        required
                        placeholder="e.g. Daet Dragons"
                        value={teamName}
                        onChange={(e) => setTeamName(e.target.value)}
                        className="w-full p-3 bg-slate-50 dark:bg-slate-800/90 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-blue-900/30 dark:focus:ring-blue-500/40 focus:border-blue-900 dark:focus:border-blue-500"
                      />
                    </div>
                    <p className="text-[10px] font-black text-blue-900 dark:text-blue-400 uppercase tracking-wider pt-1">Member 1 - Team leader (you)</p>
                  </>
                )}
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 mb-1">FIRST NAME *</label>
                    <input
                      type="text"
                      required
                      value={regForm.firstName}
                      onChange={(e) => setRegForm({ ...regForm, firstName: e.target.value })}
                      className="w-full p-3 bg-slate-50 dark:bg-slate-800/90 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-900/30 dark:focus:ring-blue-500/40 focus:border-blue-900 dark:focus:border-blue-500"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 mb-1">LAST NAME *</label>
                    <input
                      type="text"
                      required
                      value={regForm.lastName}
                      onChange={(e) => setRegForm({ ...regForm, lastName: e.target.value })}
                      className="w-full p-3 bg-slate-50 dark:bg-slate-800/90 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-900/30 dark:focus:ring-blue-500/40 focus:border-blue-900 dark:focus:border-blue-500"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-3">
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 mb-1">GENDER *</label>
                    <select
                      value={regForm.gender}
                      onChange={(e) => setRegForm({ ...regForm, gender: e.target.value })}
                      className="w-full p-3 bg-slate-50 dark:bg-slate-800/90 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-900/30 dark:focus:ring-blue-500/40 focus:border-blue-900 dark:focus:border-blue-500"
                    >
                      <option value="Male">Male</option>
                      <option value="Female">Female</option>
                      <option value="Other">Other</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 mb-1">AGE *</label>
                    <input
                      type="number"
                      required
                      min="1"
                      max="120"
                      value={regForm.age}
                      onChange={(e) => setRegForm({ ...regForm, age: e.target.value })}
                      className="w-full p-3 bg-slate-50 dark:bg-slate-800/90 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-900/30 dark:focus:ring-blue-500/40 focus:border-blue-900 dark:focus:border-blue-500"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 mb-1">CIVIL STATUS *</label>
                    <select
                      value={regForm.civilStatus}
                      onChange={(e) => setRegForm({ ...regForm, civilStatus: e.target.value })}
                      className="w-full p-3 bg-slate-50 dark:bg-slate-800/90 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-900/30 dark:focus:ring-blue-500/40 focus:border-blue-900 dark:focus:border-blue-500"
                    >
                      <option value="Single">Single</option>
                      <option value="Married">Married</option>
                      <option value="Widowed">Widowed</option>
                      <option value="Separated">Separated</option>
                    </select>
                  </div>
                </div>

                <div>
                  <label className="block text-slate-600 dark:text-slate-400 mb-1">HOME ADDRESS *</label>
                  <input
                    type="text"
                    required
                    placeholder="Street, Barangay, City/Municipality"
                    value={regForm.homeAddress}
                    onChange={(e) => setRegForm({ ...regForm, homeAddress: e.target.value })}
                    className="w-full p-3 bg-slate-50 dark:bg-slate-800/90 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-blue-900/30 dark:focus:ring-blue-500/40 focus:border-blue-900 dark:focus:border-blue-500"
                  />
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 mb-1">PHONE NUMBER *</label>
                    <input
                      type="tel"
                      inputMode="tel"
                      autoComplete="tel"
                      maxLength={13}
                      required
                      placeholder="09XXXXXXXXX"
                      value={regForm.phoneNumber}
                      onChange={(e) => setRegForm({ ...regForm, phoneNumber: sanitizePhoneInput(e.target.value) })}
                      className="w-full p-3 bg-slate-50 dark:bg-slate-800/90 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-blue-900/30 dark:focus:ring-blue-500/40 focus:border-blue-900 dark:focus:border-blue-500"
                    />
                    {regForm.phoneNumber.length > 0 && !PH_MOBILE_REGEX.test(regForm.phoneNumber) && (
                      <p className="mt-1 text-[10px] font-semibold text-rose-600 dark:text-rose-400">
                        {PHONE_FORMAT_HINT}
                      </p>
                    )}
                  </div>
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 mb-1">EMAIL ADDRESS *</label>
                    <input
                      type="email"
                      required
                      value={regForm.email}
                      onChange={(e) => setRegForm({ ...regForm, email: e.target.value })}
                      className="w-full p-3 bg-slate-50 dark:bg-slate-800/90 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-900/30 dark:focus:ring-blue-500/40 focus:border-blue-900 dark:focus:border-blue-500"
                    />
                  </div>
                </div>

                {isGroupReg && (
                  <>
                    {teamMembers.map((m, i) => (
                      <div key={i} className="space-y-3 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50/80 dark:bg-slate-800/50 p-4">
                        <p className="text-[10px] font-black text-blue-900 dark:text-blue-400 uppercase tracking-wider">Member {i + 2}</p>
                        <div className="grid grid-cols-2 gap-3">
                          <div>
                            <label className="block text-slate-600 dark:text-slate-400 mb-1">FIRST NAME *</label>
                            <input type="text" required value={m.firstName} onChange={(e) => updateMember(i, { firstName: e.target.value })} className="w-full p-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-900/30 dark:focus:ring-blue-500/40" />
                          </div>
                          <div>
                            <label className="block text-slate-600 dark:text-slate-400 mb-1">LAST NAME *</label>
                            <input type="text" required value={m.lastName} onChange={(e) => updateMember(i, { lastName: e.target.value })} className="w-full p-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-900/30 dark:focus:ring-blue-500/40" />
                          </div>
                        </div>
                        <div className="grid grid-cols-2 gap-3">
                          <div>
                            <label className="block text-slate-600 dark:text-slate-400 mb-1">GENDER *</label>
                            <select value={m.gender} onChange={(e) => updateMember(i, { gender: e.target.value })} className="w-full p-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-900/30 dark:focus:ring-blue-500/40">
                              <option value="Male">Male</option>
                              <option value="Female">Female</option>
                              <option value="Other">Other</option>
                            </select>
                          </div>
                          <div>
                            <label className="block text-slate-600 dark:text-slate-400 mb-1">AGE *</label>
                            <input type="number" required min="1" max="120" value={m.age} onChange={(e) => updateMember(i, { age: e.target.value })} className="w-full p-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-900/30 dark:focus:ring-blue-500/40" />
                          </div>
                        </div>
                        <div>
                          <label className="block text-slate-600 dark:text-slate-400 mb-1">HOME ADDRESS *</label>
                          <input type="text" required placeholder="Street, Barangay, City/Municipality" value={m.homeAddress} onChange={(e) => updateMember(i, { homeAddress: e.target.value })} className="w-full p-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-blue-900/30 dark:focus:ring-blue-500/40" />
                        </div>
                        <div>
                          <label className="block text-slate-600 dark:text-slate-400 mb-1">PHONE NUMBER (optional)</label>
                          <input
                            type="tel"
                            inputMode="tel"
                            maxLength={13}
                            placeholder="09XXXXXXXXX"
                            value={m.phoneNumber}
                            onChange={(e) => updateMember(i, { phoneNumber: sanitizePhoneInput(e.target.value) })}
                            className="w-full p-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-blue-900/30 dark:focus:ring-blue-500/40"
                          />
                          {m.phoneNumber.length > 0 && !PH_MOBILE_REGEX.test(m.phoneNumber) && (
                            <p className="mt-1 text-[10px] font-semibold text-rose-600 dark:text-rose-400">
                              {PHONE_FORMAT_HINT}
                            </p>
                          )}
                        </div>
                      </div>
                    ))}
                  </>
                )}

                {participatingEvent.is_paid && (() => {
                  const methodOptions = [
                    { value: "cash", label: "Cash" },
                    ...(paymentMeta.hasBank ? [{ value: "bank", label: "Bank Payment" }] : []),
                    ...(paymentMeta.hasOnline || !paymentMeta.hasBank
                      ? [{ value: "online", label: "Online Payment" }]
                      : []),
                  ];

                  return (
                    <div className="space-y-4 rounded-2xl border border-blue-200/80 dark:border-slate-700 bg-blue-50/50 dark:bg-slate-800/60 p-5">
                      <div className="flex items-center justify-between">
                        <span className="text-slate-600 dark:text-slate-400 uppercase">{isGroupReg ? "Registration fee (per team)" : "Registration fee"}</span>
                        <span className="text-lg font-black text-blue-900 dark:text-blue-400">{peso(participatingEvent.fee_amount)}</span>
                      </div>

                      <div>
                        <label className="block text-slate-600 dark:text-slate-400 mb-2">PAYMENT METHOD *</label>
                        <div className={`grid ${methodOptions.length === 3 ? "grid-cols-1 sm:grid-cols-3" : "grid-cols-2"} gap-2`}>
                          {methodOptions.map((opt) => (
                            <button
                              key={opt.value}
                              type="button"
                              onClick={() => setPayForm({ ...payForm, method: opt.value })}
                              className={`py-3 px-2 rounded-xl border-2 font-bold transition-all ${
                                payForm.method === opt.value
                                  ? "border-blue-900 bg-white text-blue-900 shadow-sm dark:border-blue-500 dark:bg-blue-950/40 dark:text-blue-300"
                                  : "border-slate-200 bg-white text-slate-500 hover:border-blue-300 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400 dark:hover:border-slate-600"
                              }`}
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                      </div>

                      {payForm.method === "cash" && (
                        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl p-4 space-y-1">
                          <p className="text-[10px] font-black text-slate-400 dark:text-slate-400 uppercase tracking-wider">Pay your cash here</p>
                          <p className="text-slate-800 dark:text-slate-200 whitespace-pre-line leading-relaxed">
                            {participatingEvent.cash_payment_details ||
                              "The organizer has not stated a cash payment location yet. Please contact the organizer before paying."}
                          </p>
                        </div>
                      )}

                      {payForm.method === "bank" && (
                        <div className="space-y-4">
                          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl p-4 space-y-3">
                            <p className="text-[10px] font-black text-slate-400 dark:text-slate-400 uppercase tracking-wider">
                              Bank Transfer Account Details
                            </p>
                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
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
                                      onClick={() => copyText(paymentMeta.bankAccountNumber, "Account Number")}
                                      className="px-2 py-0.5 rounded-md bg-blue-50 hover:bg-blue-100 text-blue-900 border border-blue-200/70 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-blue-300 dark:border-slate-700 text-[10px] font-bold transition-all"
                                    >
                                      Copy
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
                              value={payForm.reference}
                              onChange={(e) => setPayForm({ ...payForm, reference: e.target.value })}
                              className="w-full p-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-blue-900/30 dark:focus:ring-blue-500/40"
                            />
                          </div>
                          <div>
                            <label className="block text-slate-600 dark:text-slate-400 mb-1">RECEIPT SCREENSHOT (OPTIONAL)</label>
                            <FilePicker
                              files={proofFile}
                              onChange={setProofFile}
                              multiple={false}
                              accept="image/*"
                              label="Attach receipt photo"
                            />
                          </div>
                        </div>
                      )}

                      {payForm.method === "online" && (
                        <div className="space-y-4">
                          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl p-4 space-y-1">
                            <p className="text-[10px] font-black text-slate-400 dark:text-slate-400 uppercase tracking-wider">Online Payment Details</p>
                            <p className="text-slate-800 dark:text-slate-200 whitespace-pre-line leading-relaxed">
                              {paymentMeta.onlineDetails ||
                                "The organizer has not provided online e-wallet payment details yet."}
                            </p>
                          </div>
                          <div>
                            <label className="block text-slate-600 dark:text-slate-400 mb-1">PAYMENT REFERENCE NO.</label>
                            <input
                              type="text"
                              placeholder="Reference number from your receipt"
                              value={payForm.reference}
                              onChange={(e) => setPayForm({ ...payForm, reference: e.target.value })}
                              className="w-full p-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-blue-900/30 dark:focus:ring-blue-500/40"
                            />
                          </div>
                          <div>
                            <label className="block text-slate-600 dark:text-slate-400 mb-1">RECEIPT SCREENSHOT (OPTIONAL)</label>
                            <FilePicker
                              files={proofFile}
                              onChange={setProofFile}
                              multiple={false}
                              accept="image/*"
                              label="Attach receipt photo"
                            />
                          </div>
                        </div>
                      )}

                      <p className="text-[11px] text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200/80 dark:border-amber-800/60 rounded-xl p-3 font-medium">
                        Your registration stays <strong>pending</strong> until the organizer confirms your payment. You will receive your official Serial ID in your Tourist Portal once it is approved.
                      </p>
                    </div>
                  );
                })()}

                <div className="bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-xl p-4 space-y-3 mt-4">
                  <h4 className="font-black text-slate-900 dark:text-slate-100 text-sm">Connect-Daet Tourism Events: Registration & Payment Terms and Conditions</h4>
                  <div className="h-32 overflow-y-auto text-[10px] text-slate-600 dark:text-slate-300 space-y-2 pr-2 font-medium bg-white dark:bg-slate-900 p-3 rounded-lg border border-slate-200/80 dark:border-slate-700">
                    <p>By registering for any official event, festival, or municipal activity hosted through the Connect-Daet platform, you acknowledge that you have read, understood, and agreed to the following terms and conditions regarding event registration, fees, and cancellation policies.</p>
                    <p className="font-bold text-slate-800 dark:text-slate-100 pt-1">Acceptance of Terms</p>
                    <p>By submitting your event registration form and completing the registration process, you enter into a binding agreement with the Municipal Tourism Office of Daet and the designated event organizer. You agree to comply with all rules, guidelines, and schedules established for the event.</p>
                    <p className="font-bold text-slate-800 dark:text-slate-100 pt-1">2. Payment Terms</p>
                    <ul className="list-disc pl-4 space-y-1">
                      <li><strong>Payment Obligation:</strong> Certain events require a registration fee (paid via cash or approved online payment methods). Registrations for paid events remain in a Pending status until payment is verified and confirmed by the organizer.</li>
                      <li><strong>Accuracy of Information:</strong> You are solely responsible for providing accurate payment references, receipts, and personal details. Incorrect or fraudulent information may result in the rejection of your registration.</li>
                    </ul>
                    <p className="font-bold text-slate-800 dark:text-slate-100 pt-1">3. Strict Non-Refundable Payment Policy</p>
                    <ul className="list-disc pl-4 space-y-1">
                      <li><strong>All Sales Final:</strong> Once a payment has been successfully processed and your registration is confirmed, all fees paid are strictly non-refundable, regardless of the reason for cancellation, non-attendance, schedule changes, or inclement weather.</li>
                      <li><strong>No Chargebacks or Claims:</strong> Participants agree not to dispute or initiate chargebacks with financial institutions for non-refundable event fees.</li>
                    </ul>
                    <p className="font-bold text-slate-800 dark:text-slate-100 pt-1">4. Cancellation of Event Registration</p>
                    <ul className="list-disc pl-4 space-y-1">
                      <li><strong>Right to Cancel:</strong> You retain the right to cancel your event registration at any time through your Tourist Portal dashboard prior to the event completion date.</li>
                      <li><strong>Forfeiture of Fees:</strong> Cancelling your registration will remove you from the official attendee and participant lists. However, cancellation does not entitle you to a refund of any registration fees or payments previously made. All payments are permanently forfeited upon cancellation.</li>
                    </ul>
                    <p className="font-bold text-slate-800 dark:text-slate-100 pt-1">5. Event Modifications & Force Majeure</p>
                    <p>The Municipal Tourism Office of Daet and event organizers reserve the right to modify, postpone, or cancel events due to unforeseen circumstances, safety concerns, or force majeure events (such as severe weather, natural disasters, or public emergencies). In the event of a postponement or cancellation initiated by the organizer, alternative accommodations or rescheduling options may be provided at the organizer&apos;s discretion, but cash refunds remain strictly excluded.</p>
                  </div>
                  <label className="flex items-start gap-2 mt-2 cursor-pointer group">
                    <input type="checkbox" required checked={acceptedTC} onChange={(e) => setAcceptedTC(e.target.checked)} className="mt-0.5 accent-blue-900 dark:accent-blue-500 w-4 h-4" />
                    <span className="text-[11px] font-bold text-slate-800 dark:text-slate-200 leading-tight group-hover:text-blue-900 dark:group-hover:text-blue-400 transition-colors">
                      I have read, understood, and agree to the Terms and Conditions, including the strict non-refundable payment policy.
                    </span>
                  </label>
                </div>

                <div className="flex gap-3 pt-4">
                  <button
                    type="submit"
                    disabled={submittingReg}
                    className="w-full py-3.5 bg-blue-900 hover:bg-blue-800 dark:bg-blue-600 dark:hover:bg-blue-500 disabled:opacity-60 text-white rounded-xl font-bold uppercase tracking-wider transition-all shadow-sm"
                  >
                    {submittingReg ? "Submitting..." : participatingEvent.is_paid ? (isGroupReg ? "Submit Team Registration" : "Submit Registration") : isGroupReg ? "Confirm & Register Team" : "Confirm & Register"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setParticipatingEvent(null)}
                    className="px-5 py-3.5 bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-200/80 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 dark:border-slate-700 rounded-xl font-bold transition-all"
                  >
                    Cancel
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {issuedPassInfo && (
          <div
            className="fixed inset-0 bg-slate-950/70 backdrop-blur-sm flex items-center justify-center p-4 z-50"
            onClick={() => setIssuedPassInfo(null)}
          >
            <div
              className="bg-white dark:bg-slate-900 rounded-2xl p-8 max-w-md w-full space-y-5 shadow-2xl border border-slate-200/90 dark:border-slate-800 text-center"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="w-14 h-14 mx-auto rounded-2xl bg-emerald-100 text-emerald-700 dark:bg-emerald-950/70 dark:text-emerald-300 border border-emerald-200/70 dark:border-emerald-800/50 flex items-center justify-center text-2xl font-black">
                ✓
              </div>
              <div className="space-y-1">
                <span className="text-[10px] font-black text-emerald-700 bg-emerald-100 dark:text-emerald-300 dark:bg-emerald-950/70 px-3 py-1 rounded-full uppercase tracking-wider">
                  Registration Confirmed
                </span>
                <h3 className="text-xl font-black text-slate-900 dark:text-slate-100 pt-2">{issuedPassInfo.event?.event_name}</h3>
              </div>

              <div className="bg-gradient-to-br from-blue-950 to-slate-900 dark:from-slate-800 dark:to-blue-950/80 border border-blue-900/40 dark:border-blue-800/50 text-white rounded-2xl p-4 space-y-1">
                <span className="block text-[10px] font-bold uppercase tracking-widest text-blue-200 dark:text-blue-300">
                  Your Official Attendee Serial ID
                </span>
                <span className="block font-mono text-xl font-black tracking-wider">{issuedPassInfo.serial}</span>
                <span className="block text-[11px] text-blue-100/90 dark:text-slate-300 font-medium">
                  Present this Serial ID at the venue or check in from your Tourist Portal when the event starts.
                </span>
              </div>

              <div className="flex flex-col sm:flex-row gap-2.5 pt-1">
                <button
                  type="button"
                  onClick={() => copyText(issuedPassInfo.serial)}
                  className="flex-1 py-3 bg-blue-900 hover:bg-blue-800 dark:bg-blue-600 dark:hover:bg-blue-500 text-white rounded-xl font-bold text-xs transition-all shadow-sm"
                >
                  Copy Serial ID
                </button>
                <Link href="/tourist/dashboard" className="flex-1">
                  <button
                    type="button"
                    className="w-full py-3 bg-blue-50 hover:bg-blue-100 text-blue-900 border border-blue-200/70 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 dark:border-slate-700 rounded-xl font-bold text-xs transition-all"
                  >
                    Open Tourist Portal →
                  </button>
                </Link>
              </div>
              <button
                type="button"
                onClick={() => setIssuedPassInfo(null)}
                className="text-xs text-slate-400 dark:text-slate-500 font-bold hover:text-slate-600 dark:hover:text-slate-300"
              >
                Close
              </button>
            </div>
          </div>
        )}

        {verifyModalOpen && (
          <div
            className="fixed inset-0 bg-slate-950/70 backdrop-blur-sm flex items-center justify-center p-4 z-50"
            onClick={() => setVerifyModalOpen(false)}
          >
            <div
              className="bg-white dark:bg-slate-900 rounded-2xl p-7 max-w-lg w-full space-y-5 shadow-2xl max-h-[90vh] overflow-y-auto border border-slate-200/90 dark:border-slate-800 text-xs font-semibold"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-start justify-between gap-3">
                <div>
                  <span className="text-[10px] font-black text-blue-900 dark:text-blue-300 bg-blue-100 dark:bg-blue-950/70 border border-blue-200/70 dark:border-blue-800/50 px-3 py-1 rounded-full uppercase tracking-wider">
                    Serial ID Verification
                  </span>
                  <h3 className="text-xl font-black text-slate-900 dark:text-slate-100 mt-2">Verify Attendee or Event Serial ID</h3>
                  <p className="text-slate-500 dark:text-slate-400 font-medium mt-0.5">
                    Enter an official <span className="font-mono font-bold text-slate-700 dark:text-slate-200">DAET-...</span> Serial ID to verify registration status, attendee details, and attendance check-in.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setVerifyModalOpen(false)}
                  className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-200/80 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 dark:border-slate-700 rounded-xl font-bold"
                >
                  Close
                </button>
              </div>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  runSerialVerification();
                }}
                className="flex flex-col sm:flex-row gap-2"
              >
                <input
                  type="text"
                  placeholder="e.g. DAET-12-000045 or DAET-12-000045-1"
                  value={verifyQuery}
                  onChange={(e) => setVerifyQuery(e.target.value)}
                  className="flex-1 p-3 bg-slate-50 dark:bg-slate-800/90 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 font-mono uppercase focus:outline-none focus:ring-2 focus:ring-blue-900/30 dark:focus:ring-blue-500/40"
                />
                <button
                  type="submit"
                  disabled={verifyingSerial}
                  className="px-5 py-3 bg-blue-900 hover:bg-blue-800 dark:bg-blue-600 dark:hover:bg-blue-500 disabled:opacity-60 text-white rounded-xl font-bold uppercase tracking-wider transition-all shadow-sm"
                >
                  {verifyingSerial ? "Checking..." : "Verify"}
                </button>
              </form>

              {verifyResult && (
                <div className="pt-1">
                  {verifyResult.status === "not_found" && (
                    <div className="rounded-2xl border border-red-200 dark:border-red-800/60 bg-red-50 dark:bg-red-950/40 p-4 space-y-1 text-red-900 dark:text-red-200">
                      <p className="text-[10px] font-black uppercase tracking-wider text-red-700 dark:text-red-400">
                        Unverified / Not Found
                      </p>
                      <p className="font-bold">
                        No confirmed registration or official event matched <span className="font-mono">{verifyResult.serial}</span>.
                      </p>
                      <p className="text-[11px] font-medium text-red-800 dark:text-red-300">
                        Check that the Serial ID was typed accurately or confirm that payment approval has been completed.
                      </p>
                    </div>
                  )}

                  {verifyResult.status === "verified_event" && (
                    <div className="rounded-2xl border border-emerald-200 dark:border-emerald-800/60 bg-emerald-50 dark:bg-emerald-950/40 p-4 space-y-2 text-emerald-950 dark:text-emerald-200">
                      <div className="flex items-center justify-between gap-2">
                        <span className="px-2.5 py-0.5 rounded-full bg-emerald-600 text-white text-[10px] font-black uppercase">
                          Verified Official Event
                        </span>
                        <span className="font-mono text-xs font-black">{verifyResult.serial}</span>
                      </div>
                      <p className="text-base font-black text-slate-900 dark:text-slate-100">{verifyResult.event.event_name}</p>
                      <div className="text-[11px] text-slate-700 dark:text-slate-300 space-y-0.5 font-medium [&_strong]:text-slate-900 dark:[&_strong]:text-white">
                        <p><strong>Organizer:</strong> {verifyResult.event.organizer_name || "Municipal Tourism Office"}</p>
                        <p><strong>Venue:</strong> {verifyResult.event.venue || "TBA"}</p>
                        <p>
                          <strong>Schedule:</strong> {formatEventDateRange(verifyResult.event.event_date || verifyResult.event.date, verifyResult.event.end_date)}
                        </p>
                      </div>
                    </div>
                  )}

                  {(verifyResult.status === "verified" || verifyResult.status === "pending" || verifyResult.status === "rejected") && (
                    <div
                      className={`rounded-2xl border p-4 space-y-3 ${
                        verifyResult.status === "verified"
                          ? "border-emerald-200 bg-emerald-50/70 dark:border-emerald-800/60 dark:bg-emerald-950/30"
                          : verifyResult.status === "pending"
                          ? "border-amber-200 bg-amber-50/70 dark:border-amber-800/60 dark:bg-amber-950/30"
                          : "border-red-200 bg-red-50/70 dark:border-red-800/60 dark:bg-red-950/30"
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span
                          className={`px-2.5 py-1 rounded-full text-[10px] font-black uppercase ${
                            verifyResult.status === "verified"
                              ? "bg-emerald-600 text-white"
                              : verifyResult.status === "pending"
                              ? "bg-amber-500 text-white"
                              : "bg-red-600 text-white"
                          }`}
                        >
                          {verifyResult.status === "verified"
                            ? "Verified Official Attendee"
                            : verifyResult.status === "pending"
                            ? "Pending Payment Approval"
                            : "Registration Rejected"}
                        </span>
                        <span className="font-mono text-xs font-black text-slate-900 dark:text-slate-100">{verifyResult.serial}</span>
                      </div>

                      <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-700 p-3.5 space-y-1.5 text-slate-700 dark:text-slate-300 [&_strong]:text-slate-900 dark:[&_strong]:text-white">
                        {verifyResult.memberEntry ? (
                          <>
                            <p>
                              <strong>Team Member #{verifyResult.memberSlot}:</strong>{" "}
                              {verifyResult.memberEntry.first_name} {verifyResult.memberEntry.last_name}
                            </p>
                            <p><strong>Team:</strong> {verifyResult.registration.team_name || "Group Entry"}</p>
                          </>
                        ) : (
                          <>
                            <p>
                              <strong>Participant:</strong> {verifyResult.registration.first_name} {verifyResult.registration.last_name}
                            </p>
                            {verifyResult.registration.team_name && (
                              <p>
                                <strong>Team:</strong> {verifyResult.registration.team_name} ({teamMembersOf(verifyResult.registration).length} members)
                              </p>
                            )}
                          </>
                        )}
                        {verifyResult.event && (
                          <>
                            <p><strong>Event:</strong> {verifyResult.event.event_name}</p>
                            <p><strong>Venue:</strong> {verifyResult.event.venue || "TBA"}</p>
                            <p>
                              <strong>Date:</strong>{" "}
                              {formatEventDateRange(verifyResult.event.event_date || verifyResult.event.date, verifyResult.event.end_date)}
                            </p>
                          </>
                        )}
                        <p>
                          <strong>Attendance Check-In:</strong>{" "}
                          {verifyResult.attendance === "confirmed"
                            ? "Confirmed Present"
                            : verifyResult.attendance === "marked"
                            ? "Checked In (Awaiting Organizer Confirmation)"
                            : "Not Yet Checked In"}
                        </p>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {authRequiredEvent && (
          <div className="fixed inset-0 bg-slate-950/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
            <div className="bg-white dark:bg-slate-900 rounded-2xl p-8 max-w-md w-full space-y-6 shadow-2xl border border-slate-200/90 dark:border-slate-800">
              <div className="space-y-2">
                <span className="text-[10px] font-black text-blue-900 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/70 border border-blue-200/70 dark:border-blue-800/50 px-3 py-1 rounded-full uppercase">
                  Account Required
                </span>
                <h3 className="text-xl font-bold text-slate-900 dark:text-slate-100">Join &ldquo;{authRequiredEvent.event_name}&rdquo;</h3>
                <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                  To participate in this event, please log in or create a tourist account. Verified accounts can complete event registration forms.
                </p>
              </div>

              <div className="flex flex-col gap-3">
                <button
                  onClick={() => router.push("/login")}
                  className="w-full py-3 bg-blue-900 hover:bg-blue-800 dark:bg-blue-600 dark:hover:bg-blue-500 text-white rounded-xl font-bold text-xs transition-all shadow-sm"
                >
                  Log In to Account
                </button>
                <button
                  onClick={() => router.push("/register")}
                  className="w-full py-3 bg-blue-50 hover:bg-blue-100 text-blue-900 border border-blue-200/70 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 dark:border-slate-700 rounded-xl font-bold text-xs transition-all"
                >
                  Register New Account
                </button>
                <button
                  onClick={() => setAuthRequiredEvent(null)}
                  className="text-xs text-slate-400 dark:text-slate-500 font-bold pt-2 hover:text-slate-600 dark:hover:text-slate-300 text-center"
                >
                  ← Back to schedule
                </button>
              </div>
            </div>
          </div>
        )}

        {viewerSrc && <ImageLightbox src={viewerSrc} alt="Event photo" onClose={() => setViewerSrc(null)} />}
        {feedbackUI}

        <p className="text-center text-slate-400 dark:text-slate-500 text-[10px] mt-8 uppercase font-bold tracking-widest">
          Connect-Daet Tourism Management System v1.0
        </p>
      </div>
    </div>
  );
}