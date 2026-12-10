"use client";

import { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { supabase } from "@/lib/supabase";
import { useFeedback } from "@/components/ui/Feedback";

function EyeIcon({ open }) {
  if (open) {
    return (
      <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <path strokeLinecap="round" strokeLinejoin="round" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
        <circle cx="12" cy="12" r="3" />
      </svg>
    );
  }
  return (
    <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path strokeLinecap="round" strokeLinejoin="round" d="M3 3l18 18M10.584 10.587a2 2 0 002.828 2.83M9.363 5.365A9.466 9.466 0 0112 5c4.478 0 8.268 2.943 9.542 7a9.73 9.73 0 01-1.918 3.368M6.228 6.228A9.69 9.69 0 002.458 12c1.274 4.057 5.065 7 9.542 7 1.66 0 3.226-.413 4.597-1.142" />
    </svg>
  );
}

const formatAuditDate = (iso) => {
  if (!iso) return "Not recorded yet";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "Not recorded yet";
  return parsed.toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
};

export function evaluatePasswordStrength(
  password = "",
  { currentPassword = "", confirmPassword = "", hasPasswordAuth = true } = {}
) {
  const minLength = password.length >= 10;
  const uppercase = /[A-Z]/.test(password);
  const lowercase = /[a-z]/.test(password);
  const number = /[0-9]/.test(password);
  const symbol = /[^A-Za-z0-9]/.test(password);
  const differentFromCurrent =
    !hasPasswordAuth || !currentPassword || password !== currentPassword;
  const matchesConfirm = password.length > 0 && password === confirmPassword;

  const score = [minLength, uppercase, lowercase, number, symbol].filter(Boolean).length;

  let strength = {
    label: "Enter a password",
    barCls: "bg-stone-200 dark:bg-slate-700",
    width: "w-0",
    textCls: "text-slate-400 dark:text-slate-500",
  };

  if (password) {
    if (score <= 2) {
      strength = {
        label: "Weak",
        barCls: "bg-rose-500",
        width: "w-1/4",
        textCls: "text-rose-600 dark:text-rose-400",
      };
    } else if (score === 3) {
      strength = {
        label: "Fair",
        barCls: "bg-amber-500",
        width: "w-2/4",
        textCls: "text-amber-600 dark:text-amber-400",
      };
    } else if (score === 4) {
      strength = {
        label: "Good",
        barCls: "bg-sky-500",
        width: "w-3/4",
        textCls: "text-sky-600 dark:text-sky-400",
      };
    } else {
      strength = {
        label: "Strong",
        barCls: "bg-emerald-600",
        width: "w-full",
        textCls: "text-emerald-700 dark:text-emerald-400",
      };
    }
  }

  return {
    minLength,
    uppercase,
    lowercase,
    number,
    symbol,
    differentFromCurrent,
    matchesConfirm,
    score,
    strength,
    allPassed:
      minLength &&
      uppercase &&
      lowercase &&
      number &&
      symbol &&
      differentFromCurrent &&
      matchesConfirm,
  };
}

export default function AccountSecurityCard({
  user: userProp = null,
  email = "",
  emailLabel = "Registered Email",
  submitLabel = "Save Account Settings",
  allowEmailChange = true,
  onUserUpdated = null,
}) {
  const { notify, confirm: askConfirm, feedbackUI } = useFeedback();

  const [resolvedUser, setResolvedUser] = useState(userProp);
  const [isEditingEmail, setIsEditingEmail] = useState(false);
  const [nextEmail, setNextEmail] = useState("");

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");

  const [showCurrent, setShowCurrent] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);

  const [authError, setAuthError] = useState("");
  const [statusBanner, setStatusBanner] = useState(null);
  const [saving, setSaving] = useState(false);
  const [signingOutOthers, setSigningOutOthers] = useState(false);
  const [savedBadge, setSavedBadge] = useState(false);

  const initialEmailRef = useRef("");
  const redirectingRef = useRef(false);

  const forceRedirectToLogin = useCallback(async (reasonKey = "updated", scope = "local") => {
    if (redirectingRef.current) return;
    redirectingRef.current = true;
    try {
      await supabase.auth.signOut({ scope });
    } catch (e) {}
    if (typeof window !== "undefined") {
      window.location.assign(`/login?security=${encodeURIComponent(reasonKey)}`);
    }
  }, []);

  useEffect(() => {
    if (userProp) {
      setResolvedUser(userProp);
      return;
    }
    let active = true;
    supabase.auth.getUser().then(({ data }) => {
      if (active && data?.user) setResolvedUser(data.user);
    });
    return () => {
      active = false;
    };
  }, [userProp]);

  const activeUser = userProp || resolvedUser;
  const resolvedEmail = (email || activeUser?.email || "").trim();

  useEffect(() => {
    if (resolvedEmail && !initialEmailRef.current) {
      initialEmailRef.current = resolvedEmail.toLowerCase();
    }
  }, [resolvedEmail]);

  // Detect email confirmation or session revocation across other tabs/browsers
  useEffect(() => {
    const verifyLiveSession = async () => {
      if (redirectingRef.current || saving) return;
      const { data, error } = await supabase.auth.getUser();
      // Only a definite "this session is no longer valid" answer signs the user out.
      // Network hiccups (offline, timeouts, server busy) leave the session alone.
      const sessionGone =
        error && (error.status === 401 || error.status === 403 || error.name === "AuthSessionMissingError");
      if (sessionGone || (!error && !data?.user)) {
        await forceRedirectToLogin("session-ended", "local");
        return;
      }
      if (error || !data?.user) return;
      const liveEmail = (data.user.email || "").trim().toLowerCase();
      if (initialEmailRef.current && liveEmail && liveEmail !== initialEmailRef.current) {
        setStatusBanner({
          tone: "success",
          title: "Email Change Confirmed",
          message: `Your account email was updated to ${data.user.email}. Signing out this stale session so you can log in with your new email...`,
        });
        setTimeout(() => {
          forceRedirectToLogin("email-confirmed", "local");
        }, 1200);
      }
    };

    const { data: authSub } = supabase.auth.onAuthStateChange((event, session) => {
      if (redirectingRef.current) return;
      if (event === "SIGNED_OUT") {
        // Supabase must not be called inside this callback, so the redirect starts right after it.
        setTimeout(() => forceRedirectToLogin("signed-out", "local"), 0);
        return;
      }
      if (!session?.user) return;
      const eventEmail = (session.user.email || "").trim().toLowerCase();
      if (initialEmailRef.current && eventEmail && eventEmail !== initialEmailRef.current && !saving) {
        setTimeout(() => forceRedirectToLogin("email-confirmed", "local"), 0);
      }
    });

    const onFocusOrVisible = () => {
      if (document.visibilityState === "visible") {
        verifyLiveSession();
      }
    };

    window.addEventListener("focus", onFocusOrVisible);
    document.addEventListener("visibilitychange", onFocusOrVisible);

    return () => {
      authSub?.subscription?.unsubscribe();
      window.removeEventListener("focus", onFocusOrVisible);
      document.removeEventListener("visibilitychange", onFocusOrVisible);
    };
  }, [saving, forceRedirectToLogin]);

  const hasPasswordAuth = useMemo(() => {
    if (!activeUser) return true;
    const identities = Array.isArray(activeUser.identities) ? activeUser.identities : [];
    if (identities.length > 0) {
      return identities.some((id) => id.provider === "email");
    }
    const providers = activeUser.app_metadata?.providers;
    if (Array.isArray(providers) && providers.length > 0) {
      return providers.includes("email");
    }
    return (activeUser.app_metadata?.provider || "email") === "email";
  }, [activeUser]);

  const checks = useMemo(
    () =>
      evaluatePasswordStrength(newPassword, {
        currentPassword,
        confirmPassword,
        hasPasswordAuth,
      }),
    [newPassword, confirmPassword, currentPassword, hasPasswordAuth]
  );

  const trimmedNextEmail = nextEmail.trim().toLowerCase();
  const wantsEmailChange =
    allowEmailChange &&
    isEditingEmail &&
    trimmedNextEmail.length > 0 &&
    trimmedNextEmail !== resolvedEmail.toLowerCase();
  const isNextEmailValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedNextEmail);

  const wantsPasswordChange = newPassword.length > 0 || confirmPassword.length > 0;

  const canSubmit =
    !saving &&
    Boolean(resolvedEmail) &&
    (!hasPasswordAuth || currentPassword.length > 0) &&
    (wantsEmailChange || wantsPasswordChange) &&
    (!wantsEmailChange || isNextEmailValid) &&
    (!wantsPasswordChange || checks.allPassed);

  const handleSaveSecuritySettings = async (e) => {
    e.preventDefault();
    setAuthError("");
    setStatusBanner(null);

    if (!resolvedEmail) {
      return notify("Unable to verify account email. Please reload and try again.");
    }
    if (hasPasswordAuth && !currentPassword) {
      setAuthError("Enter your current password to verify your identity.");
      return notify("Please enter your current password to verify your identity.", "info");
    }
    if (!wantsEmailChange && !wantsPasswordChange) {
      return notify("Enter a new password or a new email address to update.", "info");
    }
    if (wantsEmailChange && !isNextEmailValid) {
      return notify("Please enter a valid new email address.", "info");
    }
    if (wantsPasswordChange && !checks.allPassed) {
      return notify("Please satisfy all password strength and confirmation requirements.", "info");
    }

    setSaving(true);
    try {
      if (hasPasswordAuth) {
        const { error: reauthError } = await supabase.auth.signInWithPassword({
          email: resolvedEmail,
          password: currentPassword,
        });
        if (reauthError) {
          setAuthError("Current password is incorrect. Identity verification failed.");
          notify("Current password is incorrect. Verification failed.");
          setSaving(false);
          return;
        }
      }

      const nowIso = new Date().toISOString();
      const updatePayload = {};
      if (wantsEmailChange) {
        updatePayload.email = trimmedNextEmail;
      }
      if (wantsPasswordChange) {
        updatePayload.password = newPassword;
        updatePayload.data = {
          ...(activeUser?.user_metadata || {}),
          password_updated_at: nowIso,
        };
      }

      const updateOptions =
        wantsEmailChange && typeof window !== "undefined"
          ? { emailRedirectTo: `${window.location.origin}/login?security=email-confirmed` }
          : undefined;

      const { data: updatedData, error: updateError } = await supabase.auth.updateUser(
        updatePayload,
        updateOptions
      );

      if (updateError) {
        notify("Error updating account settings: " + updateError.message);
        setSaving(false);
        return;
      }

      if (updatedData?.user) {
        setResolvedUser(updatedData.user);
        if (typeof onUserUpdated === "function") {
          onUserUpdated(updatedData.user);
        }
      }

      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setIsEditingEmail(false);
      setNextEmail("");
      setShowCurrent(false);
      setShowNew(false);
      setShowConfirm(false);
      setSavedBadge(true);

      let bannerTitle = "Password Updated Successfully";
      let bannerMessage =
        "Your password has been changed. Signing out all sessions so you can log in with your new password...";
      let reasonKey = "password-updated";

      if (wantsEmailChange && wantsPasswordChange) {
        bannerTitle = "Password Updated & Email Verification Sent";
        bannerMessage = `Password changed and a confirmation link was sent to ${trimmedNextEmail}. Check your inbox to confirm the email switch. Signing out...`;
        reasonKey = "credentials-updated";
      } else if (wantsEmailChange) {
        bannerTitle = "Email Change Confirmation Sent";
        bannerMessage = `A verification link was sent to ${trimmedNextEmail}. Confirm it in your inbox, then sign in with your new email. Signing out...`;
        reasonKey = "email-change-sent";
      }

      setStatusBanner({
        tone: "success",
        title: bannerTitle,
        message: bannerMessage,
      });
      notify(bannerMessage, "info");

      // Forcefully sign out current and all other sessions, then redirect to login
      setTimeout(() => {
        forceRedirectToLogin(reasonKey, "global");
      }, 1600);
    } catch (err) {
      notify("Error updating account settings: " + (err.message || "Unknown error"));
      setSaving(false);
    }
  };

  const handleSignOutOtherDevices = async () => {
    const ok = await askConfirm({
      title: "Sign out all other devices?",
      message:
        "This will immediately invalidate active sessions on all other browsers or workstations while keeping your current session signed in.",
      confirmLabel: "Yes, sign out others",
      tone: "danger",
    });
    if (!ok) return;

    setSigningOutOthers(true);
    try {
      const { error } = await supabase.auth.signOut({ scope: "others" });
      if (error) throw error;
      notify("All other active sessions have been signed out.", "info");
    } catch (err) {
      notify("Could not sign out other devices: " + (err.message || "Unknown error"));
    } finally {
      setSigningOutOthers(false);
    }
  };

  const ruleItems = [
    { ok: checks.minLength, label: "10+ characters" },
    { ok: checks.uppercase, label: "Uppercase (A–Z)" },
    { ok: checks.lowercase, label: "Lowercase (a–z)" },
    { ok: checks.number, label: "Number (0–9)" },
    { ok: checks.symbol, label: "Special symbol" },
    ...(hasPasswordAuth && currentPassword
      ? [{ ok: checks.differentFromCurrent, label: "Differs from current" }]
      : []),
    ...(confirmPassword.length > 0
      ? [{ ok: checks.matchesConfirm, label: "Passwords match" }]
      : []),
  ];

  return (
    <>
      <form
        onSubmit={handleSaveSecuritySettings}
        noValidate
        className="bg-white dark:bg-slate-900 p-6 sm:p-8 rounded-3xl border border-stone-200/90 dark:border-slate-800 max-w-lg space-y-5 text-xs font-semibold shadow-sm"
      >
        {statusBanner && (
          <div
            role="status"
            aria-live="polite"
            className="p-4 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-900 dark:bg-emerald-950/60 dark:border-emerald-800/70 dark:text-emerald-200 space-y-1"
          >
            <p className="text-[11px] font-black uppercase tracking-wider text-emerald-800 dark:text-emerald-300">
              ✓ {statusBanner.title}
            </p>
            <p className="text-xs font-medium leading-relaxed">{statusBanner.message}</p>
          </div>
        )}

        <div>
          <div className="flex items-center justify-between mb-1.5">
            <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              {emailLabel}
            </label>
            {allowEmailChange && (
              <button
                type="button"
                onClick={() => {
                  setIsEditingEmail((prev) => !prev);
                  setNextEmail("");
                  setAuthError("");
                }}
                className="text-[10px] font-black uppercase tracking-wider text-slate-700 hover:text-slate-950 dark:text-slate-300 dark:hover:text-white underline transition-colors"
              >
                {isEditingEmail ? "Cancel email change" : "Change email"}
              </button>
            )}
          </div>
          <input
            type="email"
            disabled
            value={resolvedEmail}
            className="w-full p-3.5 bg-stone-100 dark:bg-slate-800/80 border border-stone-200/70 dark:border-slate-700 rounded-xl font-bold text-slate-600 dark:text-slate-400 cursor-not-allowed"
          />
          {activeUser?.new_email && (
            <p className="mt-1.5 text-[11px] font-bold text-amber-700 dark:text-amber-300">
              Pending confirmation: {activeUser.new_email} (check your inbox to complete the switch)
            </p>
          )}
          {isEditingEmail && (
            <div className="mt-3 space-y-1.5">
              <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                New Email Address *
              </label>
              <input
                type="email"
                autoComplete="email"
                placeholder="Enter your new email address"
                value={nextEmail}
                onChange={(e) => setNextEmail(e.target.value)}
                className="w-full p-3.5 bg-stone-50 dark:bg-slate-800 border border-stone-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-stone-400/30 transition-all"
              />
              {nextEmail.length > 0 && !isNextEmailValid && (
                <p className="text-[11px] font-bold text-rose-600 dark:text-rose-400">
                  Please enter a valid email address.
                </p>
              )}
              {nextEmail.length > 0 && trimmedNextEmail === resolvedEmail.toLowerCase() && (
                <p className="text-[11px] font-bold text-amber-600 dark:text-amber-400">
                  New email must be different from your current email.
                </p>
              )}
              <p className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">
                Requires your current password below and email inbox confirmation before taking effect.
              </p>
            </div>
          )}
        </div>

        {hasPasswordAuth && (
          <div>
            <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1.5">
              Current Password *
            </label>
            <div className="relative">
              <input
                type={showCurrent ? "text" : "password"}
                autoComplete="current-password"
                placeholder="Enter current password to verify identity"
                value={currentPassword}
                onChange={(e) => {
                  setCurrentPassword(e.target.value);
                  if (authError) setAuthError("");
                }}
                className={`w-full p-3.5 pr-11 bg-stone-50 dark:bg-slate-800 border rounded-xl text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 transition-all ${
                  authError
                    ? "border-rose-400 dark:border-rose-700 focus:ring-rose-400/30"
                    : "border-stone-200 dark:border-slate-700 focus:ring-stone-400/30"
                }`}
              />
              <button
                type="button"
                onClick={() => setShowCurrent((prev) => !prev)}
                aria-label={showCurrent ? "Hide current password" : "Show current password"}
                className="absolute inset-y-0 right-0 px-3.5 flex items-center text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 transition-colors"
              >
                <EyeIcon open={showCurrent} />
              </button>
            </div>
            {authError && (
              <p className="mt-1 text-[11px] font-bold text-rose-600 dark:text-rose-400">{authError}</p>
            )}
          </div>
        )}

        <div>
          <div className="flex items-center justify-between mb-1.5">
            <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              {isEditingEmail ? "New Password (Optional)" : "New Password *"}
            </label>
            <span className={`text-[10px] font-black uppercase tracking-wider ${checks.strength.textCls}`}>
              {checks.strength.label}
            </span>
          </div>
          <div className="relative">
            <input
              type={showNew ? "text" : "password"}
              autoComplete="new-password"
              placeholder="Create a strong new password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              className="w-full p-3.5 pr-11 bg-stone-50 dark:bg-slate-800 border border-stone-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-stone-400/30 transition-all"
            />
            <button
              type="button"
              onClick={() => setShowNew((prev) => !prev)}
              aria-label={showNew ? "Hide new password" : "Show new password"}
              className="absolute inset-y-0 right-0 px-3.5 flex items-center text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 transition-colors"
            >
              <EyeIcon open={showNew} />
            </button>
          </div>

          <div className="mt-2.5 h-1.5 w-full rounded-full bg-stone-100 dark:bg-slate-800 overflow-hidden">
            <div className={`h-full transition-all duration-300 ${checks.strength.barCls} ${checks.strength.width}`} />
          </div>

          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {ruleItems.map((rule) => (
              <span
                key={rule.label}
                className={`px-2 py-0.5 rounded-full text-[10px] font-bold border transition-colors ${
                  rule.ok
                    ? "bg-emerald-50 text-emerald-800 border-emerald-200/80 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800/70"
                    : "bg-stone-50 text-slate-500 border-stone-200/80 dark:bg-slate-800/80 dark:text-slate-400 dark:border-slate-700"
                }`}
              >
                {rule.ok ? "✓" : "•"} {rule.label}
              </span>
            ))}
          </div>
        </div>

        <div>
          <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1.5">
            {isEditingEmail ? "Confirm New Password" : "Confirm New Password *"}
          </label>
          <div className="relative">
            <input
              type={showConfirm ? "text" : "password"}
              autoComplete="new-password"
              placeholder="Re-enter your new password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              className="w-full p-3.5 pr-11 bg-stone-50 dark:bg-slate-800 border border-stone-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-stone-400/30 transition-all"
            />
            <button
              type="button"
              onClick={() => setShowConfirm((prev) => !prev)}
              aria-label={showConfirm ? "Hide confirm password" : "Show confirm password"}
              className="absolute inset-y-0 right-0 px-3.5 flex items-center text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 transition-colors"
            >
              <EyeIcon open={showConfirm} />
            </button>
          </div>
          {confirmPassword.length > 0 && !checks.matchesConfirm && (
            <p className="mt-1 text-[11px] font-bold text-rose-600 dark:text-rose-400">
              New password and confirmation do not match.
            </p>
          )}
        </div>

        <button
          type="submit"
          disabled={!canSubmit}
          className="w-full py-3.5 bg-stone-800 hover:bg-stone-700 disabled:opacity-45 disabled:cursor-not-allowed text-stone-50 dark:bg-slate-200 dark:hover:bg-white dark:text-slate-900 rounded-xl font-bold uppercase tracking-wider shadow-sm transition-all"
        >
          {saving ? "Verifying & Updating..." : savedBadge ? "Saved — Signing Out..." : submitLabel}
        </button>

        <div className="pt-4 border-t border-stone-100 dark:border-slate-800 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
            <div>
              <p className="text-[10px] font-black uppercase tracking-wider text-slate-700 dark:text-slate-200">
                Active Session Control
              </p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">
                Revoke access on shared workstations or other logged-in browsers.
              </p>
            </div>
            <button
              type="button"
              onClick={handleSignOutOtherDevices}
              disabled={signingOutOthers}
              className="px-3.5 py-2 bg-rose-50/90 hover:bg-rose-100 border border-rose-200/80 text-rose-700 dark:bg-rose-950/40 dark:hover:bg-rose-950/70 dark:border-rose-900/60 dark:text-rose-300 disabled:opacity-50 rounded-xl font-bold text-[11px] uppercase tracking-wider transition-all whitespace-nowrap self-start sm:self-auto"
            >
              {signingOutOthers ? "Signing out..." : "Sign Out Other Devices"}
            </button>
          </div>

          <div className="bg-stone-50/90 dark:bg-slate-800/80 border border-stone-200/70 dark:border-slate-700 rounded-2xl p-3.5 grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-[11px]">
            <div>
              <span className="block text-[9px] font-black uppercase tracking-wider text-slate-400 dark:text-slate-400">
                Last Sign-In
              </span>
              <span className="font-bold text-slate-800 dark:text-slate-200">
                {formatAuditDate(activeUser?.last_sign_in_at)}
              </span>
            </div>
            <div>
              <span className="block text-[9px] font-black uppercase tracking-wider text-slate-400 dark:text-slate-400">
                Last Password Updated
              </span>
              <span className="font-bold text-slate-800 dark:text-slate-200">
                {formatAuditDate(activeUser?.user_metadata?.password_updated_at)}
              </span>
            </div>
          </div>
        </div>
      </form>
      {feedbackUI}
    </>
  );
}