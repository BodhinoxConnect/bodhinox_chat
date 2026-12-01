-- Platform console: internal team (platform staff) with roles.
--
-- platform_staff: people other than the PLATFORM_ADMIN_EMAILS owners who may use
--   the console, each with one role: super_admin, billing or support (what each
--   role may do is enforced by the application, src/lib/platform/permissions.ts).
--   An email is unique among active rows (case-insensitive); a removed row keeps
--   removed_at and a later re-add is a new row. FORCE RLS with only the owner
--   policy and no grants to app/auth/worker/platform: read and written only
--   through the crm_platform_staff_* definers below, granted to bodhinox_platform.
--   The env owners are never stored here, so they cannot be edited or removed
--   from the console and the owner cannot be locked out.
--
-- crm_platform_staff_role(email): the active role for a verified sign-in email,
--   or NULL (the console gate; src/lib/platform/auth.ts).
-- crm_platform_staff_list(owner_emails): active staff plus the given env owners
--   (id NULL), with whether a user with that email exists and has a verified
--   two-step factor. Emails, roles and dates only.
-- crm_platform_staff_add / _set_role / _remove: reason 3..500 characters, each
--   change audited through crm_platform_audit ('staff.added',
--   'staff.role_changed', 'staff.removed'; target_ref = staff id, detail
--   email/role). Raise (as the message, ERRCODE 22023): reason_required,
--   invalid_staff_email, invalid_staff_role, staff_exists (email already
--   active), unknown_staff (no active row), staff_self (an admin cannot change
--   or remove their own row). Serialised by one advisory lock.
-- Additive.
SET LOCAL lock_timeout = '5s';

