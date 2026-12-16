-- Khaga Support page notes keep their location fields while they are drafts (support-link/v1,
-- annotation location): where on the page (area, crumbs, files, route, allowlisted query, tab,
-- dialog), how to find the element, page state, recent error codes and the member's structured
-- report. Cleaned by the app (src/lib/support/annotation-location.ts); never customer content.
--
-- Additive: one nullable column on support_drafts with a bounded check (every existing row is NULL,
-- so the check validates without a rewrite), and the app role may insert it. Annotations on a
-- message keep the existing 96,000-byte check: the app fits them (fitAnnotations).
SET LOCAL lock_timeout = '5s';

ALTER TABLE support_drafts ADD COLUMN details jsonb
  CONSTRAINT support_drafts_details_check CHECK (details IS NULL OR (jsonb_typeof(details) = 'object' AND octet_length(details::text) <= 24000));

GRANT INSERT (details) ON support_drafts TO bodhinox_app;
