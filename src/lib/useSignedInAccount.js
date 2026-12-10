"use client";

import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/lib/supabase";

// Where a signed-in account belongs, based on its profile.
export function dashboardPathFor(profile) {
  const role = String(profile?.role || "").toLowerCase();
  if (role === "admin") return "/admin";
  if (profile?.status && profile.status !== "Approved") return "/pending-approval";
  if (role === "organizer") return "/organizer/dashboard";
  return "/tourist/dashboard";
}

// The account this browser is signed in to (Supabase keeps the sign-in until the user signs out),
// or null. Updates when the user signs in or out in this or another tab.
export function useSignedInAccount() {
  const [account, setAccount] = useState(null);
  const [checked, setChecked] = useState(false);

  useEffect(() => {
    let active = true;

    const load = async (session) => {
      if (!session?.user) {
        if (active) {
          setAccount(null);
          setChecked(true);
        }
        return;
      }
      const { data: profile } = await supabase
        .from("profiles")
        .select("role, status, full_name, organization")
        .eq("id", session.user.id)
        .maybeSingle();
      if (!active) return;
      setAccount({
        email: session.user.email || "",
        name: profile?.organization || profile?.full_name || session.user.email || "",
        home: dashboardPathFor(profile),
      });
      setChecked(true);
    };

    supabase.auth.getSession().then(({ data: { session } }) => load(session));
    const { data: sub } = supabase.auth.onAuthStateChange((_event, session) => {
      // Never call Supabase inside this callback (it can deadlock); run it right after.
      setTimeout(() => load(session), 0);
    });
    return () => {
      active = false;
      sub?.subscription?.unsubscribe();
    };
  }, []);

  const signOut = useCallback(async () => {
    await supabase.auth.signOut();
    setAccount(null);
  }, []);

  return { account, checked, signOut };
}
