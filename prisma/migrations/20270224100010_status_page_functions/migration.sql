-- v1.4-n: the only ways in and out of the status page tables (20270224100000_status_page_tables).
--   bodhinox_platform (console, super admins): crm_platform_status_*. Every write locks the incident, checks the version the
--     admin saw (so a double click cannot post or email twice) and adds one platform_audit_log row: reason = the incident
--     title, detail = ids and flags. Counts of subscribers only, never an address.
--   bodhinox_app (public page, anonymous routes): status_public, status_health_hint, status_subscribe, status_confirm,
--     status_unsubscribe. None of them says whether an address is known.
-- Refusals: stale_version, unknown_incident, invalid_incident, incident_not_draft, incident_not_open.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------- internal helpers (no grant)
CREATE FUNCTION crm_status_impact_rank(p_impact text) RETURNS integer
LANGUAGE sql IMMUTABLE SET search_path=public,pg_temp AS $$
  SELECT CASE p_impact WHEN 'degraded' THEN 1 WHEN 'partial_outage' THEN 2 WHEN 'major_outage' THEN 3 ELSE 0 END
$$;
REVOKE ALL ON FUNCTION crm_status_impact_rank(text) FROM PUBLIC;

-- One incident as the console shows it.
CREATE FUNCTION crm_status_incident_json(i status_incidents) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=public,pg_temp AS $$
  SELECT jsonb_build_object('id', i.id, 'title', i.title, 'components', to_jsonb(i.components), 'impact', i.impact, 'phase', i.phase,
    'started_at', i.started_at, 'published_at', i.published_at, 'resolved_at', i.resolved_at, 'version', i.version,
    'created_by_email', i.created_by_email, 'updates', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', u.id, 'phase', u.phase, 'impact', u.impact, 'body', u.body, 'notify', u.notify,
        'created_by_email', u.created_by_email, 'created_at', u.created_at, 'emails', (
          SELECT jsonb_build_object(
            'queued', count(*) FILTER (WHERE d.status = 'queued' OR (d.status = 'sending' AND d.updated_at >= now() - interval '10 minutes')),
            'sent', count(*) FILTER (WHERE d.status = 'sent'),
            'unclear', count(*) FILTER (WHERE d.status = 'unclear' OR (d.status = 'sending' AND d.updated_at < now() - interval '10 minutes')),
            'failed', count(*) FILTER (WHERE d.status = 'failed'),
            'skipped', count(*) FILTER (WHERE d.status = 'skipped'))
          FROM status_deliveries d WHERE d.update_id = u.id)) ORDER BY u.created_at DESC, u.id DESC)
      FROM status_incident_updates u WHERE u.incident_id = i.id), '[]'::jsonb))
$$;
REVOKE ALL ON FUNCTION crm_status_incident_json(status_incidents) FROM PUBLIC;

-- The emails of one update: a row per confirmed subscriber and one job, in the caller's transaction.
CREATE FUNCTION crm_status_queue_emails(p_update uuid) RETURNS integer
LANGUAGE plpgsql VOLATILE SET search_path=public,pg_temp AS $$
DECLARE n integer;
BEGIN
  INSERT INTO status_deliveries(update_id, subscriber_id)
    SELECT p_update, s.id FROM status_subscribers s WHERE s.confirmed_at IS NOT NULL
    ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN
    INSERT INTO jobs(type, tenant_id, payload, dedupe_key, run_at, max_attempts)
      VALUES ('status.notify', NULL, jsonb_build_object('updateId', p_update), 'status-notify:' || p_update::text, now(), 8)
      ON CONFLICT (dedupe_key) DO NOTHING;
  END IF;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION crm_status_queue_emails(uuid) FROM PUBLIC;

-- The incident, locked, at the version the admin saw.
CREATE FUNCTION crm_status_incident_lock(p_id uuid, p_version integer) RETURNS status_incidents
LANGUAGE plpgsql VOLATILE SET search_path=public,pg_temp AS $$
DECLARE rec status_incidents%ROWTYPE;
BEGIN
  SELECT * INTO rec FROM status_incidents i WHERE i.id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown_incident' USING ERRCODE = '22023'; END IF;
  IF p_version IS DISTINCT FROM rec.version THEN RAISE EXCEPTION 'stale_version' USING ERRCODE = '22023'; END IF;
  RETURN rec;
