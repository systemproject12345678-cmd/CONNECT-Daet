"use client";

import { Suspense, useState, useRef, useMemo } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { supabase } from "@/lib/supabase";
import Button from "@/components/ui/Button";
import { evaluatePasswordStrength } from "@/components/ui/AccountSecurityCard";
import { normalizePhMobile, cleanPhoneTyping, PHONE_HINT } from "@/lib/bookingRules";

const PHONE_ERROR = `Please enter a valid Philippine mobile number (${PHONE_HINT}).`;

const normalizeWebsiteUrl = (raw) => {
  const trimmed = (raw || "").trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed.replace(/^\/+/, "")}`;
};

const isValidHttpUrl = (value) => {
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      Boolean(parsed.hostname && parsed.hostname.includes("."))
    );
  } catch (e) {
    return false;
  }
};

function PasswordEyeIcon({ open }) {
  if (open) {
    return (
      <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"
        />
        <circle cx="12" cy="12" r="3" />
      </svg>
    );
  }
  return (
    <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M3 3l18 18M10.584 10.587a2 2 0 002.828 2.83M9.363 5.365A9.466 9.466 0 0112 5c4.478 0 8.268 2.943 9.542 7a9.73 9.73 0 01-1.918 3.368M6.228 6.228A9.69 9.69 0 002.458 12c1.274 4.057 5.065 7 9.542 7 1.66 0 3.226-.413 4.597-1.142"
      />
    </svg>
  );
}

function RegisterPageForm() {
  const router = useRouter();
  const noticeRef = useRef(null);
  // Blocks a second submit while the first one is still running (double clicks, Enter spam).
  const submitLockRef = useRef(false);

  // "/register?role=organizer" (from the "Submit an event proposal" links) opens the organizer form.
  const searchParams = useSearchParams();
  const [roleTab, setRoleTab] = useState(() => (searchParams.get("role") === "organizer" ? "organizer" : "tourist"));
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState(null);

  const [fullName, setFullName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [contactNumber, setContactNumber] = useState("");
  const [address, setAddress] = useState("");
  const [agreedToTerms, setAgreedToTerms] = useState(false);

  const [age, setAge] = useState("");
  const [sex, setSex] = useState("");
  const [civilStatus, setCivilStatus] = useState("");

  const [organization, setOrganization] = useState("");
  const [organizerFullName, setOrganizerFullName] = useState("");
  const [orgType, setOrgType] = useState("Company");
  const [websiteLink, setWebsiteLink] = useState("");

  const [birTinUrl, setBirTinUrl] = useState("");
  const [dtiSecUrl, setDtiSecUrl] = useState("");
  const [businessPermitUrl, setBusinessPermitUrl] = useState("");
  const [validIdUrl, setValidIdUrl] = useState("");
  const [logoUrl, setLogoUrl] = useState("");

  const passwordChecks = useMemo(
    () =>
      evaluatePasswordStrength(password, {
        confirmPassword,
        hasPasswordAuth: false,
      }),
    [password, confirmPassword]
  );

  const passwordRuleItems = [
    { ok: passwordChecks.minLength, label: "10+ characters" },
    { ok: passwordChecks.uppercase, label: "Uppercase (A–Z)" },
    { ok: passwordChecks.lowercase, label: "Lowercase (a–z)" },
    { ok: passwordChecks.number, label: "Number (0–9)" },
    { ok: passwordChecks.symbol, label: "Special symbol" },
    ...(confirmPassword.length > 0
      ? [{ ok: passwordChecks.matchesConfirm, label: "Passwords match" }]
      : []),
  ];

  const showNotice = (type, message, showLoginLink = false) => {
    setNotice({ type, message, showLoginLink });
    requestAnimationFrame(() => {
      noticeRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
  };

  const handleTabChange = (nextTab) => {
    if (loading) return;
    setRoleTab(nextTab);
    setNotice(null);
  };

  const handleFileUpload = (e, field) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onloadend = () => {
      if (field === "birTin") setBirTinUrl(reader.result);
      if (field === "dtiSec") setDtiSecUrl(reader.result);
      if (field === "businessPermit") setBusinessPermitUrl(reader.result);
      if (field === "validId") setValidIdUrl(reader.result);
      if (field === "logo") setLogoUrl(reader.result);
    };
    reader.readAsDataURL(file);
  };

  const handleWebsiteBlur = () => {
    if (!websiteLink.trim()) return;
    setWebsiteLink(normalizeWebsiteUrl(websiteLink));
  };

  const handleRegister = async (e) => {
    e.preventDefault();
    if (submitLockRef.current || loading) return;
    setNotice(null);

    if (!email.trim() || !password) {
      return showNotice("error", "Please enter a valid email and password.");
    }

    if (!passwordChecks.allPassed) {
      if (password !== confirmPassword) {
        return showNotice("error", "Password and Confirm Password do not match.");
      }
      return showNotice(
        "error",
        "Password must be at least 10 characters and include uppercase, lowercase, a number, and a special symbol."
      );
    }

    // "" when left empty, null when filled in but not a valid PH mobile number.
    const cleanPhone = normalizePhMobile(contactNumber);
    if (cleanPhone === null) {
      return showNotice("error", PHONE_ERROR);
    }

    if (roleTab === "tourist") {
      if (!fullName.trim()) {
        return showNotice("error", "Please enter your full name.");
      }
      if (!age || isNaN(age) || parseInt(age, 10) < 13 || parseInt(age, 10) > 120) {
        return showNotice("error", "Please enter a valid age (13 to 120).");
      }
      if (!sex) {
        return showNotice("error", "Please select your sex / gender.");
      }
    }

    let formattedWebsite = "";
    if (roleTab === "organizer") {
      if (!organization.trim() || !organizerFullName.trim() || !cleanPhone) {
        return showNotice(
          "error",
          "Organizers must fill in all required organization name, representative full name, and contact number."
        );
      }
      if (websiteLink.trim()) {
        formattedWebsite = normalizeWebsiteUrl(websiteLink);
        setWebsiteLink(formattedWebsite);
        if (!isValidHttpUrl(formattedWebsite)) {
          return showNotice(
            "error",
            "Please enter a valid website or social media URL (e.g. https://facebook.com/your-org)."
          );
        }
      }
      if (!validIdUrl || !logoUrl) {
        return showNotice(
          "error",
          "Organizers must attach both the Representative Valid ID and the Organization Logo."
        );
      }
    }

    if (!agreedToTerms) {
      return showNotice(
        "error",
        "Please agree to the Terms of Service and Data Privacy Policy before registering."
      );
    }

    submitLockRef.current = true;
    setLoading(true);
    const cleanEmail = email.trim().toLowerCase();
    const activeFullName = roleTab === "organizer" ? organizerFullName.trim() : fullName.trim();
    let redirecting = false;

    try {
      // Stop before creating a second auth user when a profile with this email already exists.
      // Profiles are private, so ask the database through a function that only answers yes/no.
      const { data: emailTaken, error: existingErr } = await supabase.rpc("daet_email_registered", {
        p_email: cleanEmail,
      });
      // Organizers: one account per contact number. Checked before the login is created.
      if (roleTab === "organizer" && cleanPhone) {
        const { data: phoneTaken, error: phoneErr } = await supabase.rpc("daet_phone_registered", {
          p_phone: cleanPhone,
        });
        if (!phoneErr && phoneTaken === true) {
          showNotice(
            "error",
            `The contact number ${cleanPhone} is already used by another account. Please use a different number or sign in to your existing account.`,
            true
          );
          return;
        }
      }

      if (!existingErr && emailTaken === true) {
        showNotice(
          "error",
          `The email "${cleanEmail}" is already registered. Please sign in instead.`,
          true
        );
        return;
      }

      const { data: authData, error: authError } = await supabase.auth.signUp({
        email: cleanEmail,
        password,
        options: {
          data: {
            full_name: activeFullName,
            role: roleTab,
          },
        },
      });

      if (authError) {
        if (authError.message.toLowerCase().includes("already registered")) {
          showNotice(
            "error",
            `The email "${cleanEmail}" is already registered. Please sign in instead.`,
            true
          );
          return;
        }
        showNotice("error", authError.message || "Unable to complete registration.");
        return;
      }

      if (
        authData?.user &&
        Array.isArray(authData.user.identities) &&
        authData.user.identities.length === 0
      ) {
        showNotice(
          "error",
          `The email "${cleanEmail}" is already registered. Please sign in instead.`,
          true
        );
        return;
      }

      const userId = authData.user?.id;

      if (userId) {
        const profilePayload = {
          id: userId,
          full_name: activeFullName,
          email: cleanEmail,
          role: roleTab,
          contact_number: cleanPhone || null,
          address: address.trim() || null,
          status: roleTab === "organizer" ? "Pending" : "Approved",
        };

        if (roleTab === "tourist") {
          profilePayload.age = parseInt(age, 10);
          profilePayload.sex = sex;
          profilePayload.civil_status = civilStatus || null;
        }

        if (roleTab === "organizer") {
          profilePayload.organization = organization.trim();
          profilePayload.organizer_full_name = organizerFullName.trim();
          profilePayload.org_type = orgType;
          profilePayload.bir_tin = birTinUrl || null;
          profilePayload.dti_sec_reg = dtiSecUrl || null;
          profilePayload.business_permit_no = businessPermitUrl || null;
          profilePayload.website_link = formattedWebsite || null;
          profilePayload.bir_status = "Pending Verification";
          profilePayload.valid_id_url = validIdUrl;
          profilePayload.logo_url = logoUrl;
        }

        // Plain insert: a brand-new account has no profile yet, and visitors who are not
        // signed in are only allowed to create one, not overwrite one.
        const { error: profileError } = await supabase.from("profiles").insert([profilePayload]);

        if (profileError) {
          if (profileError.code === "23505") {
            throw new Error(`The email "${cleanEmail}" is already registered. Please sign in instead.`);
          }
          throw profileError;
        }
      }

      redirecting = true;

      if (roleTab === "organizer") {
        showNotice(
          "success",
          "Registration successful! Your credentials are now pending review by the Municipal Tourism Office."
        );
        alert("Registration successful! Your credentials are now pending review by the Municipal Tourism Office.");
        router.push("/pending-approval");
      } else {
        showNotice(
          "success",
          "Tourist account created successfully! You can now log in and participate in municipal events."
        );
        alert("Tourist account created successfully! You can now log in and participate in municipal events.");
        router.push("/login");
      }
    } catch (error) {
      const msg = error?.message || "An error occurred during registration.";
      if (msg.toLowerCase().includes("already registered")) {
        showNotice(
          "error",
          `The email "${cleanEmail}" is already registered. Please sign in instead.`,
          true
        );
      } else {
        console.warn("Registration warning:", msg);
        showNotice("error", msg);
      }
    } finally {
      // Stay locked while navigating away so the same registration cannot be sent twice.
      if (!redirecting) {
        submitLockRef.current = false;
        setLoading(false);
      }
    }
  };

  return (
    <div className="max-w-2xl mx-auto py-10 px-4">
      <div className="bg-white p-8 md:p-10 rounded-[35px] shadow-2xl border border-blue-50 space-y-8">
        <div className="text-center space-y-2">
          <span className="px-3 py-1 bg-blue-100 text-blue-800 text-[10px] font-black rounded-full uppercase tracking-wider">
            CONNECT-Daet System Registration
          </span>
          <h1 className="text-3xl font-black text-blue-900 uppercase tracking-tight">
            Create an Account
          </h1>
          <p className="text-xs text-gray-400">
            Select your registration role to continue
          </p>
        </div>

        <div className="grid grid-cols-2 p-1.5 bg-gray-100 rounded-2xl gap-1">
          <button
            type="button"
            onClick={() => handleTabChange("tourist")}
            className={`py-3 text-xs font-black rounded-xl uppercase tracking-wider transition-all ${
              roleTab === "tourist"
                ? "bg-white text-blue-900 shadow-md"
                : "text-gray-500 hover:text-gray-900"
            }`}
          >
            ✈️ Tourist / Visitor
          </button>
          <button
            type="button"
            onClick={() => handleTabChange("organizer")}
            className={`py-3 text-xs font-black rounded-xl uppercase tracking-wider transition-all ${
              roleTab === "organizer"
                ? "bg-white text-blue-900 shadow-md"
                : "text-gray-500 hover:text-gray-900"
            }`}
          >
            🏛️ Event Organizer
          </button>
        </div>

        <div ref={noticeRef}>
          {notice && (
            <div
              role="alert"
              className={`p-4 rounded-2xl border text-xs flex items-start justify-between gap-3 ${
                notice.type === "error"
                  ? "bg-red-50 border-red-200 text-red-800"
                  : "bg-emerald-50 border-emerald-200 text-emerald-800"
              }`}
            >
              <div className="space-y-1.5">
                <p className="font-black uppercase tracking-wider text-[10px]">
                  {notice.type === "error" ? "Registration Notice" : "Success"}
                </p>
                <p className="font-semibold leading-relaxed">{notice.message}</p>
                {notice.showLoginLink && (
                  <div className="pt-1">
                    <Link
                      href="/login"
                      className="inline-flex items-center px-3.5 py-1.5 bg-red-700 hover:bg-red-800 text-white rounded-xl text-[11px] font-bold uppercase tracking-wider transition-all"
                    >
                      Go to Sign In →
                    </Link>
                  </div>
                )}
              </div>
              <button
                type="button"
                onClick={() => setNotice(null)}
                aria-label="Dismiss notification"
                className="text-current opacity-60 hover:opacity-100 font-black text-sm px-1"
              >
                ✕
              </button>
            </div>
          )}
        </div>

        <form onSubmit={handleRegister} className="space-y-4 text-xs font-semibold">
          <div className="bg-blue-50/60 p-4 rounded-2xl border border-blue-100">
            <p className="text-[11px] text-blue-800 leading-relaxed">
              {roleTab === "tourist"
                ? "Tourist Registration: Allows you to view and register to participate in official municipal events across Daet."
                : "Organizer Credibility Registration: Attach your Representative Valid ID and Organization Logo to host official events. You can remove or re-upload any attached photo if needed."}
            </p>
          </div>

          {roleTab === "tourist" ? (
            <div className="space-y-4">
              <div>
                <label className="block text-gray-600 mb-1">FULL NAME *</label>
                <input
                  type="text"
                  required
                  placeholder="e.g. Juan Dela Cruz"
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-700"
                />
              </div>

              <div>
                <label className="block text-gray-600 mb-1">EMAIL ADDRESS *</label>
                <input
                  type="email"
                  required
                  placeholder="user@example.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-700"
                />
              </div>

              <div className="space-y-2.5">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="block text-gray-600">PASSWORD *</label>
                      <span className={`text-[10px] font-black uppercase ${passwordChecks.strength.textCls}`}>
                        {passwordChecks.strength.label}
                      </span>
                    </div>
                    <div className="relative">
                      <input
                        type={showPassword ? "text" : "password"}
                        required
                        autoComplete="new-password"
                        placeholder="Create a strong password"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        className="w-full p-3 pr-10 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-700"
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword((prev) => !prev)}
                        aria-label={showPassword ? "Hide password" : "Show password"}
                        className="absolute inset-y-0 right-0 px-3 flex items-center text-gray-400 hover:text-gray-700"
                      >
                        <PasswordEyeIcon open={showPassword} />
                      </button>
                    </div>
                  </div>

                  <div>
                    <label className="block text-gray-600 mb-1">CONFIRM PASSWORD *</label>
                    <div className="relative">
                      <input
                        type={showConfirmPassword ? "text" : "password"}
                        required
                        autoComplete="new-password"
                        placeholder="Re-enter your password"
                        value={confirmPassword}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                        className="w-full p-3 pr-10 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-700"
                      />
                      <button
                        type="button"
                        onClick={() => setShowConfirmPassword((prev) => !prev)}
                        aria-label={showConfirmPassword ? "Hide confirm password" : "Show confirm password"}
                        className="absolute inset-y-0 right-0 px-3 flex items-center text-gray-400 hover:text-gray-700"
                      >
                        <PasswordEyeIcon open={showConfirmPassword} />
                      </button>
                    </div>
                  </div>
                </div>

                <div className="h-1.5 w-full rounded-full bg-gray-100 overflow-hidden">
                  <div
                    className={`h-full transition-all duration-300 ${passwordChecks.strength.barCls} ${passwordChecks.strength.width}`}
                  />
                </div>

                <div className="flex flex-wrap gap-1.5">
                  {passwordRuleItems.map((rule) => (
                    <span
                      key={rule.label}
                      className={`px-2 py-0.5 rounded-full text-[10px] font-bold border transition-colors ${
                        rule.ok
                          ? "bg-emerald-50 text-emerald-800 border-emerald-200"
                          : "bg-gray-50 text-gray-500 border-gray-200"
                      }`}
                    >
                      {rule.ok ? "✓" : "•"} {rule.label}
                    </span>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div>
                  <label className="block text-gray-600 mb-1">AGE *</label>
                  <input
                    type="number"
                    required
                    min="13"
                    max="120"
                    placeholder="e.g. 25"
                    value={age}
                    onChange={(e) => setAge(e.target.value)}
                    className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-700"
                  />
                </div>

                <div>
                  <label className="block text-gray-600 mb-1">SEX *</label>
                  <select
                    required
                    value={sex}
                    onChange={(e) => setSex(e.target.value)}
                    className={`w-full p-3 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 ${
                      sex ? "text-gray-700" : "text-gray-400"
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
                  <label className="block text-gray-600 mb-1">
                    CIVIL STATUS <span className="text-gray-400 font-normal">(OPTIONAL)</span>
                  </label>
                  <select
                    value={civilStatus}
                    onChange={(e) => setCivilStatus(e.target.value)}
                    className={`w-full p-3 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 ${
                      civilStatus ? "text-gray-700" : "text-gray-400"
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

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-gray-600 mb-1">PHONE / CONTACT NUMBER</label>
                  <input
                    type="tel"
                    inputMode="tel"
                    autoComplete="tel"
                    maxLength={13}
                    title={`Enter a valid Philippine mobile number (${PHONE_HINT})`}
                    placeholder="09XXXXXXXXX"
                    value={contactNumber}
                    disabled={loading}
                    onChange={(e) => setContactNumber(cleanPhoneTyping(e.target.value))}
                    className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-700"
                  />
                </div>

                <div>
                  <label className="block text-gray-600 mb-1">HOME ADDRESS</label>
                  <input
                    type="text"
                    placeholder="Daet, Camarines Norte"
                    value={address}
                    onChange={(e) => setAddress(e.target.value)}
                    className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-700"
                  />
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-4 pt-2">
              <h3 className="text-xs font-bold text-blue-900 uppercase tracking-wider">
                Organizer Credibility & Verification Info
              </h3>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-gray-600 mb-1">ORGANIZATION / AGENCY NAME *</label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. Daet Arts & Culture Guild"
                    value={organization}
                    onChange={(e) => setOrganization(e.target.value)}
                    className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-700"
                  />
                </div>
                <div>
                  <label className="block text-gray-600 mb-1">ORGANIZER&apos;S FULL NAME *</label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. Maria Santos"
                    value={organizerFullName}
                    onChange={(e) => setOrganizerFullName(e.target.value)}
                    className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-700"
                  />
                </div>
              </div>

              <div>
                <label className="block text-gray-600 mb-1">EMAIL ADDRESS *</label>
                <input
                  type="email"
                  required
                  placeholder="organizer@example.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-700"
                />
              </div>

              <div className="space-y-2.5">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="block text-gray-600">PASSWORD *</label>
                      <span className={`text-[10px] font-black uppercase ${passwordChecks.strength.textCls}`}>
                        {passwordChecks.strength.label}
                      </span>
                    </div>
                    <div className="relative">
                      <input
                        type={showPassword ? "text" : "password"}
                        required
                        autoComplete="new-password"
                        placeholder="Create a strong password"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        className="w-full p-3 pr-10 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-700"
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword((prev) => !prev)}
                        aria-label={showPassword ? "Hide password" : "Show password"}
                        className="absolute inset-y-0 right-0 px-3 flex items-center text-gray-400 hover:text-gray-700"
                      >
                        <PasswordEyeIcon open={showPassword} />
                      </button>
                    </div>
                  </div>

                  <div>
                    <label className="block text-gray-600 mb-1">CONFIRM PASSWORD *</label>
                    <div className="relative">
                      <input
                        type={showConfirmPassword ? "text" : "password"}
                        required
                        autoComplete="new-password"
                        placeholder="Re-enter your password"
                        value={confirmPassword}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                        className="w-full p-3 pr-10 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-700"
                      />
                      <button
                        type="button"
                        onClick={() => setShowConfirmPassword((prev) => !prev)}
                        aria-label={showConfirmPassword ? "Hide confirm password" : "Show confirm password"}
                        className="absolute inset-y-0 right-0 px-3 flex items-center text-gray-400 hover:text-gray-700"
                      >
                        <PasswordEyeIcon open={showConfirmPassword} />
                      </button>
                    </div>
                  </div>
                </div>

                <div className="h-1.5 w-full rounded-full bg-gray-100 overflow-hidden">
                  <div
                    className={`h-full transition-all duration-300 ${passwordChecks.strength.barCls} ${passwordChecks.strength.width}`}
                  />
                </div>

                <div className="flex flex-wrap gap-1.5">
                  {passwordRuleItems.map((rule) => (
                    <span
                      key={rule.label}
                      className={`px-2 py-0.5 rounded-full text-[10px] font-bold border transition-colors ${
                        rule.ok
                          ? "bg-emerald-50 text-emerald-800 border-emerald-200"
                          : "bg-gray-50 text-gray-500 border-gray-200"
                      }`}
                    >
                      {rule.ok ? "✓" : "•"} {rule.label}
                    </span>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-gray-600 mb-1">CONTACT NUMBER *</label>
                  <input
                    type="tel"
                    required
                    inputMode="tel"
                    autoComplete="tel"
                    maxLength={13}
                    title={`Enter a valid Philippine mobile number (${PHONE_HINT})`}
                    placeholder="09XXXXXXXXX"
                    value={contactNumber}
                    disabled={loading}
                    onChange={(e) => setContactNumber(cleanPhoneTyping(e.target.value))}
                    className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-700"
                  />
                </div>

                <div>
                  <label className="block text-gray-600 mb-1">ORGANIZATION TYPE *</label>
                  <select
                    value={orgType}
                    onChange={(e) => setOrgType(e.target.value)}
                    className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-700"
                  >
                    <option value="Company">Company / Enterprise</option>
                    <option value="School">School / Educational Institution</option>
                    <option value="Individual">Individual Host</option>
                    <option value="NGO">Non-Profit Organization (NGO)</option>
                    <option value="LGU">Local Government Unit (LGU)</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-gray-600 mb-1">
                  ORGANIZATION ADDRESS <span className="text-gray-400 font-normal">(OPTIONAL)</span>
                </label>
                <input
                  type="text"
                  placeholder="Daet, Camarines Norte"
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                  className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-700"
                />
              </div>

              <div>
                <label className="block text-gray-600 mb-1">
                  WEBSITE OR SOCIAL MEDIA PAGE <span className="text-gray-400 font-normal">(OPTIONAL)</span>
                </label>
                <input
                  type="url"
                  placeholder="https://facebook.com/your-org"
                  value={websiteLink}
                  onChange={(e) => setWebsiteLink(e.target.value)}
                  onBlur={handleWebsiteBlur}
                  className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-700"
                />
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2">
                <div className="p-4 bg-gray-50 border border-dashed border-gray-300 rounded-2xl space-y-2">
                  <label className="block text-slate-900 font-bold">
                    BIR TIN (TAX ID) PHOTO <span className="text-gray-400 font-normal">(OPTIONAL)</span>
                  </label>
                  <input
                    type="file"
                    accept="image/*"
                    onChange={(e) => handleFileUpload(e, "birTin")}
                    className="text-[11px] text-gray-500"
                  />
                  {birTinUrl && (
                    <div className="flex items-center gap-3 mt-2">
                      <img src={birTinUrl} alt="BIR TIN Preview" className="h-20 w-20 object-cover rounded-lg border" />
                      <button
                        type="button"
                        onClick={() => setBirTinUrl("")}
                        className="px-3 py-1.5 bg-red-100 hover:bg-red-200 text-red-600 rounded-xl text-xs font-bold transition-all"
                      >
                        Remove Photo
                      </button>
                    </div>
                  )}
                </div>

                <div className="p-4 bg-gray-50 border border-dashed border-gray-300 rounded-2xl space-y-2">
                  <label className="block text-slate-900 font-bold">
                    DTI / SEC REGISTRATION PHOTO <span className="text-gray-400 font-normal">(OPTIONAL)</span>
                  </label>
                  <input
                    type="file"
                    accept="image/*"
                    onChange={(e) => handleFileUpload(e, "dtiSec")}
                    className="text-[11px] text-gray-500"
                  />
                  {dtiSecUrl && (
                    <div className="flex items-center gap-3 mt-2">
                      <img src={dtiSecUrl} alt="DTI/SEC Preview" className="h-20 w-20 object-cover rounded-lg border" />
                      <button
                        type="button"
                        onClick={() => setDtiSecUrl("")}
                        className="px-3 py-1.5 bg-red-100 hover:bg-red-200 text-red-600 rounded-xl text-xs font-bold transition-all"
                      >
                        Remove Photo
                      </button>
                    </div>
                  )}
                </div>

                <div className="p-4 bg-gray-50 border border-dashed border-gray-300 rounded-2xl space-y-2">
                  <label className="block text-slate-900 font-bold">
                    BUSINESS PERMIT PHOTO <span className="text-gray-400 font-normal">(OPTIONAL)</span>
                  </label>
                  <input
                    type="file"
                    accept="image/*"
                    onChange={(e) => handleFileUpload(e, "businessPermit")}
                    className="text-[11px] text-gray-500"
                  />
                  {businessPermitUrl && (
                    <div className="flex items-center gap-3 mt-2">
                      <img src={businessPermitUrl} alt="Business Permit Preview" className="h-20 w-20 object-cover rounded-lg border" />
                      <button
                        type="button"
                        onClick={() => setBusinessPermitUrl("")}
                        className="px-3 py-1.5 bg-red-100 hover:bg-red-200 text-red-600 rounded-xl text-xs font-bold transition-all"
                      >
                        Remove Photo
                      </button>
                    </div>
                  )}
                </div>

                <div className="p-4 bg-gray-50 border border-dashed border-gray-300 rounded-2xl space-y-2">
                  <label className="block text-slate-900 font-bold">REPRESENTATIVE VALID ID *</label>
                  <input
                    type="file"
                    accept="image/*"
                    onChange={(e) => handleFileUpload(e, "validId")}
                    className="text-[11px] text-gray-500"
                  />
                  {validIdUrl && (
                    <div className="flex items-center gap-3 mt-2">
                      <img src={validIdUrl} alt="Valid ID Preview" className="h-20 w-20 object-cover rounded-lg border" />
                      <button
                        type="button"
                        onClick={() => setValidIdUrl("")}
                        className="px-3 py-1.5 bg-red-100 hover:bg-red-200 text-red-600 rounded-xl text-xs font-bold transition-all"
                      >
                        Remove Photo
                      </button>
                    </div>
                  )}
                </div>

                <div className="p-4 bg-gray-50 border border-dashed border-gray-300 rounded-2xl space-y-2 md:col-span-2">
                  <label className="block text-slate-900 font-bold">ORGANIZATION LOGO *</label>
                  <input
                    type="file"
                    accept="image/*"
                    onChange={(e) => handleFileUpload(e, "logo")}
                    className="text-[11px] text-gray-500"
                  />
                  {logoUrl && (
                    <div className="flex items-center gap-3 mt-2">
                      <img src={logoUrl} alt="Logo Preview" className="h-20 w-20 object-cover rounded-lg border" />
                      <button
                        type="button"
                        onClick={() => setLogoUrl("")}
                        className="px-3 py-1.5 bg-red-100 hover:bg-red-200 text-red-600 rounded-xl text-xs font-bold transition-all"
                      >
                        Remove Photo
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          <label className="flex items-start gap-3 p-3.5 bg-gray-50 border border-gray-200 rounded-2xl cursor-pointer select-none">
            <input
              type="checkbox"
              required
              checked={agreedToTerms}
              onChange={(e) => setAgreedToTerms(e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded border-gray-300 text-blue-900 focus:ring-blue-500"
            />
            <span className="text-[11px] text-gray-600 leading-relaxed font-medium">
              I confirm that the information provided is accurate and agree to the{" "}
              <strong className="text-blue-900">CONNECT-Daet Terms of Service</strong> and{" "}
              <strong className="text-blue-900">Data Privacy Policy</strong> regarding the processing of my personal details and verification documents by the Municipal Tourism Office. *
            </span>
          </label>

          <Button
            type="submit"
            variant="primary"
            className="w-full h-12 mt-4 uppercase text-xs font-bold tracking-wider"
            disabled={loading}
          >
            {loading ? "Submitting Registration..." : `Register as ${roleTab === "organizer" ? "Event Organizer" : "Tourist"}`}
          </Button>
        </form>

        <p className="text-center text-xs text-gray-500 pt-2">
          Already have an account?{" "}
          <Link href="/login" className="text-blue-900 font-bold hover:underline">
            Sign In
          </Link>
        </p>
      </div>
    </div>
  );
}
// useSearchParams needs a Suspense boundary on pages that are pre-rendered.
export default function RegisterPage() {
  return (
    <Suspense fallback={null}>
      <RegisterPageForm />
    </Suspense>
  );
}
