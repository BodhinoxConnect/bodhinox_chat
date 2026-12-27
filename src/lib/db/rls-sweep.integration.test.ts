// Catalogue sweep of the tenancy boundary in the real schema (after every migration), so a new
// table, grant or definer function cannot slip past row-level security unnoticed. Local Docker
// database only: node scripts/test-db-local.cjs run (it never reads .env.test).
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const connectionString = process.env.TEST_DATABASE_URL;
let pool: pg.Pool;

type AppAccess = "none" | "select" | "any";
/**
 * Tables intentionally outside tenant RLS (no account_id/tenant_id policy calling app_account_id()).
 * appAccess pins what bodhinox_app may do there: "none" = no table privilege at all.
 */
const ALLOWLIST: Record<string, { reason: string; appAccess: AppAccess }> = {
  _prisma_migrations: { reason: "Prisma migration history, owner only", appAccess: "none" },
  auth_identities: { reason: "identity service (bodhinox_auth), not tenant data", appAccess: "none" },
  auth_known_devices: { reason: "identity service (bodhinox_auth): hashed device cookies per person, not tenant data", appAccess: "none" },
  auth_mfa_challenges: { reason: "identity service (bodhinox_auth): hashed sign-in codes sent by email or on WhatsApp, not tenant data", appAccess: "none" },
  auth_member_phones: { reason: "identity service (bodhinox_auth): members' login phones; account_id is filtered in member-phones.ts, app and worker cannot read them", appAccess: "none" },
  auth_mfa_factors: { reason: "identity service (bodhinox_auth)", appAccess: "none" },
  auth_rate_limits: { reason: "identity service login limiter", appAccess: "none" },
  auth_refresh_tokens: { reason: "identity service (bodhinox_auth)", appAccess: "none" },
  auth_sessions: { reason: "identity service; account_id is the session's active workspace, read by bodhinox_auth only", appAccess: "none" },
  auth_users: { reason: "identity service (bodhinox_auth)", appAccess: "none" },
  auth_verifications: { reason: "identity service (bodhinox_auth)", appAccess: "none" },
  billing_events: { reason: "provider billing webhook ledger, worker only (forced RLS, worker policy)", appAccess: "none" },
  billing_trials: { reason: "one row per person given a new-workspace trial (ids and dates), owner policy only, written by billing_assign_initial_plan", appAccess: "none" },
  billing_reconciliation_items: { reason: "platform/worker reconciliation queue (forced RLS, no app grant)", appAccess: "none" },
  invoice_sequences: { reason: "global invoice numbering, used inside definer functions", appAccess: "none" },
  meta_data_deletion_requests: { reason: "Meta data deletion callback ledger (hashed Facebook user id), worker only", appAccess: "none" },
  ops_slow_queries: { reason: "slow statement shapes and counts (no parameters, no tenant data), owner policy only, crm_ops_record_slow_queries and crm_platform_slow_queries definers", appAccess: "none" },
  plan_prices: { reason: "public plan catalogue, read-only", appAccess: "select" },
  plan_versions: { reason: "public plan catalogue, read-only", appAccess: "select" },
  plans: { reason: "public plan catalogue, read-only", appAccess: "select" },
  platform_ai_chat_failures: { reason: "failed Bodhinox AI chat calls per workspace, day and reason code (no content), owner policy only, platform_ai_chat_failure_record (worker) and crm_platform_ai_chat_failures (console) definers", appAccess: "none" },
  platform_ai_cost_alert: { reason: "platform daily AI cost alert threshold (one row or none), owner policy only, crm_platform_ai_cost_alert* definers", appAccess: "none" },
  platform_ai_model_prices: { reason: "AI model list prices (money, platform-only): owner policy, read-only worker policy for settleAi", appAccess: "none" },
  platform_ai_price_holds: { reason: "OpenRouter price changes of more than half waiting for a platform admin (money, platform-only): owner policy only, platform_ai_price_refresh (worker) and crm_platform_ai_price_hold* (console) definers", appAccess: "none" },
  platform_ai_settings: { reason: "platform AI provider, model and encrypted key per kind (chat, embedding), owner policy only, crm_platform_ai_settings* and platform_ai_runtime definers", appAccess: "none" },
  status_incidents: { reason: "public status page posts (no tenant data): owner policy, read-only worker policy, crm_platform_status_* (console) and status_public (published ones) definers; refusals in status-page.integration.test.ts", appAccess: "none" },
  status_incident_updates: { reason: "the messages of status_incidents, same access", appAccess: "none" },
  status_subscribers: { reason: "email addresses that asked for status emails (no tenant data): owner and worker policies only; the app role can only call status_subscribe, status_confirm and status_unsubscribe", appAccess: "none" },
  status_deliveries: { reason: "send-once record of status emails: owner and worker policies only", appAccess: "none" },
  platform_announcements: { reason: "Bodhinox's own announcements to workspaces (no tenant data), owner policy only, crm_platform_announcement* (console) and crm_workspace_announcements (live ones for the caller's plan) definers; app, worker and platform roles refused in announcements.integration.test.ts", appAccess: "none" },
  platform_audit_log: { reason: "platform console audit, owner policy only, append-only", appAccess: "none" },
  platform_job_dismissals: { reason: "platform admins' acknowledgements of failed jobs (job id, who, why), owner policy only, crm_platform_dismiss_job and crm_platform_failed_jobs definers; every role refused in console-insights.integration.test.ts", appAccess: "none" },
  platform_workspace_deletions: { reason: "platform admins' workspace deletion orders (who, why, when), owner policy only, written by crm_platform_delete_workspace, append-only", appAccess: "none" },
  platform_workspace_notes: { reason: "Bodhinox staff's private notes about a workspace, never shown to it, so no tenant policy on purpose: owner policy only, crm_platform_note* definers (console); every role refused in console-insights.integration.test.ts", appAccess: "none" },
  platform_staff: { reason: "platform console team (staff emails and roles), owner policy only, crm_platform_staff_* definers", appAccess: "none" },
  rate_cards: { reason: "public price catalogue, read-only", appAccess: "select" },
  support_link_receipts: { reason: "Khaga Support link: inbound SOP event ids (dedupe, kept 30 days) before a workspace is resolved, worker only", appAccess: "none" },
  voice_internal_receipts: { reason: "AI calling: one-time numbers of the voice service's signed requests (replay check, no tenant data) before a workspace is known, worker only", appAccess: "none" },
  voice_provider_checks: { reason: "AI calling: how far the phone company's call records were read (times and an error word, no tenant data), worker only", appAccess: "none" },
  voice_rate_cards: { reason: "AI calling: the price of calls over time, the same for every workspace, no tenant data; written by the platform console only", appAccess: "select" },
  voice_webhook_receipts: { reason: "AI calling: the phone company's reports of ended calls, before a workspace is known (caller number cleared when finished, kept 30 days), worker only", appAccess: "none" },
  webhook_receipts: { reason: "provider webhook dedupe before a tenant is resolved, worker only", appAccess: "none" },
  whatsapp_unroutable_webhooks: { reason: "WhatsApp webhook entries no workspace took (Meta ids, enum names, counts; no content), owner policy only, crm_record_unroutable_webhook (worker) and crm_platform_unroutable_webhooks (console) definers", appAccess: "none" },
  workspace_purges: { reason: "purge audit record of a deleted workspace (ids, dates, counts), outlives it; worker reads it and sets storage_cleared_at only", appAccess: "none" },
  worker_heartbeats: { reason: "worker liveness (Phase 15), no tenant data, worker policy only", appAccess: "none" },
  worker_schedule_state: { reason: "last cron minute the scheduler queued, no tenant data, worker policy only", appAccess: "none" },
  ops_alert_state: { reason: "shared alert state, no tenant data, worker policy only", appAccess: "none" },
  ops_environment: { reason: "environment marker, no tenant data, definer function only", appAccess: "none" },
};

/**
 * Secret-like columns bodhinox_app can SELECT today. The server reads them inside withTenant; the
 * browser data gateway strips them (src/lib/data/contracts.ts sensitive set). This is a committed
 * snapshot: a new readable secret-like column fails until it is reviewed and added here.
 */
const KNOWN_APP_READABLE_SECRETS: Record<string, string> = {
  "account_invitations.token_hash": "hash only; invitation lookup",
  "appointments.manage_token_hash": "hash only; manage-link lookup",
  "broadcast_recipients.click_token": "click-tracking token, not a credential",
  "courier_connections.secret_hint": "masked hint (last 4 characters) of the courier key, shown in settings; the key itself is encrypted and not app-readable",
  "contacts.inbound_created_meta_id": "internalFields: provider id, stripped by contracts",
  "conversations.inbound_created_meta_id": "internalFields: provider id, stripped by contracts",
  "incoming_hooks.token_prefix": "first 8 characters of the link's secret, shown in settings to tell links apart; the hash is not app-readable",
  "external_booking_connections.token_prefix": "first characters of the booking-app address, returned to admins only; the hash is not app-readable",
  "jobs.lease_token": "queue fencing token, not a credential",
  "shop_domains.token": "DNS verification value, published in the seller's public TXT record and shown to them; not a credential",
  "storefront_sessions.token_hash": "hash only; storefront session lookup",
  "webhook_endpoints.secret": "tenant webhook signing secret; read server-side to sign deliveries",
  "whatsapp_config.access_token": "encrypted at rest; read server-side to send",
  "whatsapp_config.verify_token": "legacy verify token; stripped by contracts",
  "whatsapp_config.verify_token_hash": "hash only",
  "whatsapp_form_sessions.flow_token": "WhatsApp Forms correlation token",
};
/**
 * Permissive policies that reach bodhinox_app (TO PUBLIC = polroles {0}, or the app role) on a tenant
 * table. Postgres ORs permissive policies, so each one must itself confine rows to the caller's
 * workspace: its USING and WITH CHECK must be `<tenant column> = app_account_id()` alone or as the
 * first term of a top-level AND. pg_get_expr prints a top-level AND as `((a) AND (b) ...)`, so
 * `(... = app_account_id()) OR x` or `(a AND b) OR c` never match. Role-scoped auth/worker/platform
 * policies are not in polroles for app/PUBLIC, so they are not checked.
 */
const APP_POLICIES_SQL = `
  SELECT c.relname || '.' || p.polname AS policy, pg_get_expr(p.polqual, p.polrelid) AS qual,
    pg_get_expr(p.polwithcheck, p.polrelid) AS withcheck
  FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND p.polpermissive AND NOT (c.relname = ANY($1::text[]))
    AND (0 = ANY(p.polroles) OR (SELECT oid FROM pg_roles WHERE rolname = 'bodhinox_app') = ANY(p.polroles))
  ORDER BY 1`;
