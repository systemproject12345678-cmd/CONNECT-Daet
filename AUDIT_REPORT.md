# CONNECT-Daet — System Audit Report

**Date:** 2026-12-10
**Scope:** Next.js app (branch `booking-integrity-fixes`) and Supabase project `bztmttfqwqmbpjdnaegj` (CONNECT-Daet)
**Method:** Read-only. I made no code, data or configuration changes during this audit.

---

## A. Executive summary

The app builds and the main booking rules are now enforced in the database. However, **the database is effectively open to the public.** Several row-level security (RLS) policies use `USING (true)` for every role, including visitors who are not logged in. As a result, anyone who has the site's public key can:

- read the personal data of every user (addresses, TIN, ID photos, payment references);
- edit or delete any event;
- edit any profile, including giving themselves the `admin` role.

The public key is visible in every visitor's browser.

These are the most urgent problems. They are fixed in the database, with no UI changes. A critical Next.js security advisory also needs a version bump.

**Overall health: 4 / 10.** The features mostly work, but security is not production-ready.

---

## B. System inventory

| Area | What was inspected |
|---|---|
| Frontend | 11 pages: `/`, `/login`, `/register`, `/pending-approval`, `/programs`, `/programs/submit`, `/tourist/dashboard`, `/organizer/dashboard`, `/admin`. Also 13 UI components. |
| Server code | `POST /api/admin/delete-user` (uses the service-role key) and `POST /api/create-qrph` (PayMongo) |
| Shared logic | `src/lib/supabase.js`, `bookingRules.js`, `eventSchedule.js`, `eventHelpers.js` |
| Database | 4 tables: `profiles` (26 rows), `tourism_programs` (4), `event_registrations` (3), `interested_events`. Also 10 functions, 5 triggers, 27 RLS policies and 6 foreign keys. |
| Auth | Supabase Auth with email and password: 28 users, all email-confirmed |
| Storage | 1 bucket, `event-banners` (public), holding 181 files |
| Dependencies | `next` 16.2.2, `react` 19.2.4, `@supabase/supabase-js` 2.101.1, Tailwind 4 |
| Config | `.env.local` defines `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY`. The file is git-ignored and not committed. |
| Deployment | No Vercel project is linked to this GitHub repo in the connected Vercel account, so hosting could not be audited. |
| Background jobs | None. Event statuses are calculated from the clock in the browser. |
| Monitoring | Supabase logs only. The last 24 hours show only normal auth warnings and no database errors. |

---

## C–F. Issues, severity, root cause and fixes

### CRITICAL

**C1. Anyone can edit or delete any event**
- **Component:** `tourism_programs` RLS
- **Evidence:** The policies "Admin Full Access Programs" (ALL), "Allow update to tourism programs" and "Allow delete on tourism programs" all use `USING (true)` for role `public`. The `anon` role also has INSERT, UPDATE and DELETE grants.
- **Root cause:** Permissive policies were added during development to get the admin pages working, and they were never tightened.
- **Consequence:** A logged-out attacker can wipe or alter every event with a single API call. Because of `ON DELETE CASCADE`, deleting an event also deletes its registrations.
- **Fix:**
  - Drop the three open policies.
  - Add policies so that (a) anyone can SELECT; (b) an organizer can INSERT and UPDATE rows where `organizer_id = auth.uid()`; (c) an admin can do everything, using an admin check based on `profiles.role = 'admin'`.
- **Test:** As anon, `PATCH /rest/v1/tourism_programs?id=eq.X` should return 0 rows affected or 401. Organizer and admin flows should still work.

**C2. Anyone can make themselves an administrator**
- **Component:** `profiles` RLS
- **Evidence:** "Admin Full Access Profiles" is `ALL USING (true)` with no CHECK, so the CHECK defaults to true. "Users Insert Own Profile" is `CHECK (true)`.
- **Root cause:** Same as C1. In addition, the `role`, `status` and `is_suspended` columns can be changed by anyone, not only by admins.
- **Consequence:** Any user can set their own `role = 'admin'` and open `/admin`, or approve, suspend or delete other people's profiles.
- **Fix:**
  - Drop the open policies.
  - Users may insert or update only their own row, and a trigger blocks changes to `role`, `status`, `is_suspended` and `rejection_reason` unless the caller is an admin.
  - Admins get a separate policy.
- **Test:** A tourist account trying to update its own `role` should be rejected. Admin approve and suspend should still work.

