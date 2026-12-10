"use client";

import { useEffect, useSyncExternalStore } from "react";

const THEME_KEY = "connect_daet_theme";
const THEME_EVENT = "connect-daet-theme";

// The saved theme lives in localStorage; every toggle on the page follows it.
const subscribe = (onChange) => {
  window.addEventListener(THEME_EVENT, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(THEME_EVENT, onChange);
    window.removeEventListener("storage", onChange);
  };
};
const readDarkMode = () => {
  try {
    return window.localStorage.getItem(THEME_KEY) === "dark";
  } catch (e) {
    return false;
  }
};

export default function ThemeToggle({ className = "" }) {
  const darkMode = useSyncExternalStore(subscribe, readDarkMode, () => false);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", darkMode);
  }, [darkMode]);

  const handleToggle = () => {
    try {
      window.localStorage.setItem(THEME_KEY, darkMode ? "light" : "dark");
    } catch (e) {}
    window.dispatchEvent(new Event(THEME_EVENT));
  };

  return (
    <button
      type="button"
      onClick={handleToggle}
      aria-label="Toggle dark mode"
      className={`inline-flex items-center justify-between gap-2.5 px-3.5 py-2 rounded-xl text-xs font-semibold border transition-colors bg-stone-100 hover:bg-stone-200 text-slate-700 border-stone-200 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 dark:border-slate-700 ${className}`}
    >
      <span>{darkMode ? "Light Mode" : "Dark Mode"}</span>
      <span className="text-sm leading-none">{darkMode ? "☀️" : "🌙"}</span>
    </button>
  );
}
