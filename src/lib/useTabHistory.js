"use client";

import { useEffect, useRef } from "react";

// Keeps a dashboard's open tab in the address bar (?tab=attendees) and in the browser history.
// The browser Back / Forward buttons then move between the dashboard's own tabs instead of
// leaving the dashboard, and refreshing the page reopens the same tab.
const tabInUrl = () => {
  try {
    return new URLSearchParams(window.location.search).get("tab");
  } catch (e) {
    return null;
  }
};

const urlWithTab = (tab) => {
  const params = new URLSearchParams(window.location.search);
  params.set("tab", tab);
  return `${window.location.pathname}?${params.toString()}${window.location.hash}`;
};

export function useTabHistory(activeTab, setActiveTab, validTabs) {
  // undefined: not set up yet; a tab id: waiting for the tab read from the URL to open; null: in sync
  const pendingRef = useRef(undefined);
  const validRef = useRef(validTabs);
  validRef.current = validTabs;

  const isValid = (tab) => Boolean(tab) && (!validRef.current || validRef.current.includes(tab));

  useEffect(() => {
    const fromUrl = tabInUrl();
    if (isValid(fromUrl) && fromUrl !== activeTab) {
      pendingRef.current = fromUrl;
      setActiveTab(fromUrl);
    } else {
      pendingRef.current = null;
      window.history.replaceState(null, "", urlWithTab(activeTab));
    }

    const onPopState = () => {
      const tab = tabInUrl();
      if (isValid(tab)) setActiveTab(tab);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
    // Runs once on open; later tab changes are handled below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (pendingRef.current === undefined) return;
    if (pendingRef.current) {
      if (activeTab === pendingRef.current) pendingRef.current = null;
      return;
    }
    if (!activeTab || tabInUrl() === activeTab) return;
    window.history.pushState(null, "", urlWithTab(activeTab));
  }, [activeTab]);
}