**C3. Personal and identity data is readable by the public**
- **Component:** `profiles` and `event_registrations` RLS
- **Evidence:** Four SELECT policies on `profiles`, and one on `event_registrations`, use `USING (true)`. Tested without logging in:
  - 3 of 3 registrations are readable;
  - 3 profiles with a TIN are readable;
  - 7 profiles with a valid-ID link are readable.
  - I counted these rows only and did not download any data.
- **Exposed fields:** address, contact number, age, sex, civil status, TIN, DTI/SEC number, valid-ID image link, payment reference and payment-proof link.
- **Consequence:** A Data Privacy Act exposure, and a risk of identity theft.
- **Fix:**
  - `profiles`: each user reads their own row and admins read all. Organizers' public fields (name, organization, logo) come from a view or a limited SELECT.
  - `event_registrations`: readable by the tourist who owns it, the event's organizer, and admins.
  - The app's queries must then be checked; the admin and organizer dashboards should be unaffected.
- **Test:** Logged out, these queries should return 0 rows. A tourist sees only their own bookings, and an organizer sees only bookings for their own events.

**C4. ID photos and payment proofs are stored in a public bucket that anyone can upload to**
- **Component:** Storage bucket `event-banners`
- **Evidence:** The bucket is `public = true`. Its policies are "Public Upload Access" (INSERT, role `public`) and "Public Read Access". `register/page.js` and `eventHelpers.js` upload valid IDs, logos and payment proofs there.
- **Consequence:** Government ID images can be opened by anyone with the URL, and the URLs are already exposed through C3. Anyone can also upload unlimited files, which costs storage and can be used to host malware.
- **Fix:**
  - Create a private bucket, `private-docs`, for valid IDs and payment proofs, and serve them through signed URLs.
  - Allow uploads only for logged-in users, into their own `user_id/` folder.
  - Keep `event-banners` public, but allow uploads only for logged-in users.
  - Existing files must be migrated (181 objects).

**C5. Next.js has a critical security advisory**
- **Evidence:** `npm audit` reports `next` 16.2.2 as critical, plus high-severity advisories in `postcss`, `sharp`, `ws`, `nanoid` and `source-map-js`. In total: 7 advisories (1 critical, 5 high, 1 moderate).
- **Fix:** Upgrade `next` and `eslint-config-next` to 16.5.1 (no breaking major version), run `npm audit fix`, then rebuild.
- **Test:** `npm audit --omit=dev` reports 0 critical or high, and `next build` passes.

### HIGH

**H1. A paid booking can be self-confirmed, or made for another user**
- **Component:** `event_registrations` INSERT
- **Evidence:** The policy "Allow authenticated user registration" is `CHECK (true)` for role `public`. The app sends `registration_status: paid ? "Pending" : "Confirmed"` (`programs/page.js:890`), so the status is chosen by the browser.
- **Root cause:** The database trusts values the client sends.
- **Consequence:** A direct API call can create a `Confirmed` booking for a paid event without paying, or a booking under someone else's `user_id`.
- **Fix:** In the existing `daet_registration_before_insert` trigger:
  - force `user_id = auth.uid()` (when the caller is not the service role);
  - force `registration_status = 'Pending'` for paid events;
  - clear the refund and attendance fields.

  Also limit the policy to the `authenticated` role.

**H2. Suspending an account has no effect**
- **Evidence:** `is_suspended` is written only in `admin/page.js:753`. The login page and the dashboards never read it.
- **Consequence:** Suspended users keep full access.
- **Fix:**
  - On login, and in each dashboard's session check, sign out and show a message when `is_suspended` is true.
  - In the database, block inserts and updates by suspended users, using the H1 trigger.

**H3. All access control happens in the browser**
- **Evidence:** There is no `middleware`/`proxy` file. Each page checks the role in `useEffect` after it loads (for example `admin/page.js:451-495`, `organizer/dashboard/page.js:669-684`).
- **Consequence:** Page protection is cosmetic. Real protection depends entirely on RLS, which is broken (C1–C3).
- **Fix:** Fixing RLS is the actual protection. Optionally, add server-side redirects later.

**H4. The admin "delete account" fallback deletes directly from the browser**
- **Evidence:** If `/api/admin/delete-user` returns 404, `admin/page.js:798-812` deletes rows using the public key.
- **Consequence:** It only works because of C1/C2, and it leaves the login account behind.
- **Fix:** Remove the fallback and show an error instead.

### MEDIUM

**M1. `/api/create-qrph` is broken and open to anyone**
- It needs `PAYMONGO_SECRET_KEY`, which is not set in `.env.local`.
- Nothing in the app calls it.
- It has no login check and no amount validation: `amount` can be NaN or negative.
- **Fix:** Delete it if it's unused. Otherwise, add a login check and work out the amount on the server from the event.