END $$;
REVOKE ALL ON FUNCTION crm_status_incident_lock(uuid, integer) FROM PUBLIC;

-- ---------------------------------------------------------------- console
CREATE FUNCTION crm_platform_status_incidents(p_limit integer) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT jsonb_build_object(
    'incidents', COALESCE((SELECT jsonb_agg(crm_status_incident_json(x) ORDER BY x.created_at DESC, x.id DESC)
      FROM (SELECT * FROM status_incidents i ORDER BY i.created_at DESC, i.id DESC LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 100)) x), '[]'::jsonb),
    'subscriber_count', (SELECT count(*) FROM status_subscribers s WHERE s.confirmed_at IS NOT NULL))
$$;
REVOKE ALL ON FUNCTION crm_platform_status_incidents(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_status_incidents(integer) TO bodhinox_platform;

-- p_id NULL: a new draft with its first update. Otherwise the draft's fields and that update are replaced.
CREATE FUNCTION crm_platform_status_incident_save(p_admin_email text, p_id uuid, p_version integer, p_title text, p_components text[],
  p_impact text, p_started_at timestamptz, p_body text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE email text := lower(trim(p_admin_email)); rec status_incidents%ROWTYPE; parts text[];
  starts timestamptz := COALESCE(p_started_at, now());
BEGIN
  IF email IS NULL OR email NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  -- Five minutes of slack for an admin's clock that runs ahead.
  IF starts < now() - interval '7 days' OR starts > now() + interval '5 minutes' THEN RAISE EXCEPTION 'invalid_incident' USING ERRCODE = '22023'; END IF;
  starts := LEAST(starts, now());
  SELECT array_agg(DISTINCT x ORDER BY x) INTO parts FROM unnest(p_components) AS x;
  IF p_id IS NOT NULL THEN
    rec := crm_status_incident_lock(p_id, p_version);
    IF rec.published_at IS NOT NULL THEN RAISE EXCEPTION 'incident_not_draft' USING ERRCODE = '22023'; END IF;
  END IF;
  BEGIN
    IF p_id IS NULL THEN
      INSERT INTO status_incidents(title, components, impact, phase, started_at, created_by_email)
        VALUES (trim(p_title), parts, p_impact, 'investigating', starts, email) RETURNING * INTO rec;
      INSERT INTO status_incident_updates(incident_id, phase, impact, components, body, created_by_email)
        VALUES (rec.id, 'investigating', p_impact, parts, trim(p_body), email);
    ELSE
      UPDATE status_incidents SET title = trim(p_title), components = parts, impact = p_impact, started_at = starts,
        version = version + 1, updated_at = now() WHERE id = p_id RETURNING * INTO rec;
      UPDATE status_incident_updates SET impact = p_impact, components = parts, body = trim(p_body), created_by_email = email WHERE incident_id = p_id;
    END IF;
  EXCEPTION WHEN check_violation OR not_null_violation THEN
    RAISE EXCEPTION 'invalid_incident' USING ERRCODE = '22023';
  END;
  INSERT INTO platform_audit_log(admin_email, action, target_ref, reason, detail)
    VALUES (email, CASE WHEN p_id IS NULL THEN 'status_incident.drafted' ELSE 'status_incident.edited' END, rec.id::text, rec.title,
      jsonb_build_object('incident_id', rec.id, 'components', to_jsonb(rec.components), 'impact', rec.impact));
  RETURN crm_status_incident_json(rec);
END $$;
REVOKE ALL ON FUNCTION crm_platform_status_incident_save(text, uuid, integer, text, text[], text, timestamptz, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_status_incident_save(text, uuid, integer, text, text[], text, timestamptz, text) TO bodhinox_platform;

CREATE FUNCTION crm_platform_status_incident_publish(p_admin_email text, p_id uuid, p_version integer, p_notify boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE email text := lower(trim(p_admin_email)); rec status_incidents%ROWTYPE; v_update uuid; n integer := 0;
BEGIN
  IF email IS NULL OR email NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  rec := crm_status_incident_lock(p_id, p_version);
  IF rec.published_at IS NOT NULL THEN RAISE EXCEPTION 'incident_not_draft' USING ERRCODE = '22023'; END IF;
  UPDATE status_incidents SET published_at = now(), version = version + 1, updated_at = now() WHERE id = p_id RETURNING * INTO rec;
  UPDATE status_incident_updates SET created_at = now(), notify = COALESCE(p_notify, false) WHERE incident_id = p_id RETURNING id INTO v_update;
  IF p_notify THEN n := crm_status_queue_emails(v_update); END IF;
  INSERT INTO platform_audit_log(admin_email, action, target_ref, reason, detail)
    VALUES (email, 'status_incident.published', rec.id::text, rec.title, jsonb_build_object('incident_id', rec.id, 'update_id', v_update,
      'impact', rec.impact, 'notify', COALESCE(p_notify, false), 'emails', n));
  RETURN crm_status_incident_json(rec);
END $$;
REVOKE ALL ON FUNCTION crm_platform_status_incident_publish(text, uuid, integer, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_status_incident_publish(text, uuid, integer, boolean) TO bodhinox_platform;

-- One more update on a published incident that is not resolved yet. Phase 'resolved' closes it.
CREATE FUNCTION crm_platform_status_incident_post(p_admin_email text, p_id uuid, p_version integer, p_phase text, p_impact text,
  p_components text[], p_body text, p_notify boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE email text := lower(trim(p_admin_email)); rec status_incidents%ROWTYPE; v_update uuid; n integer := 0; parts text[];
BEGIN
  IF email IS NULL OR email NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  rec := crm_status_incident_lock(p_id, p_version);
  IF rec.published_at IS NULL OR rec.resolved_at IS NOT NULL THEN RAISE EXCEPTION 'incident_not_open' USING ERRCODE = '22023'; END IF;
  SELECT array_agg(DISTINCT x ORDER BY x) INTO parts FROM unnest(p_components) AS x;
  BEGIN
    UPDATE status_incidents SET phase = p_phase, impact = p_impact, components = parts,
      resolved_at = CASE WHEN p_phase = 'resolved' THEN now() END, version = version + 1, updated_at = now()
      WHERE id = p_id RETURNING * INTO rec;
    -- clock_timestamp: two updates of one transaction (tests) still have an order.
    INSERT INTO status_incident_updates(incident_id, phase, impact, components, body, notify, created_by_email, created_at)
      VALUES (p_id, p_phase, p_impact, parts, trim(p_body), COALESCE(p_notify, false), email, clock_timestamp()) RETURNING id INTO v_update;
  EXCEPTION WHEN check_violation OR not_null_violation THEN
    RAISE EXCEPTION 'invalid_incident' USING ERRCODE = '22023';
  END;
  IF p_notify THEN n := crm_status_queue_emails(v_update); END IF;
  INSERT INTO platform_audit_log(admin_email, action, target_ref, reason, detail)
    VALUES (email, 'status_incident.updated', rec.id::text, rec.title, jsonb_build_object('incident_id', rec.id, 'update_id', v_update,
      'phase', rec.phase, 'impact', rec.impact, 'components', to_jsonb(rec.components), 'notify', COALESCE(p_notify, false), 'emails', n));
  RETURN crm_status_incident_json(rec);
END $$;
REVOKE ALL ON FUNCTION crm_platform_status_incident_post(text, uuid, integer, text, text, text[], text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_status_incident_post(text, uuid, integer, text, text, text[], text, boolean) TO bodhinox_platform;

CREATE FUNCTION crm_platform_status_incident_discard(p_admin_email text, p_id uuid, p_version integer) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE email text := lower(trim(p_admin_email)); rec status_incidents%ROWTYPE;
BEGIN
  IF email IS NULL OR email NOT LIKE '%@%' THEN RAISE EXCEPTION 'admin email is required'; END IF;
  rec := crm_status_incident_lock(p_id, p_version);
  IF rec.published_at IS NOT NULL THEN RAISE EXCEPTION 'incident_not_draft' USING ERRCODE = '22023'; END IF;
  DELETE FROM status_incidents WHERE id = p_id;
  INSERT INTO platform_audit_log(admin_email, action, target_ref, reason, detail)
    VALUES (email, 'status_incident.discarded', rec.id::text, rec.title, jsonb_build_object('incident_id', rec.id));
END $$;
REVOKE ALL ON FUNCTION crm_platform_status_incident_discard(text, uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_status_incident_discard(text, uuid, integer) TO bodhinox_platform;

-- ---------------------------------------------------------------- public
-- Published incidents, unresolved or resolved within 90 days; open ones first so the limit never hides one.
CREATE FUNCTION status_public() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', i.id, 'title', i.title, 'components', to_jsonb(i.components), 'impact', i.impact,
      'worst_impact', (SELECT u.impact FROM status_incident_updates u WHERE u.incident_id = i.id ORDER BY crm_status_impact_rank(u.impact) DESC LIMIT 1),
      'phase', i.phase, 'started_at', i.started_at, 'resolved_at', i.resolved_at,
      'updates', (SELECT jsonb_agg(jsonb_build_object('id', u.id, 'phase', u.phase, 'impact', u.impact,
        'components', to_jsonb(u.components), 'body', u.body, 'created_at', u.created_at) ORDER BY u.created_at DESC, u.id DESC)
        FROM status_incident_updates u WHERE u.incident_id = i.id)) ORDER BY i.started_at DESC, i.id DESC), '[]'::jsonb)
  FROM (SELECT * FROM status_incidents x WHERE x.published_at IS NOT NULL
      AND (x.resolved_at IS NULL OR x.resolved_at > now() - interval '90 days')
    ORDER BY (x.resolved_at IS NULL) DESC, x.started_at DESC, x.id DESC LIMIT 100) i
$$;
REVOKE ALL ON FUNCTION status_public() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION status_public() TO bodhinox_app;

-- True when background work is clearly behind: no worker for five minutes, or a job 15 minutes late. One boolean, no figures.
CREATE FUNCTION status_health_hint() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT COALESCE(h.last_beat_age_s > 300, true) OR COALESCE(h.oldest_due_age_s > 900, false) FROM crm_ops_health() h
$$;
REVOKE ALL ON FUNCTION status_health_hint() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION status_health_hint() TO bodhinox_app;

-- Returns nothing on purpose: the caller cannot tell a new, a waiting and a confirmed address apart.
CREATE FUNCTION status_subscribe(p_email text, p_locale text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_id uuid; v_at timestamptz;
BEGIN
  INSERT INTO status_subscribers AS s (email, locale) VALUES (lower(trim(p_email)), p_locale)
    ON CONFLICT (email) DO UPDATE SET confirm_requested_at = now(), locale = EXCLUDED.locale
      WHERE s.confirmed_at IS NULL AND s.confirm_requested_at < now() - interval '10 minutes'
    RETURNING s.id, s.confirm_requested_at INTO v_id, v_at;
  IF v_id IS NULL THEN RETURN; END IF;
  INSERT INTO jobs(type, tenant_id, payload, dedupe_key, run_at, max_attempts)
    VALUES ('status.confirm_email', NULL, jsonb_build_object('subscriberId', v_id),
      'status-confirm:' || v_id::text || ':' || floor(extract(epoch FROM v_at))::bigint::text, now(), 5)
    ON CONFLICT (dedupe_key) DO NOTHING;
END $$;
REVOKE ALL ON FUNCTION status_subscribe(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION status_subscribe(text, text) TO bodhinox_app;

CREATE FUNCTION status_confirm(p_id uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
BEGIN
  UPDATE status_subscribers SET confirmed_at = COALESCE(confirmed_at, now()) WHERE id = p_id;
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION status_confirm(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION status_confirm(uuid) TO bodhinox_app;

CREATE FUNCTION status_unsubscribe(p_id uuid) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  DELETE FROM status_subscribers WHERE id = p_id
$$;
REVOKE ALL ON FUNCTION status_unsubscribe(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION status_unsubscribe(uuid) TO bodhinox_app;

COMMIT;
