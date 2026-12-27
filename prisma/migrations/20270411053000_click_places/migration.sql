-- Backlog 313 a: with which kind of device and in which country people first opened a campaign's tracked link. Nothing writes this
-- table unless CLICK_DETAILS_ENABLED is "true".
--
-- Numbers only: people per campaign, version, device and country. No recipient, no contact, no address, no browser text and on
-- purpose no time. No person is stored, so erasing a contact needs nothing here; the numbers of a campaign with very few taps can
-- still point to one person. So no member reads them: the app role gets no policy and no grant.
--   variant_id  the A/B version; empty for a campaign without a test
--   country     two letters; empty when no network in front of the app names it
-- Backlog 313 b shows them through the server only, added up, with fewer than 5 people in "Other" (foldSmallGroups in
-- src/lib/broadcasts/click-places.ts). Only the worker role reads and writes. The keys to the campaign and its versions come in the next two files.
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270411053000_click_places, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE broadcast_click_places (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  broadcast_id uuid NOT NULL,
  variant_id uuid,
  device text NOT NULL CONSTRAINT broadcast_click_places_device_check CHECK (device IN ('mobile','tablet','desktop','other')),
  country text CONSTRAINT broadcast_click_places_country_check CHECK (country ~ '^[A-Z]{2}$'),
  people integer NOT NULL DEFAULT 1 CONSTRAINT broadcast_click_places_people_check CHECK (people > 0),
  CONSTRAINT broadcast_click_places_key UNIQUE NULLS NOT DISTINCT (account_id, broadcast_id, variant_id, device, country)
);

ALTER TABLE broadcast_click_places ENABLE ROW LEVEL SECURITY;
ALTER TABLE broadcast_click_places FORCE ROW LEVEL SECURITY;
REVOKE ALL ON broadcast_click_places FROM PUBLIC;
CREATE POLICY worker_write ON broadcast_click_places FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT, INSERT, UPDATE ON broadcast_click_places TO bodhinox_worker;

COMMIT;