**M2. Leaked-password protection is turned off**
- Reported by the Supabase advisor.
- **Fix:** Supabase Dashboard → Auth → Password security → turn on leaked-password protection.

**M3. Duplicate and overlapping RLS policies**
- `profiles` has 4 SELECT, 4 UPDATE and 3 INSERT policies, and the advisor counts 37 "multiple permissive policies" warnings.
- 13 policies call `auth.uid()` once per row.
- **Fix:** Clean these up as part of the C1–C3 rewrite, using `(select auth.uid())` in the new policies.

**M4. Very large page files**

| File | Lines |
|---|---|
| organizer dashboard | 3,921 |
| admin | 3,071 |
| tourist dashboard | 2,684 |
| programs | 2,276 |

- **Consequence:** Hard to maintain; one edit can break unrelated features.
- **Fix:** Over time, move sections into components, as is already done in `components/ui`.

**M5. No automated tests**
- There are no tests or test scripts at all.
- **Fix:** Start with unit tests for `bookingRules.js` and `eventSchedule.js`.

### LOW

| # | Issue | Evidence | Fix |
|---|---|---|---|
| L1 | Debug logs print the Supabase URL and public key in every browser console | `lib/supabase.js:7-8` | Remove the two `console.log` lines |
| L2 | `is_admin()` checks `role = 'Admin'`, but the data uses `admin`, so it always returns false | function definition | Fix the case and reuse it in the new policies |
| L3 | The admin email is hard-coded in 4 files, 1 policy and 1 function | grep for `admin.daet@gmail.com` | Rely on `profiles.role` only |
| L4 | 2 auth users have no profile row | SQL check | They see the "pending" page forever; review them in the admin page or delete them |
| L5 | 3 foreign keys have no index | performance advisor | Add indexes on `event_registrations(user_id)`, `interested_events(event_id)` and `tourism_programs(organizer_id)` |
| L6 | The new migration's helper `daet_holds_slot` has no fixed `search_path`, and the trigger functions are executable through RPC | security advisor | Add `set search_path`. Trigger functions can't run outside a trigger, but revoking EXECUTE clears the warning |
| L7 | 24 plain `<img>` tags | lint | Switch to `next/image` for automatic resizing |
| L8 | Lint reports 45 problems: 17 errors (unescaped quotes in text), 28 warnings | `npx eslint src` | Cosmetic; fix in bulk |

### INFORMATIONAL
- Backups: daily backups depend on the Supabase plan, which I couldn't see from here. Check Dashboard → Database → Backups.
- Event 49 (2 Dec) is still stored as "Approved". That's expected, because the app works out "Completed" from the clock.
- Two events (57 and 58) were rescheduled to today. Their tourists will see the "Continue / Refund" choice.

---

## G. Testing results

| Test | Result |
|---|---|
| `next build` (earlier this session) | Passed |
| ESLint, whole `src` | 45 problems; none were added by the recent fixes |
| `npm audit --omit=dev` | 7 advisories (1 critical) |
| Supabase security and performance advisors | Run; findings listed above |
| Data read without logging in (counts only) | Confirmed exposed (C3) |
| Data integrity checks | No duplicate bookings or emails; no orphaned profiles; 2 users without a profile |
| Booking-integrity migration (local Postgres copy) | 29 of 30 passed; the 1 "failure" was the correct behaviour |
| Last 24 hours of database and auth logs | No database errors |

**Not tested:**
- Write attacks against production. I deliberately did not try them; C1 and C2 are shown by the policy definitions rather than by exploiting them.
- Logged-in walkthroughs of the tourist, organizer and admin dashboards, because there are no test accounts.
- Load and performance testing.
- The deployed site, because it isn't linked in Vercel.

## H. Outstanding issues
Everything above is still open. Nothing has been fixed yet.

## I. Health by area

| Area | Rating | Note |
|---|---|---|
| Security | 2/10 | C1–C4 |
| Database integrity | 7/10 | Constraints and triggers are in place, but policies are open |
| Functionality | 7/10 | Builds; suspension doesn't work; the payment API is dead |
| Performance | 7/10 | Small dataset; minor index and image work |
| Code quality | 5/10 | Very large files, no tests |
| Deployment / ops | ?/10 | Not visible |
| **Overall** | **4/10** | Fix C1–C5 and H1–H2 before real users |

## Recommended fix order
1. One database migration for C1, C2, C3, H1 and L2: rewrite the RLS policies and add the profile-protection trigger. Then test every dashboard.
2. Storage split (C4).
3. `next` upgrade (C5).
4. Suspension check (H2) and removal of the browser-side delete fallback (H4).
5. The remaining medium and low items.
