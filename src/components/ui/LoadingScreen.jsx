"use client";

import { useEffect, useState } from "react";

// Full-page loading state. If loading takes unusually long (slow or dropped connection),
// it offers a "Try again" button instead of spinning forever.
export default function LoadingScreen({ label = "Loading...", slowAfterMs = 15000 }) {
  const [slow, setSlow] = useState(false);

  useEffect(() => {
    const id = setTimeout(() => setSlow(true), slowAfterMs);
    return () => clearTimeout(id);
  }, [slowAfterMs]);

  return (
    <div className="daet-ui min-h-[60vh] flex flex-col items-center justify-center gap-3 text-sm font-semibold text-slate-500 dark:text-slate-400">
      <div className="w-7 h-7 border-2 border-stone-300 border-t-slate-700 dark:border-slate-700 dark:border-t-slate-200 rounded-full animate-spin" />
      <span>{label}</span>
      {slow && (
        <div className="flex flex-col items-center gap-2 pt-2 text-center">
          <span className="text-xs font-medium">This is taking longer than usual. Please check your internet connection.</span>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="px-4 py-2 rounded-xl bg-stone-800 hover:bg-stone-700 text-stone-50 dark:bg-slate-200 dark:hover:bg-white dark:text-slate-900 text-xs font-bold uppercase"
          >
            Try again
          </button>
        </div>
      )}
    </div>
  );
}