CREATE TABLE platform_staff (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL CHECK (char_length(email) BETWEEN 3 AND 254 AND email LIKE '%@%' AND email = lower(btrim(email))),
  role text NOT NULL CHECK (role IN ('super_admin','billing','support')),
  added_by_email text NOT NULL CHECK (char_length(added_by_email) BETWEEN 3 AND 254 AND added_by_email LIKE '%@%'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz
);
CREATE UNIQUE INDEX platform_staff_active_email_key ON platform_staff (lower(email)) WHERE removed_at IS NULL;
ALTER TABLE platform_staff ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_staff FORCE ROW LEVEL SECURITY;
REVOKE ALL ON platform_staff FROM PUBLIC;
DO $$ BEGIN
  EXECUTE format('CREATE POLICY platform_staff_owner ON platform_staff FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;

-- ---------------------------------------------------------------------------
CREATE FUNCTION crm_platform_staff_role(p_email text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT s.role FROM platform_staff s WHERE s.removed_at IS NULL AND lower(s.email) = lower(btrim(p_email))
$$;
REVOKE ALL ON FUNCTION crm_platform_staff_role(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_staff_role(text) TO bodhinox_platform;

-- ---------------------------------------------------------------------------
CREATE FUNCTION crm_platform_staff_list(p_owner_emails text[])
RETURNS TABLE(id uuid, email text, role text, owner boolean, added_by_email text, created_at timestamptz, has_account boolean, has_mfa boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  WITH people AS (
    SELECT NULL::uuid AS id, o.email, 'super_admin'::text AS role, true AS owner, NULL::text AS added_by_email,
      NULL::timestamptz AS created_at, 0 AS sort
    FROM (SELECT DISTINCT lower(btrim(e)) AS email FROM unnest(COALESCE(p_owner_emails, '{}'::text[])) e WHERE btrim(e) <> '') o
    UNION ALL
    SELECT s.id, s.email, s.role, false, s.added_by_email, s.created_at, 1
    FROM platform_staff s
    WHERE s.removed_at IS NULL AND lower(s.email) <> ALL (SELECT lower(btrim(e)) FROM unnest(COALESCE(p_owner_emails, '{}'::text[])) e))
  SELECT p.id, p.email, p.role, p.owner, p.added_by_email, p.created_at, u.id IS NOT NULL,
    COALESCE((SELECT bool_or(f.verified_at IS NOT NULL) FROM auth_mfa_factors f WHERE f.user_id = u.id), false)
  FROM people p
  LEFT JOIN auth_users u ON lower(u.email) = p.email AND u.email_verified_at IS NOT NULL
  ORDER BY p.sort, p.created_at, p.email
$$;
REVOKE ALL ON FUNCTION crm_platform_staff_list(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_staff_list(text[]) TO bodhinox_platform;

-- ---------------------------------------------------------------------------
CREATE FUNCTION crm_platform_staff_add(p_admin_email text, p_email text, p_role text, p_reason text) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_reason text := btrim(p_reason); v_email text := lower(btrim(p_email)); v_actor text := lower(btrim(p_admin_email)); result uuid;
BEGIN
  IF v_reason IS NULL OR char_length(v_reason) < 3 OR char_length(v_reason) > 500 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  IF v_actor IS NULL OR v_actor NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  IF v_email IS NULL OR char_length(v_email) > 254 OR v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
    RAISE EXCEPTION 'invalid_staff_email' USING ERRCODE = '22023';
  END IF;
  IF p_role IS NULL OR p_role NOT IN ('super_admin','billing','support') THEN RAISE EXCEPTION 'invalid_staff_role' USING ERRCODE = '22023'; END IF;
  IF v_email = v_actor THEN RAISE EXCEPTION 'staff_self' USING ERRCODE = '22023'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('platform_staff'));
  IF EXISTS (SELECT 1 FROM platform_staff s WHERE s.removed_at IS NULL AND lower(s.email) = v_email) THEN
    RAISE EXCEPTION 'staff_exists' USING ERRCODE = '22023';
  END IF;
  INSERT INTO platform_staff(email, role, added_by_email) VALUES (v_email, p_role, v_actor) RETURNING id INTO result;
  PERFORM crm_platform_audit(v_actor, 'staff.added', NULL, result::text, v_reason, jsonb_build_object('email', v_email, 'role', p_role));
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION crm_platform_staff_add(text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_staff_add(text, text, text, text) TO bodhinox_platform;

-- ---------------------------------------------------------------------------
-- Returns false when the role is already the requested one (nothing written).
CREATE FUNCTION crm_platform_staff_set_role(p_admin_email text, p_id uuid, p_role text, p_reason text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_reason text := btrim(p_reason); v_actor text := lower(btrim(p_admin_email)); cur platform_staff%ROWTYPE;
BEGIN
  IF v_reason IS NULL OR char_length(v_reason) < 3 OR char_length(v_reason) > 500 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  IF v_actor IS NULL OR v_actor NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  IF p_role IS NULL OR p_role NOT IN ('super_admin','billing','support') THEN RAISE EXCEPTION 'invalid_staff_role' USING ERRCODE = '22023'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('platform_staff'));
  SELECT * INTO cur FROM platform_staff s WHERE s.id = p_id AND s.removed_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown_staff' USING ERRCODE = '22023'; END IF;
  IF lower(cur.email) = v_actor THEN RAISE EXCEPTION 'staff_self' USING ERRCODE = '22023'; END IF;
  IF cur.role = p_role THEN RETURN false; END IF;
  UPDATE platform_staff s SET role = p_role, updated_at = now() WHERE s.id = p_id;
  PERFORM crm_platform_audit(v_actor, 'staff.role_changed', NULL, p_id::text, v_reason,
    jsonb_build_object('email', cur.email, 'before', cur.role, 'after', p_role));
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION crm_platform_staff_set_role(text, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_staff_set_role(text, uuid, text, text) TO bodhinox_platform;

-- ---------------------------------------------------------------------------
CREATE FUNCTION crm_platform_staff_remove(p_admin_email text, p_id uuid, p_reason text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_reason text := btrim(p_reason); v_actor text := lower(btrim(p_admin_email)); cur platform_staff%ROWTYPE;
BEGIN
  IF v_reason IS NULL OR char_length(v_reason) < 3 OR char_length(v_reason) > 500 THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  IF v_actor IS NULL OR v_actor NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('platform_staff'));
  SELECT * INTO cur FROM platform_staff s WHERE s.id = p_id AND s.removed_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown_staff' USING ERRCODE = '22023'; END IF;
  IF lower(cur.email) = v_actor THEN RAISE EXCEPTION 'staff_self' USING ERRCODE = '22023'; END IF;
  UPDATE platform_staff s SET removed_at = now(), updated_at = now() WHERE s.id = p_id;
  PERFORM crm_platform_audit(v_actor, 'staff.removed', NULL, p_id::text, v_reason, jsonb_build_object('email', cur.email, 'role', cur.role));
END $$;
REVOKE ALL ON FUNCTION crm_platform_staff_remove(text, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_staff_remove(text, uuid, text) TO bodhinox_platform;