const TENANT_CONFINED = /^\(\(?(account_id|tenant_id|id) = app_account_id\(\)\)( AND |$)/;
/** App/PUBLIC policies scoped by something other than the workspace, reviewed. */
const POLICY_EXCEPTIONS: Record<string, string> = {
  "profiles.own_profile_update": "a user's own profile row (user_id = app_user_id()); profiles are per user, not per workspace",
  "profiles.tenant_read": "profiles of members of the caller's workspace (EXISTS membership with account_id = app_account_id())",
};

/** Names that match the secret pattern but are counts, timestamps or flags. */
const NOT_SECRET = /(_tokens|token_expires_at|token_refreshed_at|token_epoch|token_cap|^is_secret)$/;

describe.skipIf(!connectionString)("[TEN-01][SEC-03] row-level security catalogue sweep", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString, max: 2 });
    const name = await pool.query("SELECT current_database() AS name");
    if (!/test/i.test(name.rows[0].name)) throw new Error("Integration tests require a separately named test database");
  });
  afterAll(async () => { await pool?.end(); });

  it("forces RLS with an app_account_id() policy on every tenant table; everything else is allowlisted", async () => {
    const { rows } = await pool.query<{ table: string; rls: boolean; forced: boolean; tenant: boolean; policies: number }>(`
      SELECT c.relname AS table, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
        (c.relname = 'accounts' OR EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND NOT a.attisdropped
          AND a.attnum > 0 AND a.attname IN ('account_id', 'tenant_id'))) AS tenant,
        (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid
          AND (coalesce(pg_get_expr(p.polqual, p.polrelid), '') || coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '')) LIKE '%app_account_id()%') AS policies
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY 1`);
    expect(rows.length).toBeGreaterThan(50);
    const problems: string[] = [];
    for (const row of rows) {
      if (ALLOWLIST[row.table]) continue;
      if (!row.tenant) { problems.push(`${row.table}: no account_id/tenant_id and not allowlisted`); continue; }
      if (!row.rls || !row.forced) problems.push(`${row.table}: RLS not enabled and forced`);
      if (row.policies === 0) problems.push(`${row.table}: no policy calling app_account_id()`);
    }
    expect(problems).toEqual([]);
    const tables = new Set(rows.map((row) => row.table));
    expect(Object.keys(ALLOWLIST).filter((table) => !tables.has(table)), "stale allowlist entries").toEqual([]);
  });

  it("has no permissive bypass policy for bodhinox_app or PUBLIC on a tenant table (permissive policies are ORed)", async () => {
    const offending = async (db: pg.Pool | pg.PoolClient) => (await db.query<{ policy: string; qual: string | null; withcheck: string | null }>(
      APP_POLICIES_SQL, [Object.keys(ALLOWLIST)])).rows
      .filter((row) => !POLICY_EXCEPTIONS[row.policy] && [row.qual, row.withcheck].some((expr) => expr !== null && !TENANT_CONFINED.test(expr)))
      .map((row) => row.policy);
    expect(await offending(pool)).toEqual([]);
    // The check really sees a bypass: a USING (true) policy for PUBLIC, and an OR'd one for the app role.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("CREATE POLICY rls_sweep_probe_open ON contacts USING (true)");
      await client.query("CREATE POLICY rls_sweep_probe_or ON tags TO bodhinox_app USING (account_id = app_account_id() OR true)");
      expect((await offending(client)).sort()).toEqual(["contacts.rls_sweep_probe_open", "tags.rls_sweep_probe_or"]);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });

  it("gives bodhinox_app no more than the allowlist says on tables outside tenant RLS", async () => {
    const { rows } = await pool.query<{ table: string; privilege: string }>(`
      SELECT table_name AS table, privilege_type AS privilege FROM information_schema.table_privileges
      WHERE grantee = 'bodhinox_app' AND table_schema = 'public' AND table_name = ANY($1)`, [Object.keys(ALLOWLIST)]);
    const columns = await pool.query<{ table: string }>(`
      SELECT DISTINCT table_name AS table FROM information_schema.column_privileges
      WHERE grantee = 'bodhinox_app' AND table_schema = 'public' AND table_name = ANY($1)`,
      [Object.entries(ALLOWLIST).filter(([, entry]) => entry.appAccess === "none").map(([table]) => table)]);
    const problems = rows.filter((row) => {
      const access = ALLOWLIST[row.table].appAccess;
      return access === "none" || (access === "select" && row.privilege !== "SELECT");
    }).map((row) => `${row.table}: ${row.privilege}`);
    expect(problems).toEqual([]);
    expect(columns.rows).toEqual([]);
  });

  it("keeps every constrained role without superuser or RLS bypass", async () => {
    const { rows } = await pool.query<{ rolname: string; rolbypassrls: boolean; rolsuper: boolean }>(
      "SELECT rolname, rolbypassrls, rolsuper FROM pg_roles WHERE rolname = ANY($1) ORDER BY 1",
      [["bodhinox_app", "bodhinox_auth", "bodhinox_platform", "bodhinox_worker"]]);
    expect(rows.map((row) => row.rolname)).toEqual(["bodhinox_app", "bodhinox_auth", "bodhinox_platform", "bodhinox_worker"]);
    for (const row of rows) expect(row, row.rolname).toMatchObject({ rolbypassrls: false, rolsuper: false });
  });

  it("lets bodhinox_app read no secret-like column beyond the reviewed snapshot", async () => {
    const { rows } = await pool.query<{ table: string; column: string }>(`
      SELECT DISTINCT table_name AS table, column_name AS column FROM information_schema.column_privileges
      WHERE grantee = 'bodhinox_app' AND table_schema = 'public' AND privilege_type = 'SELECT'
        AND (column_name ~* '(password|token|secret)' OR column_name = 'inbound_created_meta_id')`);
    const readable = rows.filter((row) => !NOT_SECRET.test(row.column)).map((row) => `${row.table}.${row.column}`).sort();
    expect(readable.filter((column) => !KNOWN_APP_READABLE_SECRETS[column]), "new app-readable secret-like columns").toEqual([]);
    // Passwords are never readable by the app role, whatever the table.
    expect(readable.filter((column) => /password/i.test(column))).toEqual([]);
  });

  it("pins search_path and revokes PUBLIC on every SECURITY DEFINER function", async () => {
    const { rows } = await pool.query<{ name: string }>(`
      SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS name
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.prosecdef
        AND (NOT EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}'::text[])) c WHERE c LIKE 'search_path=%')
          OR has_function_privilege('public', p.oid, 'EXECUTE'))`);
    expect(rows.map((row) => row.name)).toEqual([]);
  });

  it("[OPS-01] crm_ops_health is executable by platform and worker only and returns scalars", async () => {
    const { rows } = await pool.query<{ role: string; allowed: boolean }>(`
      SELECT r AS role, has_function_privilege(r, 'crm_ops_health()', 'EXECUTE') AS allowed
      FROM unnest(ARRAY['bodhinox_app','bodhinox_auth','bodhinox_platform','bodhinox_worker']) r ORDER BY 1`);
    expect(Object.fromEntries(rows.map((row) => [row.role, row.allowed]))).toEqual({
      bodhinox_app: false, bodhinox_auth: false, bodhinox_platform: true, bodhinox_worker: true });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE bodhinox_platform");
      const health = await client.query("SELECT * FROM crm_ops_health()");
      expect(health.rows).toHaveLength(1);
      expect(Object.keys(health.rows[0]).sort()).toEqual(["expired_running_leases", "failed_jobs_1h", "last_beat_age_s",
        "latest_migration", "oldest_due_age_s", "pending_due", "unknown_intents", "unprocessed_webhooks_15m"]);
      expect(health.rows[0].latest_migration).toMatch(/^\d{14}_[a-z0-9_]+$/);
      await client.query("ROLLBACK");
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE bodhinox_app");
      await expect(client.query("SELECT * FROM crm_ops_health()")).rejects.toThrow(/permission denied/);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });

  it("[TEN-01] covers every Stage 5 table: forced RLS, a tenant policy, and no token readable by the app role", async () => {
    const stage5 = ["flow_folders", "flow_tracked_links", "instagram_consent_settings", "conversation_labels", "conversation_label_links",
      "conversation_favourites", "conversion_event_types", "conversion_event_log", "google_sheets_connections", "sequences",
      "sequence_messages", "sequence_subscriptions", "sequence_message_sends"];
    const { rows } = await pool.query<{ table: string; rls: boolean; forced: boolean; policies: number }>(`
      SELECT c.relname AS table, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
        (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid
          AND coalesce(pg_get_expr(p.polqual, p.polrelid), '') LIKE '%app_account_id()%') AS policies
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = ANY($1) ORDER BY 1`, [stage5]);
    expect(rows.map((row) => row.table)).toEqual([...stage5].sort());
    for (const row of rows) expect(row, row.table).toMatchObject({ rls: true, forced: true });
    for (const row of rows) expect(row.policies, row.table).toBeGreaterThan(0);
    expect(Object.keys(ALLOWLIST).filter((table) => stage5.includes(table))).toEqual([]);
    const tokens = await pool.query<{ app: boolean; worker: boolean }>(`
      SELECT has_column_privilege('bodhinox_app', 'google_sheets_connections', 'refresh_token_encrypted', 'SELECT') AS app,
        has_column_privilege('bodhinox_worker', 'google_sheets_connections', 'refresh_token_encrypted', 'SELECT') AS worker`);
    expect(tokens.rows[0]).toEqual({ app: false, worker: true });
    const link = await pool.query<{ app: boolean }>(`SELECT has_column_privilege('bodhinox_app', 'flow_tracked_links', 'token', 'SELECT') AS app`);
    expect(link.rows[0].app).toBe(false);
  });

  it("[TEN-01] covers the WhatsApp opt-out settings (v1.1-h): forced RLS, a tenant policy, read only for the worker", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
        (SELECT bool_and(coalesce(pg_get_expr(p.polqual, p.polrelid), '') LIKE '%app_account_id()%') FROM pg_policy p WHERE p.polrelid = c.oid) AS scoped,
        has_table_privilege('bodhinox_worker', c.oid, 'INSERT,UPDATE,DELETE') AS worker_writes,
        has_table_privilege('bodhinox_app', c.oid, 'DELETE') AS app_deletes
      FROM pg_class c WHERE c.oid = 'public.consent_settings'::regclass`);
    expect(rows).toEqual([{ rls: true, forced: true, scoped: true, worker_writes: false, app_deletes: false }]);
  });

  it("[TEN-01] covers tasks (v1.3-h, v1.3-i): forced RLS, a tenant policy, and no role rewrites what a task is about or that it was about a chat; the worker unties a deleted AI call (ca2-b)", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
        (SELECT bool_and(coalesce(pg_get_expr(p.polqual, p.polrelid), '') LIKE '%app_account_id()%') FROM pg_policy p WHERE p.polrelid = c.oid) AS scoped,
        has_table_privilege('bodhinox_app', c.oid, 'DELETE') AS app_deletes,
        (SELECT array_agg(a.attname::text ORDER BY a.attname::text) FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          AND has_column_privilege('bodhinox_app', c.oid, a.attnum, 'UPDATE')) AS app_columns,
        (SELECT array_agg(a.attname::text ORDER BY a.attname::text) FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          AND has_column_privilege('bodhinox_worker', c.oid, a.attnum, 'UPDATE')) AS worker_columns
      FROM pg_class c WHERE c.oid = 'public.tasks'::regclass`);
    expect(rows).toEqual([{ rls: true, forced: true, scoped: true, app_deletes: false,
      app_columns: ["assigned_to", "due_at", "note", "remind_at", "reminded_at", "status", "title", "updated_at"], worker_columns: ["closing_date", "note", "reminded_at", "status", "updated_at", "voice_call_id"] }]);
  });

  it("[TEN-01] covers customer tickets (v2.2-d): forced RLS, tenant policies, a fixed number and links, an append-only history, the worker only reads, erases and (v2.2-e) stamps the due marks", async () => {
    const { rows } = await pool.query(`
      SELECT c.relname::text AS name, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
        (SELECT bool_and(coalesce(pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid)) LIKE '%app_account_id()%') FROM pg_policy p WHERE p.polrelid = c.oid) AS scoped,
        (SELECT array_agg(p.polname::text ORDER BY p.polname) FROM pg_policy p WHERE p.polrelid = c.oid) AS policies,
        (SELECT array_agg(x ORDER BY x) FROM unnest(ARRAY['SELECT','INSERT','DELETE']) x WHERE has_table_privilege('bodhinox_app', c.oid, x)) AS app,
        (SELECT array_agg(a.attname::text ORDER BY a.attname::text) FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          AND has_column_privilege('bodhinox_app', c.oid, a.attnum, 'UPDATE')) AS app_updates,
        (SELECT array_agg(x ORDER BY x) FROM unnest(ARRAY['SELECT','INSERT','DELETE']) x WHERE has_table_privilege('bodhinox_worker', c.oid, x)) AS worker,
        (SELECT array_agg(a.attname::text ORDER BY a.attname::text) FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          AND has_column_privilege('bodhinox_worker', c.oid, a.attnum, 'UPDATE')) AS worker_updates
      FROM pg_class c WHERE c.oid = ANY(ARRAY['tickets','ticket_events','ticket_counters']::regclass[]) ORDER BY 1`);
    const all = { rls: true, forced: true, scoped: true, worker_updates: null };
    expect(rows).toEqual([
      { name: "ticket_counters", ...all, policies: ["tenant_read", "tenant_write"], app: ["INSERT", "SELECT"], app_updates: ["next_number"], worker: null },
      { name: "ticket_events", ...all, policies: ["tenant_insert", "tenant_read"], app: ["INSERT", "SELECT"], app_updates: null, worker: ["SELECT"] },
      // tickets_migration_owner: the owner of customer_tickets_due_accounts() only, so it is the one policy that is not tenant scoped.
      { name: "tickets", ...all, scoped: false, policies: ["tenant_read", "tenant_write", "tickets_migration_owner", "worker_due_marks", "worker_erase"], app: ["INSERT", "SELECT"],
        app_updates: ["assigned_to", "closed_at", "description", "due_alert_at", "due_alert_sent_at", "due_at", "overdue_marked_at", "priority", "solved_at", "status", "subject", "team_id", "updated_at"],
        worker: ["DELETE", "SELECT"], worker_updates: ["due_alert_sent_at", "overdue_marked_at"] },
    ]);
  });

  it("[TEN-01] covers customer tickets part 2 (v2.2-e): forced RLS, private views, a fixed field type, notices only the worker settles", async () => {
    const { rows } = await pool.query(`
      SELECT c.relname::text AS name, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
        (SELECT bool_and(coalesce(pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid)) LIKE '%app_account_id()%') FROM pg_policy p WHERE p.polrelid = c.oid) AS scoped,
        (SELECT array_agg(x ORDER BY x) FROM unnest(ARRAY['SELECT','INSERT','DELETE']) x WHERE has_table_privilege('bodhinox_app', c.oid, x)) AS app,
        (SELECT array_agg(a.attname::text ORDER BY a.attname::text) FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          AND has_column_privilege('bodhinox_app', c.oid, a.attnum, 'UPDATE')) AS app_updates,
        (SELECT array_agg(x ORDER BY x) FROM unnest(ARRAY['SELECT','INSERT','DELETE']) x WHERE has_table_privilege('bodhinox_worker', c.oid, x)) AS worker,
        (SELECT array_agg(a.attname::text ORDER BY a.attname::text) FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          AND has_column_privilege('bodhinox_worker', c.oid, a.attnum, 'UPDATE')) AS worker_updates
      FROM pg_class c WHERE c.oid = ANY(ARRAY['ticket_fields','ticket_field_values','ticket_views','ticket_settings','ticket_customer_notices']::regclass[]) ORDER BY 1`);
    const all = { rls: true, forced: true, scoped: true, worker: null, worker_updates: null };
    expect(rows).toEqual([
      { name: "ticket_customer_notices", ...all, app: ["INSERT", "SELECT"], app_updates: null, worker: ["SELECT"], worker_updates: ["reason", "status", "updated_at"] },
      { name: "ticket_field_values", ...all, app: ["DELETE", "INSERT", "SELECT"], app_updates: ["updated_at", "value"] },
      { name: "ticket_fields", ...all, app: ["DELETE", "INSERT", "SELECT"], app_updates: ["choices", "name", "position"] },
      { name: "ticket_settings", ...all, app: ["INSERT", "SELECT"], app_updates: ["solved_message_enabled", "solved_message_text", "updated_at", "updated_by"], worker: ["SELECT"] },
      { name: "ticket_views", ...all, app: ["DELETE", "INSERT", "SELECT"], app_updates: ["filters", "name", "position"] },
    ]);
    const { rows: views } = await pool.query("SELECT pg_get_expr(polqual, polrelid) AS expr FROM pg_policy WHERE polrelid = 'ticket_views'::regclass");
    for (const { expr } of views) expect(expr).toContain("app_user_id()");
    const { rows: [fn] } = await pool.query(`SELECT has_function_privilege('bodhinox_worker', 'customer_tickets_due_accounts()', 'EXECUTE') AS worker,
      has_function_privilege('bodhinox_app', 'customer_tickets_due_accounts()', 'EXECUTE') AS app`);
    expect(fn).toEqual({ worker: true, app: false });
  });

  it("[TEN-01] covers the alert settings (v1.3-a, v1.3-e): forced RLS, a tenant policy, the worker marks the spend month only", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
        (SELECT bool_and(coalesce(pg_get_expr(p.polqual, p.polrelid), '') LIKE '%app_account_id()%') FROM pg_policy p WHERE p.polrelid = c.oid) AS scoped,
        has_table_privilege('bodhinox_worker', c.oid, 'INSERT,UPDATE,DELETE') AS worker_writes,
        has_table_privilege('bodhinox_app', c.oid, 'DELETE') AS app_deletes,
        (SELECT array_agg(a.attname::text) FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          AND has_column_privilege('bodhinox_worker', c.oid, a.attnum, 'INSERT,UPDATE')) AS worker_columns
      FROM pg_class c WHERE c.oid = 'public.workspace_alert_settings'::regclass`);
    expect(rows).toEqual([{ rls: true, forced: true, scoped: true, worker_writes: false, app_deletes: false, worker_columns: ["spend_alert_notified_period", "spend_alert_prior_period"] }]);
  });

  it("[TEN-01] covers the own AI key failures (v1.3-c): forced RLS, tenant policies, read only for the app", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
        (SELECT bool_and(coalesce(pg_get_expr(p.polqual, p.polrelid), '') LIKE '%app_account_id()%') FROM pg_policy p WHERE p.polrelid = c.oid) AS scoped,
        has_table_privilege('bodhinox_app', c.oid, 'INSERT,UPDATE,DELETE') AS app_writes,
        has_table_privilege('bodhinox_auth', c.oid, 'SELECT,INSERT,UPDATE,DELETE') AS auth_access
      FROM pg_class c WHERE c.oid = 'public.ai_workspace_key_failures'::regclass`);
    expect(rows).toEqual([{ rls: true, forced: true, scoped: true, app_writes: false, auth_access: false }]);
  });

  it("[TEN-01] covers the consent history (v1.1-i): forced RLS, tenant policies, append-only for app and worker", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
        (SELECT bool_and(coalesce(pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid), '') LIKE '%app_account_id()%') FROM pg_policy p WHERE p.polrelid = c.oid) AS scoped,
        has_table_privilege('bodhinox_app', c.oid, 'UPDATE,DELETE,TRUNCATE') AS app_rewrites,
        has_table_privilege('bodhinox_worker', c.oid, 'UPDATE,DELETE,TRUNCATE') AS worker_rewrites
      FROM pg_class c WHERE c.oid = 'public.contact_consent_events'::regclass`);
    expect(rows).toEqual([{ rls: true, forced: true, scoped: true, app_rewrites: false, worker_rewrites: false }]);
  });

  it("[TEN-01] covers tracked chat links (v1.3-j): forced RLS, tenant policies, a code is never changed or deleted, clicks and attributions only by the worker, a team's turn and the handled mark (v1.3-k) too", async () => {
    const { rows } = await pool.query(`
      SELECT c.relname AS name, c.relrowsecurity AND c.relforcerowsecurity AS forced,
        (SELECT array_agg(a.attname::text ORDER BY a.attname::text) FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          AND has_column_privilege('bodhinox_app', c.oid, a.attnum, 'UPDATE')) AS app_updates,
        has_table_privilege('bodhinox_app', c.oid, 'INSERT') AS app_inserts, has_table_privilege('bodhinox_app', c.oid, 'DELETE') AS app_deletes,
        has_table_privilege('bodhinox_worker', c.oid, 'INSERT') AS worker_inserts, 
        (SELECT array_agg(a.attname::text ORDER BY a.attname::text) FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          AND has_column_privilege('bodhinox_worker', c.oid, a.attnum, 'UPDATE')) AS worker_updates
      FROM pg_class c WHERE c.oid = ANY(ARRAY['chat_links','chat_link_clicks','chat_link_attributions']::regclass[]) ORDER BY 1`);
    const worker = { forced: true, app_updates: null, app_inserts: false, app_deletes: false, worker_inserts: true, worker_updates: null };
    expect(rows).toEqual([{ name: "chat_link_attributions", ...worker, worker_updates: ["assign_handled_at", "assigned_user_id"] }, { name: "chat_link_clicks", ...worker },
      { name: "chat_links", forced: true, app_updates: ["archived_at", "assign_mode", "assign_to", "name", "prefill", "tag_id", "updated_at", "whatsapp_config_id"],
        app_inserts: true, app_deletes: false, worker_inserts: false, worker_updates: ["round_robin_last_user_id"] }]);
  });

  it("[TEN-01] covers the workspace security settings (v1.4-p): forced RLS, written by the owner of that workspace only, read by sign-in; the allowed addresses (v1.4-s) likewise, without the worker; known devices, sent codes (v1.4-q) and login phones (v1.4-r) stay with the identity service", async () => {
    // auth_mfa_challenges_owner exists only where the table owner is not a superuser.
    const { rows } = await pool.query(`
      SELECT c.relname AS name, c.relrowsecurity AND c.relforcerowsecurity AS forced,
        (SELECT array_agg(p.polname::text ORDER BY p.polname::text) FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname NOT IN ('auth_mfa_challenges_owner','ip_allowlist_migration_owner')) AS policies,
        has_table_privilege('bodhinox_app', c.oid, 'SELECT') AS app_reads, has_table_privilege('bodhinox_app', c.oid, 'DELETE') AS app_deletes,
        has_table_privilege('bodhinox_worker', c.oid, 'SELECT') AS worker_reads, has_table_privilege('bodhinox_worker', c.oid, 'INSERT,UPDATE,DELETE') AS worker_writes,
        has_table_privilege('bodhinox_auth', c.oid, 'SELECT') AS auth_reads, has_table_privilege('bodhinox_auth', c.oid, 'INSERT,UPDATE,DELETE') AS auth_writes
      FROM pg_class c WHERE c.oid = ANY(ARRAY['account_ip_allowlist','account_security_settings','auth_known_devices','auth_member_phones','auth_mfa_challenges']::regclass[]) ORDER BY 1`);
    expect(rows).toEqual([
      { name: "account_ip_allowlist", forced: true, policies: ["identity_read", "tenant_read", "tenant_write"], app_reads: true, app_deletes: false, worker_reads: false, worker_writes: false, auth_reads: true, auth_writes: false },
      { name: "account_security_settings", forced: true, policies: ["identity_read", "tenant_read", "tenant_write"], app_reads: true, app_deletes: false, worker_reads: true, worker_writes: false, auth_reads: true, auth_writes: false },
      { name: "auth_known_devices", forced: true, policies: ["identity_auth"], app_reads: false, app_deletes: false, worker_reads: false, worker_writes: false, auth_reads: true, auth_writes: true },
      { name: "auth_member_phones", forced: true, policies: ["identity_auth"], app_reads: false, app_deletes: false, worker_reads: false, worker_writes: false, auth_reads: true, auth_writes: true },
      { name: "auth_mfa_challenges", forced: true, policies: ["identity_auth"], app_reads: false, app_deletes: false, worker_reads: false, worker_writes: false, auth_reads: true, auth_writes: true },
    ]);
  });

  it("[TEN-01] covers the custom roles (v3.2-a): forced RLS, read in their own workspace, written only by the identity service", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AND c.relforcerowsecurity AS forced,
        (SELECT array_agg(p.polname::text ORDER BY p.polname::text) FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname <> 'account_roles_migration_owner') AS policies,
        has_table_privilege('bodhinox_app', c.oid, 'SELECT') AS app_reads, has_table_privilege('bodhinox_app', c.oid, 'INSERT,UPDATE,DELETE') AS app_writes,
        has_table_privilege('bodhinox_worker', c.oid, 'SELECT') AS worker_reads, has_table_privilege('bodhinox_worker', c.oid, 'INSERT,UPDATE,DELETE') AS worker_writes,
        has_table_privilege('bodhinox_auth', c.oid, 'INSERT,UPDATE,DELETE') AS auth_writes,
        has_column_privilege('bodhinox_app', 'account_memberships', 'custom_role_id', 'UPDATE') AS app_assigns
      FROM pg_class c WHERE c.oid = 'account_roles'::regclass`);
    expect(rows).toEqual([{ forced: true, policies: ["identity_auth", "tenant_read"], app_reads: true, app_writes: false, worker_reads: true, worker_writes: false, auth_writes: true, app_assigns: false }]);
  });

  it("[TEN-01] covers the cart reminder steps (v1.4-a): forced RLS, only the worker writes, and it can add a coupon but never change or delete one", async () => {
    const { rows } = await pool.query(`
      SELECT c.relname AS name, c.relrowsecurity AND c.relforcerowsecurity AS forced,
        has_table_privilege('bodhinox_app', c.oid, 'INSERT') OR has_any_column_privilege('bodhinox_app', c.oid, 'UPDATE') AS app_writes,
        has_table_privilege('bodhinox_worker', c.oid, 'INSERT') AS worker_inserts, has_any_column_privilege('bodhinox_worker', c.oid, 'UPDATE') AS worker_updates,
        has_table_privilege('bodhinox_worker', c.oid, 'DELETE') AS worker_deletes
      FROM pg_class c WHERE c.oid = ANY(ARRAY['coupons','storefront_session_reminders']::regclass[]) ORDER BY 1`);
    expect(rows).toEqual([{ name: "coupons", forced: true, app_writes: true, worker_inserts: true, worker_updates: false, worker_deletes: false },
      { name: "storefront_session_reminders", forced: true, app_writes: false, worker_inserts: true, worker_updates: true, worker_deletes: false }]);
  });

  it("[TEN-01] covers the browse reminder tables (v1.4-b): forced RLS, only the worker writes, and staff cannot read what a buyer viewed", async () => {
    const { rows } = await pool.query(`
      SELECT c.relname AS name, c.relrowsecurity AND c.relforcerowsecurity AS forced, has_any_column_privilege('bodhinox_app', c.oid, 'SELECT') AS app_reads,
        has_table_privilege('bodhinox_app', c.oid, 'INSERT') OR has_table_privilege('bodhinox_app', c.oid, 'DELETE')
          OR has_any_column_privilege('bodhinox_app', c.oid, 'UPDATE') AS app_writes
      FROM pg_class c WHERE c.oid = ANY(ARRAY['contact_nudges','shop_product_views']::regclass[]) ORDER BY 1`);
    expect(rows).toEqual([{ name: "contact_nudges", forced: true, app_reads: true, app_writes: false },
      { name: "shop_product_views", forced: true, app_reads: false, app_writes: false }]);
  });

  it("[TEN-01] covers the send guard tables (ie-a): forced RLS, admins write the settings, only the worker writes the ledger", async () => {
    const { rows } = await pool.query(`
      SELECT c.relname AS name, c.relrowsecurity AND c.relforcerowsecurity AS forced,
        has_table_privilege('bodhinox_app', c.oid, 'INSERT') OR has_table_privilege('bodhinox_app', c.oid, 'DELETE')
          OR has_any_column_privilege('bodhinox_app', c.oid, 'UPDATE') AS app_writes,
        has_table_privilege('bodhinox_worker', c.oid, 'INSERT') AS worker_inserts
      FROM pg_class c WHERE c.oid = ANY(ARRAY['send_guard_ledger','send_guard_settings']::regclass[]) ORDER BY 1`);
    expect(rows).toEqual([{ name: "send_guard_ledger", forced: true, app_writes: false, worker_inserts: true },
      { name: "send_guard_settings", forced: true, app_writes: true, worker_inserts: false }]);
  });

  it("[TEN-01] covers the automation health runs (v1.5-k): forced RLS, members read, only the worker writes", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AND c.relforcerowsecurity AS forced,
        ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1) AS policies,
        (SELECT bool_and(pg_get_expr(p.polqual, p.polrelid) LIKE '%app_account_id()%') FROM pg_policy p WHERE p.polrelid = c.oid) AS scoped,
        has_table_privilege('bodhinox_app', c.oid, 'SELECT') AS app_reads, has_table_privilege('bodhinox_app', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE') AS app_writes
      FROM pg_class c WHERE c.oid = 'automation_health_runs'::regclass`);
    expect(rows).toEqual([{ forced: true, policies: ["tenant_read", "worker_all"], scoped: true, app_reads: true, app_writes: false }]);
  });

  it("[TEN-01] covers the Instagram account insights (v2.4-h): forced RLS, members read, only the worker writes", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AND c.relforcerowsecurity AS forced,
        ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1) AS policies,
        (SELECT bool_and(pg_get_expr(p.polqual, p.polrelid) LIKE '%app_account_id()%') FROM pg_policy p WHERE p.polrelid = c.oid) AS scoped,
        has_table_privilege('bodhinox_app', c.oid, 'SELECT') AS app_reads, has_table_privilege('bodhinox_app', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE') AS app_writes
      FROM pg_class c WHERE c.oid = 'instagram_insights_daily'::regclass`);
    expect(rows).toEqual([{ forced: true, policies: ["tenant_read", "worker_write"], scoped: true, app_reads: true, app_writes: false }]);
  });

  it("[TEN-01] covers the caption-code bindings (v2.4-d): forced RLS, members read, only the worker inserts, nobody updates or deletes", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AND c.relforcerowsecurity AS forced,
        ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1) AS policies,
        has_table_privilege('bodhinox_app', c.oid, 'SELECT') AS app_reads,
        has_table_privilege('bodhinox_app', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE') AS app_writes,
        has_table_privilege('bodhinox_worker', c.oid, 'INSERT') AS worker_inserts,
        has_table_privilege('bodhinox_worker', c.oid, 'UPDATE,DELETE,TRUNCATE') AS worker_changes,
        has_function_privilege('bodhinox_app', 'crm_instagram_caption_code_accounts()', 'EXECUTE') AS app_lists,
        has_function_privilege('bodhinox_worker', 'crm_instagram_caption_code_accounts()', 'EXECUTE') AS worker_lists
      FROM pg_class c WHERE c.oid = 'instagram_caption_code_bindings'::regclass`);
    expect(rows).toEqual([{ forced: true, policies: ["tenant_read", "worker_insert"], app_reads: true, app_writes: false,
      worker_inserts: true, worker_changes: false, app_lists: false, worker_lists: true }]);
  });

  it("[TEN-01] covers the store reminder steps (v1.4-c): forced RLS, members read, only the worker writes and it never deletes", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AND c.relforcerowsecurity AS forced,
        ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1) AS policies,
        has_table_privilege('bodhinox_app', c.oid, 'SELECT') AS app_reads,
        has_table_privilege('bodhinox_app', c.oid, 'INSERT') OR has_any_column_privilege('bodhinox_app', c.oid, 'UPDATE')
          OR has_table_privilege('bodhinox_app', c.oid, 'DELETE') AS app_writes,
        has_table_privilege('bodhinox_worker', c.oid, 'INSERT') AND has_table_privilege('bodhinox_worker', c.oid, 'UPDATE') AS worker_writes,
        has_table_privilege('bodhinox_worker', c.oid, 'DELETE') AS worker_deletes
      FROM pg_class c WHERE c.oid = 'commerce_event_followups'::regclass`);
    expect(rows).toEqual([{ forced: true, policies: ["tenant_read", "worker_write"], app_reads: true, app_writes: false, worker_writes: true, worker_deletes: false }]);
  });

  it("[TEN-01] covers the best-customer groups (v1.4-i): forced RLS, tenant policies, only the worker writes, the owner may only look at the state", async () => {
    const { rows } = await pool.query(`
      SELECT c.relname AS name, c.relrowsecurity AND c.relforcerowsecurity AS forced,
        (SELECT array_agg(p.polname::text ORDER BY p.polname::text) FROM pg_policy p WHERE p.polrelid = c.oid) AS policies,
        (SELECT bool_and(pg_get_expr(p.polqual, p.polrelid) LIKE '%app_account_id()%') FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname <> 'commerce_rfm_state_migration_owner') AS scoped,
        has_table_privilege('bodhinox_app', c.oid, 'SELECT') AS app_reads, has_table_privilege('bodhinox_app', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE') AS app_writes,
        has_table_privilege('bodhinox_worker', c.oid, 'INSERT') AS worker_writes,
        has_table_privilege('bodhinox_auth', c.oid, 'SELECT') OR has_table_privilege('bodhinox_platform', c.oid, 'SELECT') AS others_read
      FROM pg_class c WHERE c.oid = ANY(ARRAY['commerce_rfm_state','contact_purchase_stats']::regclass[]) ORDER BY 1`);
    const both = { forced: true, scoped: true, app_reads: true, app_writes: false, worker_writes: true, others_read: false };
    expect(rows).toEqual([
      { name: "commerce_rfm_state", ...both, policies: ["commerce_rfm_state_migration_owner", "tenant_read", "worker_write"] },
      { name: "contact_purchase_stats", ...both, policies: ["tenant_read", "worker_write"] },
    ]);
  });

  it("[TEN-01] covers the A/B campaign versions (v1.4-l): forced RLS, tenant policies, only the worker writes", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AND c.relforcerowsecurity AS forced,
        (SELECT array_agg(p.polname::text ORDER BY p.polname::text) FROM pg_policy p WHERE p.polrelid = c.oid) AS policies,
        (SELECT bool_and(pg_get_expr(p.polqual, p.polrelid) LIKE '%app_account_id()%') FROM pg_policy p WHERE p.polrelid = c.oid) AS scoped,
        has_table_privilege('bodhinox_app', c.oid, 'SELECT') AS app_reads, has_table_privilege('bodhinox_app', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE') AS app_writes,
        has_table_privilege('bodhinox_worker', c.oid, 'INSERT') AS worker_writes,
        has_table_privilege('bodhinox_auth', c.oid, 'SELECT') OR has_table_privilege('bodhinox_platform', c.oid, 'SELECT') AS others_read
      FROM pg_class c WHERE c.oid = 'broadcast_variants'::regclass`);
    expect(rows).toEqual([{ forced: true, policies: ["tenant_read", "worker_write"], scoped: true, app_reads: true, app_writes: false, worker_writes: true, others_read: false }]);
  });

  it("[TEN-01] covers the A/B hold-out table (v1.4-m): forced RLS, members read, only the worker role writes", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AND c.relforcerowsecurity AS forced,
        (SELECT array_agg(p.polname::text ORDER BY p.polname::text) FROM pg_policy p WHERE p.polrelid = c.oid) AS policies,
        (SELECT bool_and(pg_get_expr(p.polqual, p.polrelid) LIKE '%app_account_id()%') FROM pg_policy p WHERE p.polrelid = c.oid) AS scoped,
        has_table_privilege('bodhinox_app', c.oid, 'SELECT') AS app_reads,
        has_table_privilege('bodhinox_app', c.oid, 'INSERT') OR has_table_privilege('bodhinox_app', c.oid, 'UPDATE') OR has_table_privilege('bodhinox_app', c.oid, 'DELETE') AS app_writes,
        has_table_privilege('bodhinox_worker', c.oid, 'INSERT') AND has_table_privilege('bodhinox_worker', c.oid, 'UPDATE') AS worker_writes,
        has_table_privilege('bodhinox_auth', c.oid, 'SELECT') OR has_table_privilege('bodhinox_platform', c.oid, 'SELECT') AS others_read
      FROM pg_class c WHERE c.oid = 'broadcast_ab_holdouts'::regclass`);
    expect(rows).toEqual([{ forced: true, policies: ["tenant_read", "worker_write"], scoped: true, app_reads: true, app_writes: false, worker_writes: true, others_read: false }]);
  });

  it("[TEN-01] covers the CRM tables (v2.1-d): forced RLS, credentials for the worker only, and the app role changes nine settings (v2.1-h: display_fields; v2.1-i: log_chats, log_ai_summaries; v2.1-k: chat_link_field; v2.1-j: log_calls, call_recording_links; left-b: push_contact_changes) and a log row's state", async () => {
    const { rows } = await pool.query(`
      SELECT c.relname AS name, c.relrowsecurity AND c.relforcerowsecurity AS forced,
        (SELECT array_agg(p.polname::text ORDER BY p.polname::text) FROM pg_policy p WHERE p.polrelid = c.oid) AS policies,
        (SELECT bool_and(pg_get_expr(p.polqual, p.polrelid) LIKE '%app_account_id()%') FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname <> 'crm_migration_owner') AS scoped,
        has_table_privilege('bodhinox_app', c.oid, 'INSERT,DELETE,TRUNCATE') AS app_writes,
        (SELECT array_agg(a.attname::text ORDER BY a.attname::text) FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0
          AND has_column_privilege('bodhinox_app', c.oid, a.attnum, 'UPDATE')) AS app_updates,
        has_any_column_privilege('bodhinox_auth', c.oid, 'SELECT') OR has_any_column_privilege('bodhinox_platform', c.oid, 'SELECT') AS others_read
      FROM pg_class c WHERE c.oid = ANY(ARRAY['crm_connections','crm_record_links','crm_sync_log']::regclass[]) ORDER BY 1`);
    const all = { forced: true, scoped: true, app_writes: false, others_read: false };
    expect(rows).toEqual([
      { name: "crm_connections", ...all, policies: ["admin_update", "crm_migration_owner", "tenant_read", "worker_all"], app_updates: ["call_recording_links", "chat_link_field", "display_fields", "field_map", "log_ai_summaries", "log_calls", "log_chats", "push_contact_changes", "push_new_contacts"] },
      { name: "crm_record_links", ...all, policies: ["tenant_read", "worker_all"], app_updates: null },
      { name: "crm_sync_log", ...all, policies: ["admin_read", "admin_update", "member_push_status", "worker_all"], app_updates: ["code", "settled_at", "status"] },
    ]);
    const secrets = await pool.query(`SELECT column_name AS name, has_column_privilege('bodhinox_app', 'crm_connections', column_name, 'SELECT') AS app,
        has_column_privilege('bodhinox_worker', 'crm_connections', column_name, 'SELECT') AS worker
      FROM unnest(ARRAY['api_base','credentials_enc','token_expires_at']) AS column_name ORDER BY 1`);
    expect(secrets.rows).toEqual(["api_base", "credentials_enc", "token_expires_at"].map((name) => ({ name, app: false, worker: true })));
  });

  it("[TEN-01] covers the CRM backfill runs (left-b): forced RLS, only an admin starts or stops one, and only the worker counts", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AND c.relforcerowsecurity AS forced,
        (SELECT array_agg(p.polname::text ORDER BY p.polname::text) FROM pg_policy p WHERE p.polrelid = c.oid) AS policies,
        (SELECT bool_and(COALESCE(pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid)) LIKE '%app_account_id()%') FROM pg_policy p WHERE p.polrelid = c.oid) AS scoped,
        (SELECT bool_and(COALESCE(pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid)) LIKE '%app_write_allowed(%admin%') FROM pg_policy p
          WHERE p.polrelid = c.oid AND p.polname LIKE 'admin%') AS admin_only,
        (SELECT array_agg(a.attname::text ORDER BY a.attname::text) FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0
          AND has_column_privilege('bodhinox_app', c.oid, a.attnum, 'INSERT')) AS app_inserts,
        (SELECT array_agg(a.attname::text ORDER BY a.attname::text) FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0
          AND has_column_privilege('bodhinox_app', c.oid, a.attnum, 'UPDATE')) AS app_updates,
        has_table_privilege('bodhinox_app', c.oid, 'DELETE,TRUNCATE') AS app_deletes,
        has_any_column_privilege('bodhinox_auth', c.oid, 'SELECT') OR has_any_column_privilege('bodhinox_platform', c.oid, 'SELECT') AS others_read
      FROM pg_class c WHERE c.oid = 'crm_backfill_runs'::regclass`);
    expect(rows).toEqual([{ forced: true, policies: ["admin_insert", "admin_read", "admin_update", "worker_all"], scoped: true, admin_only: true,
      app_inserts: ["cap", "connection_id", "started_by"], app_updates: ["finished_at", "status", "stop_code"], app_deletes: false, others_read: false }]);
  });

  it("[TEN-01] covers the V1.2 website chat tables: forced RLS, a tenant policy, token_hash worker-only", async () => {
    const webchat = ["web_chat_sessions", "web_visitors", "web_widgets"];
    const { rows } = await pool.query<{ table: string; rls: boolean; forced: boolean; policies: number }>(`
      SELECT c.relname AS table, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
        (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid
          AND coalesce(pg_get_expr(p.polqual, p.polrelid), '') LIKE '%app_account_id()%') AS policies
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = ANY($1) ORDER BY 1`, [webchat]);
    expect(rows.map((row) => row.table)).toEqual(webchat);
    for (const row of rows) expect(row, row.table).toMatchObject({ rls: true, forced: true });
    for (const row of rows) expect(row.policies, row.table).toBeGreaterThan(0);
    expect(Object.keys(ALLOWLIST).filter((table) => webchat.includes(table))).toEqual([]);
    const hash = await pool.query<{ app: boolean; worker: boolean }>(`
      SELECT has_column_privilege('bodhinox_app', 'web_visitors', 'token_hash', 'SELECT') AS app,
        has_column_privilege('bodhinox_worker', 'web_visitors', 'token_hash', 'SELECT') AS worker`);
    expect(hash.rows[0]).toEqual({ app: false, worker: true });
    // v1.2-w2: web_widgets has exactly the tenant read, admin write and migration-owner (resolve_web_widget) policies.
    const widgetPolicies = await pool.query<{ name: string }>(`SELECT polname AS name FROM pg_policy
      WHERE polrelid = 'public.web_widgets'::regclass ORDER BY 1`);
    expect(widgetPolicies.rows.map((row) => row.name)).toEqual(["admin_write", "tenant_read", "webchat_migration_owner"]);
  });

  it("[TEN-01] covers the web form tables (v2.4-f): forced RLS, admins write forms, only the worker writes drafts, token_hash worker-only", async () => {
    const { rows } = await pool.query(`
      SELECT c.relname AS name, c.relrowsecurity AND c.relforcerowsecurity AS forced,
        ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1) AS policies,
        has_table_privilege('bodhinox_app', c.oid, 'INSERT') OR has_table_privilege('bodhinox_app', c.oid, 'DELETE')
          OR has_any_column_privilege('bodhinox_app', c.oid, 'UPDATE') AS app_writes,
        has_table_privilege('bodhinox_worker', c.oid, 'INSERT') AS worker_inserts
      FROM pg_class c WHERE c.oid = ANY(ARRAY['web_forms','web_form_drafts']::regclass[]) ORDER BY 1`);
    expect(rows).toEqual([
      { name: "web_form_drafts", forced: true, policies: ["tenant_read", "worker_write"], app_writes: false, worker_inserts: true },
      { name: "web_forms", forced: true, policies: ["tenant_read", "tenant_write", "web_forms_migration_owner"], app_writes: true, worker_inserts: false },
    ]);
    const hash = await pool.query<{ app: boolean; worker: boolean }>(`
      SELECT has_column_privilege('bodhinox_app', 'web_form_drafts', 'token_hash', 'SELECT') AS app,
        has_column_privilege('bodhinox_worker', 'web_form_drafts', 'token_hash', 'SELECT') AS worker`);
    expect(hash.rows[0]).toEqual({ app: false, worker: true });
    const resolver = await pool.query<{ app: boolean; worker: boolean }>(`
      SELECT has_function_privilege('bodhinox_app', 'resolve_web_form(text)', 'EXECUTE') AS app,
        has_function_privilege('bodhinox_worker', 'resolve_web_form(text)', 'EXECUTE') AS worker`);
    expect(resolver.rows[0]).toEqual({ app: false, worker: true });
  });

  it("[TEN-01] covers the Mailchimp tables (v2.4-g): forced RLS, the app role writes neither, the key and data centre are worker-only", async () => {
    const { rows } = await pool.query(`
      SELECT c.relname AS name, c.relrowsecurity AND c.relforcerowsecurity AS forced,
        ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1) AS policies,
        (SELECT bool_and(pg_get_expr(p.polqual, p.polrelid) LIKE '%app_account_id()%') FROM pg_policy p WHERE p.polrelid = c.oid) AS scoped,
        has_table_privilege('bodhinox_app', c.oid, 'INSERT') OR has_table_privilege('bodhinox_app', c.oid, 'DELETE')
          OR has_any_column_privilege('bodhinox_app', c.oid, 'UPDATE') AS app_writes,
        has_table_privilege('bodhinox_worker', c.oid, 'INSERT') AS worker_inserts,
        has_any_column_privilege('bodhinox_auth', c.oid, 'SELECT') OR has_any_column_privilege('bodhinox_platform', c.oid, 'SELECT') AS others_read
      FROM pg_class c WHERE c.oid = ANY(ARRAY['email_tool_connections','email_tool_pushes']::regclass[]) ORDER BY 1`);
    const all = { forced: true, scoped: true, app_writes: false, worker_inserts: true, others_read: false };
    expect(rows).toEqual([
      { name: "email_tool_connections", ...all, policies: ["tenant_read", "worker_all"] },
      { name: "email_tool_pushes", ...all, policies: ["admin_read", "worker_all"] },
    ]);
    const secrets = await pool.query(`SELECT column_name AS name, has_column_privilege('bodhinox_app', 'email_tool_connections', column_name, 'SELECT') AS app,
        has_column_privilege('bodhinox_worker', 'email_tool_connections', column_name, 'SELECT') AS worker
      FROM unnest(ARRAY['credentials_enc','dc']) AS column_name ORDER BY 1`);
    expect(secrets.rows).toEqual(["credentials_enc", "dc"].map((name) => ({ name, app: false, worker: true })));
  });

  it("[TEN-01] covers the link page grid and click tables (v2.4-e2): forced RLS, admins choose, only the worker counts and fills the grid", async () => {
    const { rows } = await pool.query(`
      SELECT c.relname AS name, c.relrowsecurity AND c.relforcerowsecurity AS forced,
        ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1) AS policies,
        has_table_privilege('bodhinox_app', c.oid, 'INSERT') OR has_table_privilege('bodhinox_app', c.oid, 'DELETE') AS app_inserts,
        has_table_privilege('bodhinox_worker', c.oid, 'INSERT') AS worker_inserts
      FROM pg_class c WHERE c.oid = ANY(ARRAY['shop_link_page_grid_settings','shop_link_page_grid','shop_link_page_clicks']::regclass[]) ORDER BY 1`);
    expect(rows).toEqual([
      { name: "shop_link_page_clicks", forced: true, policies: ["tenant_read", "worker_write"], app_inserts: false, worker_inserts: true },
      { name: "shop_link_page_grid", forced: true, policies: ["admin_update", "tenant_read", "worker_write"], app_inserts: false, worker_inserts: true },
      { name: "shop_link_page_grid_settings", forced: true, policies: ["link_page_grid_migration_owner", "tenant_read", "tenant_write", "worker_update"], app_inserts: true, worker_inserts: false },
    ]);
    const columns = await pool.query<{ app_target: boolean; app_preview: boolean; app_refreshed: boolean; worker_enabled: boolean; worker_error: boolean }>(`
      SELECT has_column_privilege('bodhinox_app', 'shop_link_page_grid', 'target_key', 'UPDATE') AS app_target,
        has_column_privilege('bodhinox_app', 'shop_link_page_grid', 'preview_url', 'UPDATE') AS app_preview,
        has_column_privilege('bodhinox_app', 'shop_link_page_grid_settings', 'refreshed_at', 'UPDATE') AS app_refreshed,
        has_column_privilege('bodhinox_worker', 'shop_link_page_grid_settings', 'enabled', 'UPDATE') AS worker_enabled,
        has_column_privilege('bodhinox_worker', 'shop_link_page_grid_settings', 'error_code', 'UPDATE') AS worker_error`);
    expect(columns.rows[0]).toEqual({ app_target: true, app_preview: false, app_refreshed: false, worker_enabled: false, worker_error: true });
    const lookup = await pool.query<{ app: boolean; worker: boolean }>(`
      SELECT has_function_privilege('bodhinox_app', 'crm_accounts_for_link_page_grid()', 'EXECUTE') AS app,
        has_function_privilege('bodhinox_worker', 'crm_accounts_for_link_page_grid()', 'EXECUTE') AS worker`);
    expect(lookup.rows[0]).toEqual({ app: false, worker: true });
  });

  it("[TEN-01] covers shop_link_page's published flag and its public lookup (fix-h): forced RLS, only admins' role publishes, only the worker looks up", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AND c.relforcerowsecurity AS forced,
        ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1) AS policies,
        (SELECT p.polroles = ARRAY[c.relowner] AND p.polcmd = 'r' FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'shop_link_page_migration_owner') AS owner_reads_only,
        has_column_privilege('bodhinox_app', c.oid, 'published', 'UPDATE') AS app_publishes,
        has_any_column_privilege('bodhinox_worker', c.oid, 'UPDATE') OR has_table_privilege('bodhinox_worker', c.oid, 'INSERT') AS worker_writes,
        has_function_privilege('bodhinox_app', 'resolve_public_link_page(text)', 'EXECUTE') AS app_looks_up,
        has_function_privilege('bodhinox_auth', 'resolve_public_link_page(text)', 'EXECUTE') AS auth_looks_up,
        has_function_privilege('bodhinox_worker', 'resolve_public_link_page(text)', 'EXECUTE') AS worker_looks_up
      FROM pg_class c WHERE c.oid = 'shop_link_page'::regclass`);
    expect(rows).toEqual([{ forced: true, policies: ["shop_link_page_migration_owner", "tenant_read", "tenant_write"], owner_reads_only: true,
      app_publishes: true, worker_writes: false, app_looks_up: false, auth_looks_up: false, worker_looks_up: true }]);
  });

  it("[TEN-01] covers the IndiaMART tables (ie-g): forced RLS, the app role writes neither, the key is worker-only, only the worker lists due pulls", async () => {
    const { rows } = await pool.query(`
      SELECT c.relname AS name, c.relrowsecurity AND c.relforcerowsecurity AS forced,
        ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1) AS policies,
        (SELECT bool_and(pg_get_expr(p.polqual, p.polrelid) LIKE '%app_account_id()%') FROM pg_policy p
          WHERE p.polrelid = c.oid AND p.polname <> 'indiamart_migration_owner') AS scoped,
        has_table_privilege('bodhinox_app', c.oid, 'INSERT') OR has_table_privilege('bodhinox_app', c.oid, 'DELETE')
          OR has_any_column_privilege('bodhinox_app', c.oid, 'UPDATE') AS app_writes,
        has_table_privilege('bodhinox_worker', c.oid, 'INSERT') AS worker_inserts,
        has_any_column_privilege('bodhinox_auth', c.oid, 'SELECT') OR has_any_column_privilege('bodhinox_platform', c.oid, 'SELECT') AS others_read
      FROM pg_class c WHERE c.oid = ANY(ARRAY['indiamart_connections','indiamart_leads']::regclass[]) ORDER BY 1`);
    const all = { forced: true, scoped: true, app_writes: false, worker_inserts: true, others_read: false };
    expect(rows).toEqual([
      { name: "indiamart_connections", ...all, policies: ["indiamart_migration_owner", "tenant_read", "worker_all"] },
      { name: "indiamart_leads", ...all, policies: ["admin_read", "worker_all"] },
    ]);
    // The owner's policy (for the function below) reads only, and names no role a browser or the worker uses.
    const own = await pool.query(`SELECT p.polroles = ARRAY[c.relowner] AND p.polcmd = 'r' AS ok FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
      WHERE p.polname = 'indiamart_migration_owner'`);
    expect(own.rows).toEqual([{ ok: true }]);
    const secrets = await pool.query(`SELECT column_name AS name, has_column_privilege('bodhinox_app', 'indiamart_connections', column_name, 'SELECT') AS app,
        has_column_privilege('bodhinox_worker', 'indiamart_connections', column_name, 'SELECT') AS worker
      FROM unnest(ARRAY['credentials_enc','key_fingerprint']) AS column_name ORDER BY 1`);
    expect(secrets.rows).toEqual(["credentials_enc", "key_fingerprint"].map((name) => ({ name, app: false, worker: true })));
    const due = await pool.query(`SELECT prosecdef AS definer, proconfig AS config, has_function_privilege('bodhinox_app', oid, 'EXECUTE') AS app,
        has_function_privilege('bodhinox_auth', oid, 'EXECUTE') AS auth, has_function_privilege('bodhinox_worker', oid, 'EXECUTE') AS worker
      FROM pg_proc WHERE oid = 'indiamart_connections_due()'::regprocedure`);
    expect(due.rows).toEqual([{ definer: true, config: ["search_path=public, pg_temp"], app: false, auth: false, worker: true }]);
  });

  it("[TEN-01] covers the website pop-up tables (v2.2-f): forced RLS, admins write pop-ups, only the worker writes codes", async () => {
    const { rows } = await pool.query(`
      SELECT c.relname AS name, c.relrowsecurity AND c.relforcerowsecurity AS forced,
        ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1) AS policies,
        (SELECT bool_and(pg_get_expr(p.polqual, p.polrelid) LIKE '%app_account_id()%') FROM pg_policy p WHERE p.polrelid = c.oid) AS scoped,
        has_table_privilege('bodhinox_app', c.oid, 'INSERT') OR has_any_column_privilege('bodhinox_app', c.oid, 'UPDATE') AS app_writes,
        has_table_privilege('bodhinox_app', c.oid, 'DELETE') AS app_deletes,
        has_table_privilege('bodhinox_worker', c.oid, 'INSERT') AS worker_inserts,
        has_any_column_privilege('bodhinox_auth', c.oid, 'SELECT') OR has_any_column_privilege('bodhinox_platform', c.oid, 'SELECT') AS others_read
      FROM pg_class c WHERE c.oid = ANY(ARRAY['web_popups','web_popup_codes']::regclass[]) ORDER BY 1`);
    const all = { forced: true, scoped: true, app_deletes: false, others_read: false };
    expect(rows).toEqual([
      { name: "web_popup_codes", ...all, policies: ["admin_read", "worker_all"], app_writes: false, worker_inserts: true },
      { name: "web_popups", ...all, policies: ["admin_write", "tenant_read"], app_writes: true, worker_inserts: false },
    ]);
  });

  it("[TEN-01] covers the voice tables (ca1-a, ca1-b, ca1-d, ca2-a, ca2-b, ca3-a, ca3-b, ca3-d1, ca3-f, ca3-c): forced RLS, admins write settings, profiles, a line's label, agent and fallback, a request for a number, the two spending limits, the do-not-call list and complaints, agents write what they found in a call, only the worker writes the rest, no other role gets in", async () => {
    const { rows } = await pool.query(`
      SELECT c.relname AS name, c.relrowsecurity AND c.relforcerowsecurity AS forced,
        ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid AND polname NOT IN ('voice_line_lookup_owner','voice_call_sweep_owner','voice_call_unlink_owner','voice_call_tokens_lookup_owner',
          'voice_call_metrics_owner','voice_call_events_owner','voice_webhook_receipts_owner','voice_provider_checks_owner','voice_wallet_owner_read','voice_wallet_owner_insert','voice_wallet_owner_update',
          'voice_onboarding_owner_read','voice_onboarding_owner_insert','voice_onboarding_owner_update','voice_rules_owner_read','voice_rules_owner_insert','voice_rules_owner_update','voice_dial_owner_read') ORDER BY 1) AS policies,
        (SELECT bool_and(coalesce(pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid)) LIKE '%app_account_id()%') FROM pg_policy p
          WHERE p.polrelid = c.oid AND p.polname NOT IN ('voice_line_lookup_owner','voice_call_sweep_owner','voice_call_unlink_owner','voice_call_tokens_lookup_owner',
          'voice_call_metrics_owner','voice_call_events_owner','voice_webhook_receipts_owner','voice_provider_checks_owner','voice_wallet_owner_read','voice_wallet_owner_insert','voice_wallet_owner_update',
          'voice_onboarding_owner_read','voice_onboarding_owner_insert','voice_onboarding_owner_update','voice_rules_owner_read','voice_rules_owner_insert','voice_rules_owner_update','voice_dial_owner_read')) AS scoped,
        ARRAY(SELECT x FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) x WHERE has_table_privilege('bodhinox_app', c.oid, x)) AS app,
        ARRAY(SELECT x FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) x WHERE has_table_privilege('bodhinox_worker', c.oid, x)) AS worker,
        (SELECT bool_or(has_any_column_privilege(r, c.oid, 'SELECT,INSERT,UPDATE') OR has_table_privilege(r, c.oid, 'DELETE,TRUNCATE'))
          FROM unnest(ARRAY['bodhinox_auth','bodhinox_platform']) r) AS others
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname LIKE 'voice\\_%' ORDER BY 1`);
    const all = { forced: true, scoped: true, others: false }, written = { ...all, policies: ["tenant_read", "worker_rows"], app: ["SELECT"] };
    expect(rows).toEqual([
      { name: "voice_action_runs", ...written, worker: ["SELECT", "INSERT", "UPDATE", "DELETE"] },
      { name: "voice_agent_profiles", ...all, policies: ["admin_write", "tenant_read"], app: ["SELECT", "INSERT", "UPDATE", "DELETE"], worker: ["SELECT"] },
      // ca3-f: column grants, checked below. Nobody deletes a check; it goes with its call.
      { name: "voice_call_checks", ...all, policies: ["agent_insert", "agent_update", "tenant_read"], app: ["SELECT"], worker: [] },
      { name: "voice_call_events", ...written, worker: ["SELECT", "INSERT", "DELETE"] },
      { name: "voice_call_metrics", ...written, worker: ["SELECT", "INSERT", "UPDATE"] },
      { name: "voice_call_recordings", ...written, worker: ["SELECT", "INSERT", "UPDATE", "DELETE"] },
      // ca3-c: nobody can insert a call to make, and the app role has no right on it. The worker's column grants are checked below.
      { name: "voice_call_requests", ...all, policies: ["worker_delete", "worker_read", "worker_update"], app: [], worker: ["SELECT", "DELETE"] },
      { name: "voice_call_summaries", ...written, worker: ["SELECT", "INSERT", "DELETE"] },
      // Hashes of call tokens: members cannot even read them.
      { name: "voice_call_tokens", ...all, policies: ["worker_tenant"], app: [], worker: ["SELECT", "INSERT", "UPDATE", "DELETE"] },
      { name: "voice_call_turns", ...written, worker: ["SELECT", "INSERT", "DELETE"] },
      { name: "voice_calls", ...written, worker: ["SELECT", "INSERT", "UPDATE", "DELETE"] },
      { name: "voice_captured_fields", ...written, worker: ["SELECT", "INSERT", "UPDATE", "DELETE"] },
      // ca3-d1: column grants, checked below. The worker has no rights on a complaint, and cannot delete an entry of the list that still counts.
      { name: "voice_complaints", ...all, policies: ["admin_close", "admin_insert", "admin_read"], app: ["SELECT"], worker: [] },
      { name: "voice_dnc_entries", ...all, policies: ["admin_read", "admin_remove", "staff_insert", "worker_delete_removed", "worker_insert_heard", "worker_rows"], app: ["SELECT"], worker: ["SELECT", "DELETE"] },
      // No tenant data, so no workspace in its policy (ALLOWLIST above).
      { name: "voice_internal_receipts", ...all, scoped: false, policies: ["worker_rows"], app: [], worker: ["SELECT", "INSERT", "DELETE"] },
      // ca3-b: column grants, checked below. Nobody writes a declaration here, and the ids at the phone company are for the worker's eyes only.
      { name: "voice_line_declarations", ...all, policies: ["admin_read", "worker_read"], app: [], worker: [] },
      { name: "voice_line_requests", ...all, policies: ["admin_insert", "admin_read", "admin_update", "worker_rows"], app: ["SELECT"], worker: ["SELECT"] },
      // The app role holds column grants only on a line, checked below.
      { name: "voice_lines", ...all, policies: ["admin_update", "tenant_read", "worker_rows"], app: [], worker: ["SELECT", "INSERT", "UPDATE"] },
      { name: "voice_provider_accounts", ...all, policies: ["admin_read", "worker_rows"], app: [], worker: ["SELECT"] },
      { name: "voice_provider_checks", ...all, scoped: false, policies: ["worker_rows"], app: [], worker: ["SELECT", "INSERT", "UPDATE"] },
      // Column grants only: nobody but staff sees who set a price (ALLOWLIST above).
      { name: "voice_rate_cards", ...all, scoped: false, policies: ["price_read"], app: [], worker: [] },
      { name: "voice_settings", ...all, policies: ["admin_insert", "admin_update", "tenant_read"], app: ["SELECT", "INSERT", "UPDATE"], worker: ["SELECT"] },
      // ca3-d1: an owner's word, never changed.
      { name: "voice_terms_acceptances", ...all, policies: ["admin_read", "owner_insert", "worker_read"], app: ["SELECT"], worker: ["SELECT"] },
      // Money (ca3-a): admins read. Writes are column grants, checked below.
      { name: "voice_topups", ...all, policies: ["admin_read", "worker_rows"], app: ["SELECT"], worker: ["SELECT", "INSERT"] },
      { name: "voice_wallet_holds", ...all, policies: ["admin_read", "worker_rows"], app: ["SELECT"], worker: ["SELECT", "INSERT"] },
      { name: "voice_wallet_ledger", ...all, policies: ["admin_read", "worker_insert", "worker_read", "worker_rent"], app: ["SELECT"], worker: ["SELECT"] },
      { name: "voice_wallets", ...all, policies: ["admin_insert", "admin_read", "admin_update", "worker_rows"], app: ["SELECT"], worker: ["SELECT"] },
      { name: "voice_webhook_receipts", ...all, scoped: false, policies: ["worker_rows"], app: [], worker: ["SELECT", "INSERT", "UPDATE", "DELETE"] },
    ]);
    // balance_paise is in none of these lists: only the ledger's trigger moves it.
    const money = await pool.query(`
      SELECT c.relname AS name, r.role, x.privilege, array_agg(a.attname::text ORDER BY a.attname::text) AS columns
      FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      CROSS JOIN unnest(ARRAY['app','worker']) AS r(role) CROSS JOIN unnest(ARRAY['INSERT','UPDATE']) AS x(privilege)
      WHERE c.oid = ANY(ARRAY['voice_wallets','voice_wallet_ledger','voice_wallet_holds','voice_topups','voice_rate_cards',
        'voice_line_requests','voice_provider_accounts','voice_line_declarations','voice_dnc_entries','voice_complaints','voice_terms_acceptances','voice_call_checks','voice_call_requests']::regclass[])
        AND has_column_privilege('bodhinox_' || r.role, c.oid, a.attnum, x.privilege) AND NOT has_table_privilege('bodhinox_' || r.role, c.oid, x.privilege)
      GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`);
    expect(money.rows).toEqual([
      { name: "voice_call_checks", role: "app", privilege: "INSERT", columns: ["asked", "call_id", "captured", "checked_by", "opening_ok", "opt_out", "task", "written", "written_right"] },
      { name: "voice_call_checks", role: "app", privilege: "UPDATE", columns: ["asked", "captured", "checked_by", "opening_ok", "opt_out", "task", "written", "written_right"] },
      { name: "voice_call_requests", role: "worker", privilege: "UPDATE", columns: ["attempts", "call_id", "code", "ended_at", "next_at", "phone_number", "start_failures", "state", "updated_at"] },
      { name: "voice_complaints", role: "app", privilege: "INSERT", columns: ["call_id", "created_by", "kind", "source"] },
      { name: "voice_complaints", role: "app", privilege: "UPDATE", columns: ["closed_at", "result"] },
      { name: "voice_dnc_entries", role: "app", privilege: "INSERT", columns: ["call_id", "created_by", "phone_number", "source"] },
      { name: "voice_dnc_entries", role: "app", privilege: "UPDATE", columns: ["removed_at", "removed_by"] },
      { name: "voice_dnc_entries", role: "worker", privilege: "INSERT", columns: ["call_id", "phone_number", "source"] },
      { name: "voice_dnc_entries", role: "worker", privilege: "UPDATE", columns: ["erased_at"] },
      { name: "voice_line_requests", role: "app", privilege: "INSERT", columns: ["area", "created_by", "document_type", "emergency_ack_at", "label", "legal_name", "not_regulated_at"] },
      { name: "voice_line_requests", role: "app", privilege: "UPDATE", columns: ["cancelled_at"] },
      { name: "voice_line_requests", role: "worker", privilege: "UPDATE", columns: ["line_id", "status", "updated_at"] },
      { name: "voice_provider_accounts", role: "worker", privilege: "UPDATE", columns: ["checked_at", "kyc_status", "last_error"] },
      { name: "voice_terms_acceptances", role: "app", privilege: "INSERT", columns: ["accepted_by", "version"] },
      { name: "voice_topups", role: "worker", privilege: "UPDATE", columns: ["paid_at", "provider_order_id", "provider_payment_id", "status", "updated_at"] },
      { name: "voice_wallet_holds", role: "worker", privilege: "UPDATE", columns: ["amount_paise", "charged_paise", "reason", "seconds", "settled_at", "state"] },
      { name: "voice_wallet_ledger", role: "worker", privilege: "INSERT", columns: ["account_id", "amount_paise", "call_id", "entry_key", "kind", "line_id", "paise_per_minute", "period_start", "seconds", "topup_id"] },
      { name: "voice_wallets", role: "app", privilege: "INSERT", columns: ["account_id", "daily_cap_paise", "monthly_cap_paise", "updated_by"] },
      { name: "voice_wallets", role: "app", privilege: "UPDATE", columns: ["daily_cap_paise", "monthly_cap_paise", "updated_at", "updated_by"] },
      { name: "voice_wallets", role: "worker", privilege: "INSERT", columns: ["account_id"] },
      { name: "voice_wallets", role: "worker", privilege: "UPDATE", columns: ["updated_at"] },
    ]);
    const line = await pool.query(`
      SELECT array_agg(a.attname::text ORDER BY a.attname::text) FILTER (WHERE has_column_privilege('bodhinox_app', a.attrelid, a.attnum, 'UPDATE')) AS updates,
        array_agg(a.attname::text) FILTER (WHERE NOT has_column_privilege('bodhinox_app', a.attrelid, a.attnum, 'SELECT')) AS hidden,
        bool_or(has_column_privilege('bodhinox_app', a.attrelid, a.attnum, 'INSERT')) AS inserts
      FROM pg_attribute a WHERE a.attrelid = 'voice_lines'::regclass AND a.attnum > 0 AND NOT a.attisdropped`);
    expect(line.rows).toEqual([{ updates: ["agent_id", "fallback", "forward_number", "label", "release_requested_at", "release_requested_by"], hidden: ["sip_trunk_id", "sip_outbound_trunk_id"], inserts: false }]);
    // ca3-b: what each role may read of a workspace's place at the phone company and of a declaration.
    const read = await pool.query(`
      SELECT c.relname AS name, r.role, array_agg(a.attname::text ORDER BY a.attname::text) AS columns
      FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped CROSS JOIN unnest(ARRAY['app','worker']) AS r(role)
      WHERE c.oid = ANY(ARRAY['voice_provider_accounts','voice_line_declarations']::regclass[])
        AND has_column_privilege('bodhinox_' || r.role, c.oid, a.attnum, 'SELECT') AND NOT has_table_privilege('bodhinox_' || r.role, c.oid, 'SELECT')
      GROUP BY 1, 2 ORDER BY 1, 2`);
    expect(read.rows).toEqual([
      { name: "voice_line_declarations", role: "app", columns: ["account_id", "declared_on", "line_id", "withdrawn_at"] },
      { name: "voice_line_declarations", role: "worker", columns: ["account_id", "created_at", "declared_on", "id", "line_id", "reference", "withdrawn_at"] },
      { name: "voice_provider_accounts", role: "app", columns: ["account_id", "checked_at", "kyc_status"] },
    ]);
    // Where the table owner does not bypass RLS, its policies for the functions below only read, but for the one that lets a contact's
    // delete leave its calls behind (20270411210200), those that move a calling balance (20270420100000) and those of the staff's steps for a line (20270421100000) and of complaints and the do-not-call list (20270421100500).
    const own = await pool.query(`SELECT p.polname AS name FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
      WHERE p.polname IN ('voice_line_lookup_owner','voice_call_sweep_owner','voice_call_tokens_lookup_owner',
          'voice_call_metrics_owner','voice_call_events_owner','voice_webhook_receipts_owner','voice_provider_checks_owner','voice_wallet_owner_read','voice_onboarding_owner_read','voice_rules_owner_read','voice_dial_owner_read') AND NOT (p.polroles = ARRAY[c.relowner] AND p.polcmd = 'r')
        OR (p.polname IN ('voice_call_unlink_owner','voice_wallet_owner_update','voice_onboarding_owner_update','voice_rules_owner_update') AND NOT (p.polroles = ARRAY[c.relowner] AND p.polcmd = 'w'))
        OR (p.polname IN ('voice_wallet_owner_insert','voice_onboarding_owner_insert','voice_rules_owner_insert') AND NOT (p.polroles = ARRAY[c.relowner] AND p.polcmd = 'a'))`);
    expect(own.rows).toEqual([]);
    const lookups = await pool.query(`SELECT prosecdef AS definer, proconfig AS config, has_function_privilege('bodhinox_app', oid, 'EXECUTE') AS app,
        has_function_privilege('bodhinox_auth', oid, 'EXECUTE') OR has_function_privilege('bodhinox_platform', oid, 'EXECUTE') AS others,
        has_function_privilege('bodhinox_worker', oid, 'EXECUTE') AS worker
      FROM pg_proc WHERE oid IN ('crm_voice_line_for_inbound(text,text)'::regprocedure, 'crm_accounts_for_voice_sweep()'::regprocedure,
        'resolve_voice_call_claim(text)'::regprocedure, 'resolve_voice_call_token(text)'::regprocedure, 'voice_live_calls()'::regprocedure, 'crm_due_voice_dials(integer)'::regprocedure)`);
    const workerOnly = { definer: true, config: ["search_path=public, pg_temp"], app: false, others: false, worker: true };
    expect(lookups.rows).toEqual(Array(6).fill(workerOnly));
  });

  it("[TEN-01] covers the phone company's reports (ca1-d): forced RLS, the worker only, and nothing else can read what they say", async () => {
    const { rows } = await pool.query(`
      SELECT c.relname AS name, c.relrowsecurity AND c.relforcerowsecurity AS forced,
        ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid AND polroles <> ARRAY[c.relowner] ORDER BY 1) AS policies,
        (SELECT coalesce(bool_and(p.polcmd = 'r'), true) FROM pg_policy p WHERE p.polrelid = c.oid AND p.polroles = ARRAY[c.relowner]) AS owner_reads_only,
        ARRAY(SELECT x FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) x WHERE has_table_privilege('bodhinox_worker', c.oid, x)) AS worker,
        (SELECT bool_or(has_any_column_privilege(r, c.oid, 'SELECT,INSERT,UPDATE') OR has_table_privilege(r, c.oid, 'DELETE,TRUNCATE'))
          FROM unnest(ARRAY['bodhinox_app','bodhinox_auth','bodhinox_platform']) r) AS others
      FROM pg_class c WHERE c.oid = ANY(ARRAY['voice_webhook_receipts','voice_provider_checks']::regclass[]) ORDER BY 1`);
    const all = { forced: true, policies: ["worker_rows"], owner_reads_only: true, others: false };
    expect(rows).toEqual([
      { name: "voice_provider_checks", ...all, worker: ["SELECT", "INSERT", "UPDATE"] },
      { name: "voice_webhook_receipts", ...all, worker: ["SELECT", "INSERT", "UPDATE", "DELETE"] },
    ]);
  });

  it("[TEN-01] covers the reply time tables (v3.0-e): forced RLS, admins write only the setting, only the worker writes seconds and the cursor", async () => {
    const { rows } = await pool.query(`
      SELECT c.relname AS name, c.relrowsecurity AND c.relforcerowsecurity AS forced,
        ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1) AS policies,
        (SELECT bool_and(COALESCE(pg_get_expr(p.polqual, p.polrelid), 'app_account_id()') LIKE '%app_account_id()%'
            AND COALESCE(pg_get_expr(p.polwithcheck, p.polrelid), 'app_account_id()') LIKE '%app_account_id()%') FROM pg_policy p
          WHERE p.polrelid = c.oid AND p.polname <> 'reply_time_settings_owner') AS scoped,
        has_table_privilege('bodhinox_app', c.oid, 'SELECT') AS app_reads,
        has_table_privilege('bodhinox_app', c.oid, 'DELETE') AS app_deletes,
        ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0
          AND has_column_privilege('bodhinox_app', c.oid, a.attnum, 'UPDATE') ORDER BY 1) AS app_updates,
        ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0
          AND has_column_privilege('bodhinox_worker', c.oid, a.attnum, 'UPDATE') ORDER BY 1) AS worker_updates,
        has_any_column_privilege('bodhinox_app', c.oid, 'INSERT') AS app_inserts,
        has_table_privilege('bodhinox_worker', c.oid, 'INSERT') AS worker_inserts
      FROM pg_class c WHERE c.oid = ANY(ARRAY['analytics_reply_time_settings','first_reply_open_times']::regclass[]) ORDER BY 1`);
    expect(rows).toEqual([
      { name: "analytics_reply_time_settings", forced: true, scoped: true, app_reads: true, app_deletes: false,
        policies: ["app_insert", "app_update", "reply_time_settings_owner", "tenant_read", "worker_cursor"],
        app_updates: ["default_measure", "updated_at", "updated_by"], worker_updates: ["materialised_to"], app_inserts: true, worker_inserts: false },
      { name: "first_reply_open_times", forced: true, scoped: true, app_reads: true, app_deletes: false, policies: ["tenant_read", "worker_write"],
        app_updates: [], worker_updates: ["account_id", "conversation_id", "measured_at", "open_secs", "reply_at", "wait_at"], app_inserts: false, worker_inserts: true },
    ]);
    const list = await pool.query(`SELECT prosecdef AS definer, has_function_privilege('bodhinox_app', oid, 'EXECUTE') AS app,
        has_function_privilege('bodhinox_worker', oid, 'EXECUTE') AS worker
      FROM pg_proc WHERE oid = 'crm_accounts_measuring_reply_open_times()'::regprocedure`);
    expect(list.rows).toEqual([{ definer: true, app: false, worker: true }]);
  });

  it.each(["flow_wording_cursors", "flow_wording_stats"])("[TEN-01] covers %s (v2.4-i, left-c): forced RLS, members read, only the worker writes", async (table) => {
    const { rows } = await pool.query(`
      SELECT c.relname AS name, c.relrowsecurity AND c.relforcerowsecurity AS forced,
        ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1) AS policies,
        has_table_privilege('bodhinox_app', c.oid, 'SELECT') AS app_reads,
        has_table_privilege('bodhinox_app', c.oid, 'INSERT') OR has_table_privilege('bodhinox_app', c.oid, 'DELETE')
          OR has_any_column_privilege('bodhinox_app', c.oid, 'UPDATE') AS app_writes,
        has_table_privilege('bodhinox_worker', c.oid, 'INSERT') AS worker_inserts
      FROM pg_class c WHERE c.oid = $1::regclass`, [table]);
    expect(rows).toEqual([{ name: table, forced: true, policies: ["tenant_read", "worker_write"], app_reads: true, app_writes: false, worker_inserts: true }]);
  });

  it("[TEN-01] covers the booking app tables (v2.2-h): forced RLS, no hash or signing key for the app role, only the worker writes refs and looks up an address", async () => {
    const { rows } = await pool.query(`
      SELECT c.relname AS name, c.relrowsecurity AND c.relforcerowsecurity AS forced,
        ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1) AS policies,
        (SELECT bool_and(pg_get_expr(p.polqual, p.polrelid) LIKE '%app_account_id()%') FROM pg_policy p
          WHERE p.polrelid = c.oid AND p.polname <> 'external_booking_connections_migration_owner') AS scoped,
        has_table_privilege('bodhinox_app', c.oid, 'INSERT') AS app_inserts,
        has_table_privilege('bodhinox_worker', c.oid, 'INSERT') AS worker_inserts,
        has_any_column_privilege('bodhinox_auth', c.oid, 'SELECT') OR has_any_column_privilege('bodhinox_platform', c.oid, 'SELECT') AS others_read
      FROM pg_class c WHERE c.oid = ANY(ARRAY['external_booking_connections','external_booking_refs']::regclass[]) ORDER BY 1`);
    expect(rows).toEqual([
      { name: "external_booking_connections", forced: true, scoped: true, app_inserts: true, worker_inserts: false, others_read: false,
        policies: ["external_booking_connections_migration_owner", "tenant_read", "tenant_write", "worker_touch"] },
      { name: "external_booking_refs", forced: true, scoped: true, app_inserts: false, worker_inserts: true, others_read: false, policies: ["tenant_read", "worker_write"] },
    ]);
    const own = await pool.query(`SELECT p.polroles = ARRAY[c.relowner] AND p.polcmd = 'r' AS ok FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
      WHERE p.polname = 'external_booking_connections_migration_owner'`);
    expect(own.rows).toEqual([{ ok: true }]);
    const secrets = await pool.query(`SELECT column_name AS name, has_column_privilege('bodhinox_app', 'external_booking_connections', column_name, 'SELECT') AS app_reads,
        has_column_privilege('bodhinox_app', 'external_booking_connections', column_name, 'UPDATE') AS app_updates
      FROM unnest(ARRAY['signing_key_enc','token_hash']) AS column_name ORDER BY 1`);
    expect(secrets.rows).toEqual(["signing_key_enc", "token_hash"].map((name) => ({ name, app_reads: false, app_updates: false })));
    const find = await pool.query(`SELECT prosecdef AS definer, proconfig AS config, has_function_privilege('bodhinox_app', oid, 'EXECUTE') AS app,
        has_function_privilege('bodhinox_auth', oid, 'EXECUTE') AS auth, has_function_privilege('bodhinox_worker', oid, 'EXECUTE') AS worker
      FROM pg_proc WHERE oid = 'resolve_external_booking_connection(text)'::regprocedure`);
    expect(find.rows).toEqual([{ definer: true, config: ["search_path=public, pg_temp"], app: false, auth: false, worker: true }]);
  });

  it("[TEN-01] covers the template team limits (v3.1-d): forced RLS, a tenant policy, admins write, the worker only reads", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AND c.relforcerowsecurity AS forced,
        ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1) AS policies,
        (SELECT pg_get_expr(polwithcheck, polrelid) LIKE '%app_write_allowed(%admin%' FROM pg_policy WHERE polrelid = c.oid AND polname = 'tenant_write') AS admin_writes,
        has_table_privilege('bodhinox_app', c.oid, 'SELECT') AND has_table_privilege('bodhinox_app', c.oid, 'INSERT') AS app,
        has_table_privilege('bodhinox_worker', c.oid, 'SELECT') AS worker_reads,
        has_table_privilege('bodhinox_worker', c.oid, 'INSERT') OR has_table_privilege('bodhinox_worker', c.oid, 'DELETE')
          OR has_any_column_privilege('bodhinox_worker', c.oid, 'UPDATE') AS worker_writes
      FROM pg_class c WHERE c.oid = 'template_team_limits'::regclass`);
    expect(rows).toEqual([{ forced: true, policies: ["tenant_read", "tenant_write"], admin_writes: true, app: true, worker_reads: true, worker_writes: false }]);
  });

  it("[OPS-01] worker_heartbeats is writable by the worker role only", async () => {
    const id = `rls-sweep-${process.pid}-${Date.now()}`;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE bodhinox_worker");
      await client.query(`INSERT INTO worker_heartbeats(worker_id, started_at, beat_at) VALUES ($1, now(), now())
        ON CONFLICT (worker_id) DO UPDATE SET beat_at = EXCLUDED.beat_at`, [id]);
      expect((await client.query("SELECT count(*)::int AS n FROM worker_heartbeats WHERE worker_id = $1", [id])).rows[0].n).toBe(1);
      await expect(client.query("DELETE FROM worker_heartbeats WHERE worker_id = $1", [id])).rejects.toThrow(/permission denied/);
      await client.query("ROLLBACK");
      for (const role of ["bodhinox_app", "bodhinox_auth", "bodhinox_platform"]) {
        await client.query("BEGIN");
        await client.query(`SET LOCAL ROLE ${role}`);
        await expect(client.query("SELECT 1 FROM worker_heartbeats LIMIT 1"), role).rejects.toThrow(/permission denied/);
        await client.query("ROLLBACK");
      }
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });

  it("[TEN-01] Google Calendar tables: forced row security, the token is for the worker only (v2.2-g)", async () => {
    const { rows } = await pool.query(`SELECT c.relname AS name, c.relrowsecurity AND c.relforcerowsecurity AS forced,
        (SELECT array_agg(p.polname::text ORDER BY p.polname) FROM pg_policy p WHERE p.polrelid = c.oid) AS policies,
        has_any_column_privilege('bodhinox_app', c.oid, 'INSERT') AS app_inserts, has_any_column_privilege('bodhinox_app', c.oid, 'UPDATE') AS app_updates,
        has_table_privilege('bodhinox_app', c.oid, 'DELETE') AS app_deletes, has_table_privilege('bodhinox_worker', c.oid, 'UPDATE') AS worker_updates,
        has_any_column_privilege('bodhinox_auth', c.oid, 'SELECT') OR has_any_column_privilege('bodhinox_platform', c.oid, 'SELECT') AS others_read
      FROM pg_class c WHERE c.oid = ANY(ARRAY['calendar_connections','appointment_calendar_events']::regclass[]) ORDER BY 1`);
    expect(rows).toEqual([
      { name: "appointment_calendar_events", forced: true, app_inserts: false, app_updates: false, app_deletes: false, worker_updates: true, others_read: false,
        policies: ["tenant_read", "worker_write"] },
      { name: "calendar_connections", forced: true, app_inserts: true, app_updates: false, app_deletes: true, worker_updates: true, others_read: false,
        policies: ["calendar_connections_migration_owner", "own_delete", "own_write", "tenant_read", "worker_write"] },
    ]);
    const token = await pool.query(`SELECT has_column_privilege('bodhinox_app', 'calendar_connections', 'refresh_token_encrypted', 'SELECT') AS app,
      has_column_privilege('bodhinox_worker', 'calendar_connections', 'refresh_token_encrypted', 'SELECT') AS worker`);
    expect(token.rows).toEqual([{ app: false, worker: true }]);
    // The one cross-tenant question: does another connection still use this Google account. Yes or no, to the worker only.
    const owner = await pool.query(`SELECT p.polroles = ARRAY[c.relowner] AND p.polcmd = 'r' AS ok FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
      WHERE p.polname = 'calendar_connections_migration_owner'`);
    expect(owner.rows).toEqual([{ ok: true }]);
    const used = await pool.query(`SELECT prosecdef AS definer, prorettype::regtype::text AS returns, has_function_privilege('bodhinox_app', oid, 'EXECUTE') AS app,
        has_function_privilege('bodhinox_auth', oid, 'EXECUTE') AS auth, has_function_privilege('bodhinox_worker', oid, 'EXECUTE') AS worker
      FROM pg_proc WHERE oid = 'google_calendar_account_in_use(text)'::regprocedure`);
    expect(used.rows).toEqual([{ definer: true, returns: "boolean", app: false, auth: false, worker: true }]);
  });
});
