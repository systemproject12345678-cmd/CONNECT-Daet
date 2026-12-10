-- =====================================================================================
-- CONNECT-Daet: private storage for payment proofs
--
-- Payment receipts were uploaded to the public "event-banners" bucket, where anyone with the
-- link could open them, and anyone (even without logging in) could upload files there.
--
-- After this migration:
--   private-docs   - private bucket. Files live under "<user id>/...". The uploader, the
--                    organizer of the event the receipt belongs to, and admins can open them,
--                    always through short-lived signed links. The app stores the reference
--                    "storage://private-docs/<path>" instead of a public URL.
--   event-banners  - still public to view (banners, event photos, proposals), but only
--                    signed-in users can upload.
-- Safe to run again.
-- =====================================================================================

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('private-docs', 'private-docs', false, 10485760,
        array['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'application/pdf'])
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- Public bucket: viewing stays open, uploading needs an account.
drop policy if exists "Public Upload Access" on storage.objects;
drop policy if exists event_banners_upload_signed_in on storage.objects;
create policy event_banners_upload_signed_in on storage.objects
  for insert to authenticated
  with check (bucket_id = 'event-banners');

-- Private bucket: upload only into your own folder.
drop policy if exists private_docs_upload_own on storage.objects;
create policy private_docs_upload_own on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'private-docs'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

-- Private bucket: who may open a file.
drop policy if exists private_docs_read on storage.objects;
create policy private_docs_read on storage.objects
  for select to authenticated
  using (
    bucket_id = 'private-docs'
    and (
      (storage.foldername(name))[1] = (select auth.uid())::text
      or (select public.is_admin())
      or exists (
        select 1
          from public.event_registrations r
          join public.tourism_programs tp on tp.id = r.event_id
         where tp.organizer_id = (select auth.uid())
           and r.payment_proof_url = 'storage://private-docs/' || storage.objects.name
      )
    )
  );
