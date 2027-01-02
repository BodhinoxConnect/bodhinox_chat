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
  sms_kept_opt_outs: { reason: "SMS opt-outs that outlive their contact (one-way code of the number and a time), owner policy only: written and read by the triggers on contacts, nobody else", appAccess: "none" },
  support_link_receipts: { reason: "Khaga Support link: inbound SOP event ids (dedupe, kept 30 days) before a workspace is resolved, worker only", appAccess: "none" },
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

  it("[TEN-01] covers private saved replies and template stars (A02): a restrictive owner policy for app and worker, own rows only, no worker access", async () => {
    const { rows: [policy] } = await pool.query(`
      SELECT p.polpermissive AS permissive, p.polcmd::text AS cmd, pg_get_expr(p.polqual, p.polrelid) AS using, pg_get_expr(p.polwithcheck, p.polrelid) AS checks,
        ARRAY(SELECT rolname::text FROM pg_roles WHERE oid = ANY(p.polroles) ORDER BY 1) AS roles
      FROM pg_policy p WHERE p.polrelid = 'quick_replies'::regclass AND p.polname = 'own_or_shared'`);
    const own = "((owner_user_id IS NULL) OR (owner_user_id = app_user_id()))";
    expect(policy).toEqual({ permissive: false, cmd: "*", using: own, checks: own, roles: ["bodhinox_app", "bodhinox_worker"] });
    // No other role reaches the table around the policy.
    const { rows: grants } = await pool.query(`SELECT DISTINCT grantee::text FROM information_schema.table_privileges
      WHERE table_schema = 'public' AND table_name = 'quick_replies' AND grantee LIKE ANY(ARRAY['bodhinox%','PUBLIC']) ORDER BY 1`);
    expect(grants.map((row) => row.grantee)).toEqual(["bodhinox_app", "bodhinox_worker"]);
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
        (SELECT array_agg(pg_get_expr(p.polqual, p.polrelid)) FROM pg_policy p WHERE p.polrelid = c.oid) AS policies,
        (SELECT array_agg(x) FROM unnest(ARRAY['DELETE','INSERT','SELECT','UPDATE']) x WHERE has_table_privilege('bodhinox_app', c.oid, x)) AS app,
        has_any_column_privilege('bodhinox_worker', c.oid, 'SELECT,INSERT,UPDATE') AS worker
      FROM pg_class c WHERE c.oid = 'template_member_state'::regclass`);
    expect(rows).toEqual([{ rls: true, forced: true, policies: ["((account_id = app_account_id()) AND (user_id = app_user_id()))"], app: ["INSERT", "SELECT"], worker: false }]);
  });

  it("[TEN-01] covers closing reasons (A04): forced RLS, tenant policies, nobody deletes one, the worker only reads", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
        (SELECT bool_and(coalesce(pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid)) LIKE '%app_account_id()%') FROM pg_policy p WHERE p.polrelid = c.oid) AS scoped,
        (SELECT bool_and(pg_get_expr(p.polwithcheck, p.polrelid) LIKE '%app_write_allowed(''admin''::text)%') FROM pg_policy p WHERE p.polrelid = c.oid AND p.polcmd <> 'r') AS admin_writes,
        (SELECT array_agg(a.attname::text ORDER BY a.attname::text) FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          AND has_column_privilege('bodhinox_app', c.oid, a.attnum, 'UPDATE')) AS app_columns,
        has_table_privilege('bodhinox_app', c.oid, 'DELETE') OR has_table_privilege('bodhinox_worker', c.oid, 'DELETE') AS deletes,
        has_any_column_privilege('bodhinox_worker', c.oid, 'INSERT,UPDATE') AS worker_writes
      FROM pg_class c WHERE c.oid = 'public.conversation_close_reasons'::regclass`);
    expect(rows).toEqual([{ rls: true, forced: true, scoped: true, admin_writes: true, app_columns: ["archived_at", "name", "position"], deletes: false, worker_writes: false }]);
  });

  it("[TEN-01] covers inbox rules (A04): forced RLS, tenant policies, only admins read or write, never inserted as enabled, the worker only reads", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
        (SELECT bool_and(e LIKE '%app_account_id()%' AND e LIKE '%app_write_allowed(''admin''::text)%') FROM pg_policy p,
          LATERAL (SELECT coalesce(pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid)) AS e) x WHERE p.polrelid = c.oid) AS scoped_admin,
        (SELECT bool_and(pg_get_expr(p.polwithcheck, p.polrelid) LIKE '%app_account_id()%') FROM pg_policy p WHERE p.polrelid = c.oid AND p.polcmd IN ('a','w')) AS writes_scoped,
        (SELECT array_agg(a.attname::text ORDER BY a.attname::text) FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          AND has_column_privilege('bodhinox_app', c.oid, a.attnum, 'INSERT')) AS insert_columns,
        (SELECT array_agg(a.attname::text ORDER BY a.attname::text) FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          AND has_column_privilege('bodhinox_app', c.oid, a.attnum, 'UPDATE')) AS update_columns,
        has_any_column_privilege('bodhinox_worker', c.oid, 'INSERT,UPDATE') OR has_table_privilege('bodhinox_worker', c.oid, 'DELETE') AS worker_writes
      FROM pg_class c WHERE c.oid = 'public.inbox_rules'::regclass`);
    expect(rows).toEqual([{ rls: true, forced: true, scoped_admin: true, writes_scoped: true,
      insert_columns: ["account_id", "conditions", "label_id", "name", "position", "result"],
      update_columns: ["conditions", "enabled", "label_id", "name", "position", "result", "updated_at"], worker_writes: false }]);
  });

  it("[TEN-01] covers the automation settings (A06): forced RLS, tenant policies, only admins write, nobody deletes, the worker only reads", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
        (SELECT bool_and(coalesce(pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid)) LIKE '%app_account_id()%') FROM pg_policy p WHERE p.polrelid = c.oid) AS scoped,
        (SELECT bool_and(pg_get_expr(p.polwithcheck, p.polrelid) LIKE '%app_account_id()%' AND pg_get_expr(p.polwithcheck, p.polrelid) LIKE '%app_write_allowed(''admin''::text)%')
          FROM pg_policy p WHERE p.polrelid = c.oid AND p.polcmd <> 'r') AS admin_writes,
        (SELECT array_agg(a.attname::text ORDER BY a.attname::text) FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          AND has_column_privilege('bodhinox_app', c.oid, a.attnum, 'UPDATE')) AS app_columns,
        has_table_privilege('bodhinox_app', c.oid, 'DELETE') OR has_table_privilege('bodhinox_worker', c.oid, 'DELETE') AS deletes,
        has_any_column_privilege('bodhinox_worker', c.oid, 'INSERT,UPDATE') AS worker_writes
      FROM pg_class c WHERE c.oid = 'public.automation_settings'::regclass`);
    expect(rows).toEqual([{ rls: true, forced: true, scoped: true, admin_writes: true,
      app_columns: ["flow_order", "keyword_replies_changed_at", "keyword_replies_changed_by", "keyword_replies_off"], deletes: false, worker_writes: false }]);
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

  it("[TEN-01] covers tasks (v1.3-h, v1.3-i): forced RLS, a tenant policy, and no role rewrites what a task is about or that it was about a chat", async () => {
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
      app_columns: ["assigned_to", "due_at", "note", "remind_at", "reminded_at", "status", "title", "updated_at"], worker_columns: ["closing_date", "note", "reminded_at", "status", "updated_at"] }]);
  });

  it("[TEN-01] covers customer tickets (v2.2-d): forced RLS, tenant policies, a fixed number and links, an append-only history, the worker only reads, erases, (v2.2-e) stamps the due marks and (backlog 179) adds the tickets of flows", async () => {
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
      { name: "ticket_counters", ...all, policies: ["tenant_read", "tenant_write", "worker_number"], app: ["INSERT", "SELECT"], app_updates: ["next_number"], worker: ["INSERT", "SELECT"], worker_updates: ["next_number"] },
      { name: "ticket_events", ...all, policies: ["tenant_insert", "tenant_read", "worker_insert"], app: ["INSERT", "SELECT"], app_updates: null, worker: ["SELECT"] },
      // tickets_migration_owner: the owner of customer_tickets_due_accounts() only, so it is the one policy that is not tenant scoped.
      { name: "tickets", ...all, scoped: false, policies: ["tenant_read", "tenant_write", "tickets_migration_owner", "worker_due_marks", "worker_erase", "worker_insert"], app: ["INSERT", "SELECT"],
        app_updates: ["assigned_to", "closed_at", "description", "due_alert_at", "due_alert_sent_at", "due_at", "overdue_marked_at", "priority", "solved_at", "status", "subject", "team_id", "updated_at"],
        worker: ["DELETE", "SELECT"], worker_updates: ["due_alert_sent_at", "overdue_marked_at"] },
    ]);
    // Backlog 179: the worker inserts by column, so never a status, a time or another workspace's id; its policy asks for a source_key.
    const { rows: inserts } = await pool.query(`SELECT c.relname::text AS name, array_agg(a.attname::text ORDER BY a.attname::text) AS columns
      FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      WHERE c.oid = ANY(ARRAY['tickets','ticket_events']::regclass[]) AND has_column_privilege('bodhinox_worker', c.oid, a.attnum, 'INSERT') GROUP BY 1 ORDER BY 1`);
    expect(inserts).toEqual([
      { name: "ticket_events", columns: ["actor_id", "from_value", "kind", "ticket_id", "to_value"] },
      { name: "tickets", columns: ["assigned_to", "contact_id", "conversation_id", "created_by", "description", "due_alert_at", "due_at", "message_id", "number", "priority", "source_key", "subject", "team_id"] },
    ]);
    const { rows: [added] } = await pool.query("SELECT pg_get_expr(polwithcheck, polrelid) AS rule FROM pg_policy WHERE polrelid = 'tickets'::regclass AND polname = 'worker_insert'");
    expect(added.rule).toBe("((account_id = app_account_id()) AND (source_key IS NOT NULL))");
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

  it("[TEN-01] covers saved contact views (A07): forced RLS, one policy on workspace and member, nothing for the other roles", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
        (SELECT array_agg(x ORDER BY x) FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) x WHERE has_table_privilege('bodhinox_app', c.oid, x)) AS app,
        (SELECT array_agg(a.attname::text ORDER BY a.attname::text) FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          AND has_column_privilege('bodhinox_app', c.oid, a.attnum, 'UPDATE')) AS app_updates,
        (SELECT bool_or(has_any_column_privilege(r, c.oid, p) OR has_table_privilege(r, c.oid, 'DELETE'))
          FROM unnest(ARRAY['bodhinox_worker','bodhinox_auth','bodhinox_platform']) r, unnest(ARRAY['SELECT','INSERT','UPDATE']) p) AS others
      FROM pg_class c WHERE c.oid = 'public.contact_views'::regclass`);
    expect(rows).toEqual([{ rls: true, forced: true, app: ["DELETE", "INSERT", "SELECT"], app_updates: ["name", "position", "view"], others: false }]);
    const { rows: policies } = await pool.query(`SELECT polname::text AS name, polcmd::text AS cmd, polroles::regrole[]::text AS roles, pg_get_expr(polqual, polrelid) AS seen,
      pg_get_expr(polqual, polrelid) = pg_get_expr(polwithcheck, polrelid) AS same FROM pg_policy WHERE polrelid = 'contact_views'::regclass`);
    expect(policies).toEqual([{ name: "own_rows", cmd: "*", roles: "{bodhinox_app}", same: true,
      seen: "((account_id = app_account_id()) AND (user_id = app_user_id()))" }]);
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
      { name: "chat_links", forced: true, app_updates: ["archived_at", "assign_mode", "assign_to", "name", "prefill", "tag_id", "updated_at", "web_url", "whatsapp_config_id"],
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

  it("[TEN-01] covers the bulk contact updates (v3.2-e): forced RLS, the worker role only", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AND c.relforcerowsecurity AS forced,
        ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1) AS policies,
        (SELECT bool_and(pg_get_expr(p.polqual, p.polrelid) LIKE '%app_account_id()%' AND pg_get_expr(p.polwithcheck, p.polrelid) LIKE '%app_account_id()%')
          FROM pg_policy p WHERE p.polrelid = c.oid) AS scoped,
        (SELECT array_agg(r ORDER BY r) FROM unnest(ARRAY['bodhinox_app','bodhinox_auth','bodhinox_platform','bodhinox_worker']) r
          WHERE has_any_column_privilege(r, c.oid, 'SELECT,INSERT,UPDATE') OR has_table_privilege(r, c.oid, 'DELETE,TRUNCATE')) AS can_use
      FROM pg_class c WHERE c.oid = 'api_contact_jobs'::regclass`);
    expect(rows).toEqual([{ forced: true, policies: ["worker_all"], scoped: true, can_use: ["bodhinox_worker"] }]);
  });

  it("[TEN-01] covers the confirmations of prepared sends (backlog 290): forced RLS, the worker role only", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AND c.relforcerowsecurity AS forced,
        (SELECT bool_and(pg_get_expr(p.polqual, p.polrelid) LIKE '%app_account_id()%' AND pg_get_expr(p.polwithcheck, p.polrelid) LIKE '%app_account_id()%')
          FROM pg_policy p WHERE p.polrelid = c.oid) AS scoped,
        (SELECT array_agg(r ORDER BY r) FROM unnest(ARRAY['bodhinox_app','bodhinox_auth','bodhinox_platform','bodhinox_worker']) r
          WHERE has_any_column_privilege(r, c.oid, 'SELECT,INSERT,UPDATE') OR has_table_privilege(r, c.oid, 'DELETE,TRUNCATE')) AS can_use
      FROM pg_class c WHERE c.oid = 'api_send_confirmations'::regclass`);
    expect(rows).toEqual([{ forced: true, scoped: true, can_use: ["bodhinox_worker"] }]);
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
      FROM pg_class c WHERE c.oid = ANY(ARRAY['contact_nudges','shop_product_pairs','shop_product_views']::regclass[]) ORDER BY 1`);
    expect(rows).toEqual([{ name: "contact_nudges", forced: true, app_reads: true, app_writes: false },
      { name: "shop_product_pairs", forced: true, app_reads: true, app_writes: false },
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

  it("[TEN-01] covers the posts given to the line (backlog 270): forced RLS, members read, only the worker inserts, nobody updates or deletes", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AND c.relforcerowsecurity AS forced,
        ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1) AS policies,
        has_table_privilege('bodhinox_app', c.oid, 'SELECT') AS app_reads,
        has_table_privilege('bodhinox_app', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE') AS app_writes,
        has_table_privilege('bodhinox_worker', c.oid, 'INSERT') AS worker_inserts,
        has_table_privilege('bodhinox_worker', c.oid, 'UPDATE,DELETE,TRUNCATE') AS worker_changes,
        has_function_privilege('bodhinox_app', 'crm_instagram_next_post_accounts()', 'EXECUTE') AS app_lists,
        has_function_privilege('bodhinox_worker', 'crm_instagram_next_post_accounts()', 'EXECUTE') AS worker_lists
      FROM pg_class c WHERE c.oid = 'instagram_next_post_bindings'::regclass`);
    expect(rows).toEqual([{ forced: true, policies: ["tenant_read", "worker_insert"], app_reads: true, app_writes: false,
      worker_inserts: true, worker_changes: false, app_lists: false, worker_lists: true }]);
  });

  it("[TEN-01] covers the public reply turns (v3.3-a): forced RLS, members read, only the worker writes and it never deletes; the app role reads the minimum", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AND c.relforcerowsecurity AS forced,
        ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1) AS policies,
        (SELECT bool_and(coalesce(pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid)) LIKE '%app_account_id()%')
          FROM pg_policy p WHERE p.polrelid = c.oid) AS scoped,
        has_table_privilege('bodhinox_app', c.oid, 'SELECT') AS app_reads,
        has_table_privilege('bodhinox_app', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE') AS app_writes,
        has_table_privilege('bodhinox_worker', c.oid, 'INSERT') AND has_table_privilege('bodhinox_worker', c.oid, 'UPDATE') AS worker_writes,
        has_table_privilege('bodhinox_worker', c.oid, 'DELETE,TRUNCATE') AS worker_deletes,
        has_table_privilege('bodhinox_auth', c.oid, 'SELECT') OR has_table_privilege('bodhinox_platform', c.oid, 'SELECT') AS others_read,
        has_column_privilege('bodhinox_app', 'instagram_accounts', 'public_reply_min_wordings', 'SELECT') AS app_reads_minimum,
        has_column_privilege('bodhinox_app', 'instagram_accounts', 'public_reply_min_wordings', 'UPDATE') AS app_writes_minimum
      FROM pg_class c WHERE c.oid = 'instagram_public_reply_cursors'::regclass`);
    expect(rows).toEqual([{ forced: true, policies: ["tenant_read", "worker_insert", "worker_update"], scoped: true, app_reads: true, app_writes: false,
      worker_writes: true, worker_deletes: false, others_read: false, app_reads_minimum: true, app_writes_minimum: false }]);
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

  it("[TEN-01] covers the deal steps the AI may take (v3.4-d): forced RLS, members read, admins add and delete, the worker only reads", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AND c.relforcerowsecurity AS forced, ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1) AS policies,
        (SELECT bool_and(pg_get_expr(COALESCE(p.polqual, p.polwithcheck), p.polrelid) LIKE '%app_account_id()%') FROM pg_policy p WHERE p.polrelid = c.oid) AS scoped,
        ARRAY(SELECT r || ' ' || p FROM unnest(ARRAY['bodhinox_app','bodhinox_auth','bodhinox_platform','bodhinox_worker']) r,
          unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) p WHERE has_table_privilege(r, c.oid, p) ORDER BY 1) AS granted
      FROM pg_class c WHERE c.oid = 'ai_deal_moves'::regclass`);
    expect(rows).toEqual([{ forced: true, policies: ["admin_delete", "admin_insert", "tenant_read"], scoped: true,
      granted: ["bodhinox_app DELETE", "bodhinox_app INSERT", "bodhinox_app SELECT", "bodhinox_worker SELECT"] }]);
  });

  it("[TEN-01] covers the CRM values the AI proposes (v3.4-e): forced RLS, agents read and decide as themselves, only the worker inserts", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AND c.relforcerowsecurity AS forced, ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1) AS policies,
        (SELECT bool_and(pg_get_expr(p.polqual, p.polrelid) LIKE '%app_account_id()%') FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname <> 'ai_retention_owner') AS scoped,
        (SELECT bool_and(pg_get_expr(p.polqual, p.polrelid) LIKE '%app_write_allowed(%agent%') FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname LIKE 'agent%') AS agents_only,
        ARRAY(SELECT r || ' ' || p FROM unnest(ARRAY['bodhinox_app','bodhinox_auth','bodhinox_platform','bodhinox_worker']) r,
          unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) p WHERE has_table_privilege(r, c.oid, p) ORDER BY 1) AS granted,
        ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND has_column_privilege('bodhinox_app', c.oid, a.attnum, 'UPDATE') ORDER BY 1) AS app_updates,
        (SELECT bool_and(convalidated) FROM pg_constraint WHERE conrelid = c.oid) AS valid
      FROM pg_class c WHERE c.oid = 'ai_crm_proposals'::regclass`);
    expect(rows).toEqual([{ forced: true, policies: ["agent_decide", "agent_read", "ai_retention_owner", "worker_all"], scoped: true, agents_only: true,
      granted: ["bodhinox_app SELECT", "bodhinox_worker DELETE", "bodhinox_worker INSERT", "bodhinox_worker SELECT", "bodhinox_worker UPDATE"],
      app_updates: ["code", "decided_at", "decided_by", "status", "updated_at"], valid: true }]);
  });

  it("[TEN-01] covers the CRM tables (v2.1-d): forced RLS, credentials for the worker only, and the app role changes eleven settings (v3.4-e: ai_write_fields; v3.4-d: ai_read_fields; v2.1-h: display_fields; v2.1-i: log_chats, log_ai_summaries; v2.1-k: chat_link_field; v2.1-j: log_calls, call_recording_links; left-b: push_contact_changes) and a log row's state", async () => {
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
      { name: "crm_connections", ...all, policies: ["admin_update", "crm_migration_owner", "tenant_read", "worker_all"], app_updates: ["ai_read_fields", "ai_write_fields", "call_recording_links", "chat_link_field", "display_fields", "field_map", "log_ai_summaries", "log_calls", "log_chats", "push_contact_changes", "push_new_contacts"] },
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

  it("[TEN-01] covers the CleverTap tables (backlog 276): forced RLS, the app role writes none, passcode, secret and values are worker-only", async () => {
    const { rows } = await pool.query(`
      SELECT c.relname AS name, c.relrowsecurity AND c.relforcerowsecurity AS forced,
        (SELECT bool_and(COALESCE(pg_get_expr(p.polqual, p.polrelid), '') LIKE '%app_account_id()%') FROM pg_policy p
          WHERE p.polrelid = c.oid AND p.polname <> 'clevertap_migration_owner') AS scoped,
        has_table_privilege('bodhinox_app', c.oid, 'INSERT') OR has_table_privilege('bodhinox_app', c.oid, 'DELETE')
          OR has_any_column_privilege('bodhinox_app', c.oid, 'UPDATE') AS app_writes,
        ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0
          AND NOT has_column_privilege('bodhinox_app', c.oid, a.attnum, 'SELECT') AND has_any_column_privilege('bodhinox_app', c.oid, 'SELECT') ORDER BY 1) AS hidden,
        has_any_column_privilege('bodhinox_app', c.oid, 'SELECT') AS app_reads,
        has_any_column_privilege('bodhinox_auth', c.oid, 'SELECT') OR has_any_column_privilege('bodhinox_platform', c.oid, 'SELECT') AS others_read
      FROM pg_class c WHERE c.relname LIKE 'clevertap%' AND c.relkind = 'r' ORDER BY 1`);
    const all = { forced: true, scoped: true, app_writes: false, others_read: false };
    expect(rows).toEqual([
      { name: "clevertap_connections", ...all, app_reads: true, hidden: ["hook_secret_hash", "passcode_enc"] },
      { name: "clevertap_deletions", ...all, app_reads: false, hidden: [] },
      { name: "clevertap_outbox", ...all, app_reads: false, hidden: [] },
      { name: "clevertap_receipts", ...all, app_reads: true, hidden: ["dedupe_key", "fields"] },
    ]);
    const fns = await pool.query(`SELECT p.proname AS name, has_function_privilege('bodhinox_app', p.oid, 'EXECUTE') AS app,
      has_function_privilege('bodhinox_worker', p.oid, 'EXECUTE') AS worker FROM pg_proc p WHERE p.proname IN ('clevertap_hook','clevertap_due','clevertap_collect') ORDER BY 1`);
    expect(fns.rows).toEqual([{ name: "clevertap_collect", app: false, worker: false }, { name: "clevertap_due", app: false, worker: true },
      { name: "clevertap_hook", app: false, worker: true }]);
  });

  it("[TEN-01] covers the SMS tables (v2.3-a): forced RLS, the provider key is worker-only, only the worker resolves a connection", async () => {
    const { rows } = await pool.query(`
      SELECT c.relname AS name, c.relrowsecurity AND c.relforcerowsecurity AS forced,
        ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1) AS policies,
        (SELECT bool_and(pg_get_expr(COALESCE(p.polqual, p.polwithcheck), p.polrelid) LIKE '%app_account_id()%') FROM pg_policy p
          WHERE p.polrelid = c.oid AND p.polname <> 'sms_connections_migration_owner') AS scoped,
        has_table_privilege('bodhinox_app', c.oid, 'INSERT') AS app_inserts, has_table_privilege('bodhinox_app', c.oid, 'DELETE') AS app_deletes,
        ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0
          AND has_column_privilege('bodhinox_app', c.oid, a.attnum, 'UPDATE') ORDER BY 1) AS app_updates,
        has_any_column_privilege('bodhinox_auth', c.oid, 'SELECT') OR has_any_column_privilege('bodhinox_platform', c.oid, 'SELECT') AS others_read
      FROM pg_class c WHERE c.oid = ANY(ARRAY['sms_connections','sms_senders','sms_templates','sms_messages']::regclass[]) ORDER BY 1`);
    const all = { forced: true, scoped: true, app_deletes: false, others_read: false };
    const written = ["admin_insert", "admin_update", "tenant_read"];
    expect(rows).toEqual([
      { name: "sms_connections", ...all, policies: ["sms_connections_migration_owner", "tenant_read", "worker_all"], app_inserts: false, app_updates: [] },
      { name: "sms_messages", ...all, policies: ["admin_mark_not_sent", "admin_mark_sent", "admin_read", "worker_all"], app_inserts: false, app_updates: ["accepted_at", "reason_code", "status"] },
      { name: "sms_senders", ...all, policies: written, app_inserts: true, app_updates: ["archived_at", "use"] },
      { name: "sms_templates", ...all, policies: [...written, "worker_update"], app_inserts: true, app_updates: expect.any(Array) },
    ]);
    const { rows: [key] } = await pool.query(`SELECT has_column_privilege('bodhinox_app', 'sms_connections', 'credentials_enc', 'SELECT') AS app,
      has_column_privilege('bodhinox_worker', 'sms_connections', 'credentials_enc', 'SELECT') AS worker,
      has_function_privilege('bodhinox_app', 'resolve_sms_connection(uuid)', 'EXECUTE') AS app_resolves,
      has_function_privilege('bodhinox_worker', 'resolve_sms_connection(uuid)', 'EXECUTE') AS worker_resolves`);
    expect(key).toEqual({ app: false, worker: true, app_resolves: false, worker_resolves: true });
  });

  it("[TEN-01] covers the Facebook Pages (v2.3-f): forced RLS, the Page token is worker-only, the app role writes nothing, only the worker resolves a Page", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AND c.relforcerowsecurity AS forced, ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1) AS policies,
        (SELECT bool_and(pg_get_expr(COALESCE(p.polqual, p.polwithcheck), p.polrelid) LIKE '%app_account_id()%') FROM pg_policy p
          WHERE p.polrelid = c.oid AND p.polname <> 'messenger_resolve_owner') AS scoped,
        ARRAY(SELECT p FROM unnest(ARRAY['INSERT','UPDATE','REFERENCES']) p WHERE has_any_column_privilege('bodhinox_app', c.oid, p)) AS app_writes,
        has_table_privilege('bodhinox_app', c.oid, 'DELETE') OR has_table_privilege('bodhinox_worker', c.oid, 'DELETE') AS deletes,
        ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT has_column_privilege('bodhinox_app', c.oid, a.attnum, 'SELECT') ORDER BY 1) AS app_cannot_read,
        has_any_column_privilege('bodhinox_auth', c.oid, 'SELECT') OR has_any_column_privilege('bodhinox_platform', c.oid, 'SELECT') AS others_read,
        ARRAY(SELECT f || ' ' || r FROM unnest(ARRAY['crm_resolve_messenger_page(text)','crm_messenger_page_owner(text)','crm_page_subscription_uses(text,uuid)']) f,
          unnest(ARRAY['public','bodhinox_app','bodhinox_auth','bodhinox_platform','bodhinox_worker']) r WHERE has_function_privilege(r, f, 'EXECUTE') ORDER BY 1) AS runs,
        (SELECT bool_and(prosecdef AND proconfig = ARRAY['search_path=public, pg_temp']) FROM pg_proc
          WHERE proname IN ('crm_resolve_messenger_page','crm_messenger_page_owner','crm_page_subscription_uses')) AS narrow,
        (SELECT count(*)::int FROM pg_constraint WHERE convalidated AND conname IN ('contact_channel_identities_channel_check','conversations_channel_sender_check',
          'member_channel_grants_one_channel','webhook_endpoints_channels_check') AND pg_get_constraintdef(oid) LIKE '%messenger%') AS valid
      FROM pg_class c WHERE c.oid = 'messenger_pages'::regclass`);
    expect(rows).toEqual([{ forced: true, policies: ["messenger_resolve_owner", "tenant_read", "worker_write"], scoped: true, app_writes: [], deletes: false,
      app_cannot_read: ["page_token_enc"], others_read: false, narrow: true, valid: 4,
      runs: ["crm_messenger_page_owner(text) bodhinox_worker", "crm_page_subscription_uses(text,uuid) bodhinox_worker", "crm_resolve_messenger_page(text) bodhinox_worker"] }]);
  });

  it("[TEN-01] covers the Instagram posts and their files (v3.3-d): forced RLS, admins write only the content columns, only the worker lists due workspaces", async () => {
    const { rows } = await pool.query(`
      SELECT c.relname AS name, c.relrowsecurity AND c.relforcerowsecurity AS forced, ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1) AS policies,
        (SELECT bool_and(pg_get_expr(COALESCE(p.polqual, p.polwithcheck), p.polrelid) LIKE '%app_account_id()%') FROM pg_policy p
          WHERE p.polrelid = c.oid AND p.polname <> 'instagram_posts_due_owner') AS scoped,
        ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND has_column_privilege('bodhinox_app', c.oid, a.attnum, 'INSERT') ORDER BY 1) AS app_inserts,
        ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND has_column_privilege('bodhinox_app', c.oid, a.attnum, 'UPDATE') ORDER BY 1) AS app_updates,
        has_table_privilege('bodhinox_app', c.oid, 'DELETE') AS app_deletes,
        has_any_column_privilege('bodhinox_auth', c.oid, 'SELECT') OR has_any_column_privilege('bodhinox_platform', c.oid, 'SELECT') AS others_read
      FROM pg_class c WHERE c.oid = ANY(ARRAY['instagram_scheduled_posts','instagram_scheduled_post_media']::regclass[]) ORDER BY 1`);
    const all = { forced: true, scoped: true, app_deletes: false, others_read: false };
    expect(rows).toEqual([
      { name: "instagram_scheduled_post_media", ...all, policies: ["admin_insert", "admin_update", "tenant_read", "worker_write"], app_updates: ["alt_text", "position", "post_id"],
        app_inserts: ["account_id", "byte_size", "content_type", "duration_ms", "height", "id", "media_kind", "object_key", "uploaded_by", "width"] },
      { name: "instagram_scheduled_posts", ...all, policies: ["admin_insert", "admin_update", "instagram_posts_due_owner", "tenant_read", "worker_write"],
        app_updates: ["automation_code", "automation_flow_id", "automation_trigger_index", "caption", "first_comment", "instagram_account_id", "kind", "scheduled_at", "share_to_feed", "status", "version"],
        app_inserts: ["account_id", "automation_code", "automation_flow_id", "automation_trigger_index", "caption", "created_by_user_id", "first_comment", "instagram_account_id", "kind", "scheduled_at", "share_to_feed", "status"] },
    ]);
    const { rows: [due] } = await pool.query(`SELECT prosecdef AND proconfig = ARRAY['search_path=public, pg_temp'] AND pg_get_function_result(oid) = 'TABLE(account_id uuid)' AS narrow,
        ARRAY(SELECT r FROM unnest(ARRAY['public','bodhinox_app','bodhinox_auth','bodhinox_platform','bodhinox_worker']) r WHERE has_function_privilege(r, oid, 'EXECUTE')) AS runs,
        (SELECT convalidated AND pg_get_constraintdef(c.oid) LIKE '%instagram_post_failed%' FROM pg_constraint c WHERE conname = 'notifications_type_check') AS alert
      FROM pg_proc WHERE proname = 'crm_due_instagram_post_accounts'`);
    expect(due).toEqual({ narrow: true, runs: ["bodhinox_worker"], alert: true });
  });

  it("[TEN-01] covers the SMS stop links (v2.3-b): forced RLS, no access for the app role, ids only from the resolver, the widened checks valid", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AND c.relforcerowsecurity AS forced, ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1) AS policies,
        ARRAY(SELECT r || ' ' || p FROM unnest(ARRAY['bodhinox_app','bodhinox_auth','bodhinox_platform','bodhinox_worker']) r,
          unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) p WHERE has_any_column_privilege(r, c.oid, p) ORDER BY 1) AS granted,
        has_table_privilege('bodhinox_app', c.oid, 'DELETE') OR has_table_privilege('bodhinox_worker', c.oid, 'DELETE') AS deletes,
        ARRAY(SELECT r FROM unnest(ARRAY['public','bodhinox_app','bodhinox_auth','bodhinox_platform','bodhinox_worker']) r
          WHERE has_function_privilege(r, 'resolve_sms_opt_out(text)', 'EXECUTE')) AS resolves,
        (SELECT prosecdef AND proconfig = ARRAY['search_path=public, pg_temp'] AND pg_get_function_result(oid) = 'TABLE(account_id uuid, contact_id uuid)'
          FROM pg_proc WHERE oid = 'resolve_sms_opt_out(text)'::regprocedure) AS narrow,
        (SELECT count(*)::int FROM pg_constraint WHERE convalidated AND conname IN
          ('broadcasts_channel_check','flow_nodes_node_type_check') AND pg_get_constraintdef(oid) ~ '''(sms|send_sms)''') AS valid
      FROM pg_class c WHERE c.oid = 'sms_opt_out_links'::regclass`);
    expect(rows).toEqual([{ forced: true, policies: ["sms_opt_out_links_migration_owner", "worker_all"],
      granted: ["bodhinox_worker INSERT", "bodhinox_worker SELECT", "bodhinox_worker UPDATE"], deletes: false, resolves: ["bodhinox_worker"], narrow: true, valid: 2 }]);
  });

  it("[TEN-01] covers the backup tables (v2.3-d): forced RLS, members read no values and write nothing, only admins write an order message's rule, keys and checks valid", async () => {
    const { rows } = await pool.query(`
      SELECT c.relname AS name, c.relrowsecurity AND c.relforcerowsecurity AS forced, ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1) AS policies,
        (SELECT bool_and(pg_get_expr(COALESCE(p.polqual, p.polwithcheck), p.polrelid) LIKE '%app_account_id()%') FROM pg_policy p WHERE p.polrelid = c.oid) AS scoped,
        ARRAY(SELECT p FROM unnest(ARRAY['INSERT','UPDATE','REFERENCES']) p WHERE has_any_column_privilege('bodhinox_app', c.oid, p)) ||
          ARRAY(SELECT 'DELETE' WHERE has_table_privilege('bodhinox_app', c.oid, 'DELETE')) AS app_writes,
        ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT has_column_privilege('bodhinox_app', c.oid, a.attnum, 'SELECT') ORDER BY 1) AS app_cannot_read,
        has_any_column_privilege('bodhinox_auth', c.oid, 'SELECT') OR has_any_column_privilege('bodhinox_platform', c.oid, 'SELECT') AS others_read,
        has_table_privilege('bodhinox_worker', c.oid, 'INSERT') AS worker_inserts
      FROM pg_class c WHERE c.oid = ANY(ARRAY['message_fallbacks','message_fallback_steps','order_message_fallbacks']::regclass[]) ORDER BY 1`);
    const all = { forced: true, scoped: true, others_read: false };
    expect(rows).toEqual([
      { name: "message_fallback_steps", ...all, policies: ["tenant_read", "worker_all"], app_writes: [], app_cannot_read: [], worker_inserts: true },
      { name: "message_fallbacks", ...all, policies: ["tenant_read", "worker_all"], app_writes: [], app_cannot_read: ["rule", "values"], worker_inserts: true },
      { name: "order_message_fallbacks", ...all, policies: ["admin_delete", "admin_insert", "admin_update", "tenant_read"], app_writes: ["INSERT", "UPDATE", "DELETE"], app_cannot_read: [], worker_inserts: false },
    ]);
    const valid = await pool.query(`SELECT conname::text AS name FROM pg_constraint WHERE convalidated AND conname IN ('message_fallbacks_contact_fkey','message_fallback_steps_sms_fkey',
      'broadcasts_fallback_rule_check','broadcasts_fallback_max_check','commerce_event_rules_fallback_rule_check')`);
    expect(valid.rows).toHaveLength(5);
  });

  it("[TEN-01] covers what the AI heard in calls (v3.4-b): forced RLS, members read, only agents close a suggestion, only the worker adds one, keys and checks valid", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AND c.relforcerowsecurity AS forced, ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1) AS policies,
        (SELECT bool_and(pg_get_expr(COALESCE(p.polqual, p.polwithcheck), p.polrelid) LIKE '%app_account_id()%') FROM pg_policy p WHERE p.polrelid = c.oid) AS scoped,
        ARRAY(SELECT r || ' ' || p FROM unnest(ARRAY['bodhinox_app','bodhinox_auth','bodhinox_platform','bodhinox_worker']) r,
          unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) p WHERE has_table_privilege(r, c.oid, p) ORDER BY 1) AS granted,
        ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND has_column_privilege('bodhinox_app', c.oid, a.attnum, 'UPDATE') ORDER BY 1) AS app_updates
      FROM pg_class c WHERE c.oid = 'ai_contact_suggestions'::regclass`);
    expect(rows).toEqual([{ forced: true, policies: ["agent_decide", "tenant_read", "worker_all"], scoped: true,
      granted: ["bodhinox_app SELECT", "bodhinox_worker DELETE", "bodhinox_worker INSERT", "bodhinox_worker SELECT", "bodhinox_worker UPDATE"],
      app_updates: ["decided_at", "decided_by", "status"] }]);
    const valid = await pool.query(`SELECT conname::text AS name FROM pg_constraint WHERE convalidated AND conname IN ('ai_contact_suggestions_contact_fkey',
      'ai_contact_suggestions_recording_fkey','tags_ai_remove_when_check','tags_ai_may_remove_needs_when_check','ai_workspace_settings_call_detail_fields_check','ai_usage_log_mode_check')`);
    expect(valid.rows).toHaveLength(6);
  });

  it("[TEN-01] covers the AI limits per team member (backlog 367): forced RLS, admins only, the worker only reads; the app role reads who asked in usage_events.requested_by (no API shows it), not in ai_usage_log", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AND c.relforcerowsecurity AS forced, ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1) AS policies,
        (SELECT bool_and(pg_get_expr(p.polqual, p.polrelid) LIKE '%app_account_id()%') FROM pg_policy p WHERE p.polrelid = c.oid) AS scoped,
        (SELECT pg_get_expr(p.polqual, p.polrelid) LIKE '%app_write_allowed(%admin%' FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'admin_rows') AS admins_only,
        ARRAY(SELECT r || ' ' || p FROM unnest(ARRAY['bodhinox_app','bodhinox_auth','bodhinox_platform','bodhinox_worker']) r,
          unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) p WHERE has_table_privilege(r, c.oid, p) ORDER BY 1) AS granted,
        ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND has_column_privilege('bodhinox_app', c.oid, a.attnum, 'UPDATE') ORDER BY 1) AS app_updates,
        (SELECT bool_and(convalidated) FROM pg_constraint WHERE conrelid = c.oid) AS valid,
        has_column_privilege('bodhinox_app', 'ai_usage_log', 'requested_by', 'SELECT') AS app_reads_log,
        has_column_privilege('bodhinox_app', 'usage_events', 'requested_by', 'SELECT') AS app_reads_ledger
      FROM pg_class c WHERE c.oid = 'ai_member_limits'::regclass`);
    expect(rows).toEqual([{ forced: true, policies: ["admin_rows", "worker_read"], scoped: true, admins_only: true,
      granted: ["bodhinox_app DELETE", "bodhinox_app INSERT", "bodhinox_app SELECT", "bodhinox_worker SELECT"],
      app_updates: ["monthly_tokens", "updated_at", "updated_by"], valid: true, app_reads_log: false, app_reads_ledger: true }]);
  });

  it("[TEN-01] covers the scoring rules for leads (v3.4-a): forced RLS, agents read, admins write, the worker only reads", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AND c.relforcerowsecurity AS forced, ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1) AS policies,
        (SELECT bool_and(pg_get_expr(COALESCE(p.polqual, p.polwithcheck), p.polrelid) LIKE '%app_account_id()%') FROM pg_policy p WHERE p.polrelid = c.oid) AS scoped,
        ARRAY(SELECT r || ' ' || p FROM unnest(ARRAY['bodhinox_app','bodhinox_auth','bodhinox_platform','bodhinox_worker']) r,
          unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) p WHERE has_table_privilege(r, c.oid, p) ORDER BY 1) AS granted
      FROM pg_class c WHERE c.oid = 'ai_lead_rules'::regclass`);
    expect(rows).toEqual([{ forced: true, policies: ["admin_write", "agent_read", "worker_read"], scoped: true,
      granted: ["bodhinox_app DELETE", "bodhinox_app INSERT", "bodhinox_app SELECT", "bodhinox_app UPDATE", "bodhinox_worker SELECT"] }]);
  });

  it("[TEN-01] covers the translations of messages (v3.4-c): forced RLS, the app role only reads, the worker writes", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AND c.relforcerowsecurity AS forced, ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1) AS policies,
        (SELECT bool_and(pg_get_expr(COALESCE(p.polqual, p.polwithcheck), p.polrelid) LIKE '%app_account_id()%') FROM pg_policy p WHERE p.polrelid = c.oid) AS scoped,
        ARRAY(SELECT r || ' ' || p FROM unnest(ARRAY['bodhinox_app','bodhinox_auth','bodhinox_platform','bodhinox_worker']) r,
          unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) p WHERE has_table_privilege(r, c.oid, p) ORDER BY 1) AS granted
      FROM pg_class c WHERE c.oid = 'message_translations'::regclass`);
    expect(rows).toEqual([{ forced: true, policies: ["tenant_read", "worker_rows"], scoped: true,
      granted: ["bodhinox_app SELECT", "bodhinox_worker DELETE", "bodhinox_worker INSERT", "bodhinox_worker SELECT", "bodhinox_worker UPDATE"] }]);
  });

  it("[TEN-01] covers the kept SMS opt-outs (v2.3-b): forced RLS, and no role reads, writes or runs anything of it; only the triggers on contacts do", async () => {
    const { rows } = await pool.query(`
      SELECT c.relrowsecurity AND c.relforcerowsecurity AS forced, ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1) AS policies,
        ARRAY(SELECT r || ' ' || p FROM unnest(ARRAY['bodhinox_app','bodhinox_auth','bodhinox_platform','bodhinox_worker']) r,
          unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) p WHERE has_table_privilege(r, c.oid, p)
          UNION ALL SELECT r || ' ' || f FROM unnest(ARRAY['public','bodhinox_app','bodhinox_auth','bodhinox_platform','bodhinox_worker']) r,
          unnest(ARRAY['sms_number_code(uuid,text)','keep_sms_opt_out()','restore_sms_opt_out()','forget_sms_opt_out()']) f WHERE has_function_privilege(r, f, 'EXECUTE')) AS granted,
        (SELECT count(*)::int FROM pg_proc WHERE proname IN ('keep_sms_opt_out','restore_sms_opt_out','forget_sms_opt_out') AND prosecdef AND proconfig = ARRAY['search_path=public, pg_temp']) AS definers,
        ARRAY(SELECT tgname::text FROM pg_trigger WHERE tgrelid = 'contacts'::regclass AND tgname LIKE 'contacts_sms_opt_out%' AND tgenabled = 'O' ORDER BY 1) AS triggers,
        (SELECT convalidated FROM pg_constraint WHERE conname = 'sms_opt_out_links_contact_fkey') AS link_key_valid
      FROM pg_class c WHERE c.oid = 'sms_kept_opt_outs'::regclass`);
    expect(rows).toEqual([{ forced: true, policies: ["sms_kept_opt_outs_migration_owner"], granted: [], definers: 3,
      triggers: ["contacts_sms_opt_out_forget", "contacts_sms_opt_out_keep", "contacts_sms_opt_out_keep_number", "contacts_sms_opt_out_restore"], link_key_valid: true }]);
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

  it("[TEN-01] covers the product sync tables (backlog 333): forced RLS, the key is worker-only, only the worker lists due and stale runs", async () => {
    const { rows } = await pool.query(`
      SELECT c.relname AS name, c.relrowsecurity AND c.relforcerowsecurity AS forced,
        ARRAY(SELECT polname::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1) AS policies,
        (SELECT bool_and(COALESCE(pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid)) LIKE '%app_account_id()%') FROM pg_policy p
          WHERE p.polrelid = c.oid AND p.polname <> 'product_sync_migration_owner') AS scoped,
        has_table_privilege('bodhinox_app', c.oid, 'DELETE') AS app_deletes,
        has_table_privilege('bodhinox_worker', c.oid, 'INSERT') AS worker_inserts,
        has_any_column_privilege('bodhinox_auth', c.oid, 'SELECT') OR has_any_column_privilege('bodhinox_platform', c.oid, 'SELECT') AS others_read
      FROM pg_class c WHERE c.oid = ANY(ARRAY['shop_product_sync','shop_variant_sources']::regclass[]) ORDER BY 1`);
    const all = { forced: true, scoped: true, app_deletes: false, others_read: false };
    expect(rows).toEqual([
      { name: "shop_product_sync", ...all, worker_inserts: true, policies: ["admin_insert", "admin_read", "admin_update", "product_sync_migration_owner", "worker_all"] },
      { name: "shop_variant_sources", ...all, worker_inserts: false, policies: ["admin_insert", "admin_update", "tenant_read"] },
    ]);
    const own = await pool.query(`SELECT c.relname AS name, p.polroles = ARRAY[c.relowner] AND p.polcmd = 'r' AS ok FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
      WHERE p.polname = 'product_sync_migration_owner' ORDER BY 1`);
    expect(own.rows).toEqual([{ name: "shop_platform_imports", ok: true }, { name: "shop_product_sync", ok: true }]);
    const key = await pool.query(`SELECT has_column_privilege('bodhinox_app', 'shop_product_sync', 'credentials_enc', 'SELECT') AS app,
      has_column_privilege('bodhinox_worker', 'shop_product_sync', 'credentials_enc', 'SELECT') AS worker,
      has_column_privilege('bodhinox_app', 'shop_platform_imports', 'trigger', 'INSERT') AS app_starts_automatic`);
    expect(key.rows).toEqual([{ app: false, worker: true, app_starts_automatic: false }]);
    const lists = await pool.query(`SELECT prosecdef AS definer, proconfig AS config, has_function_privilege('bodhinox_app', oid, 'EXECUTE') AS app,
        has_function_privilege('bodhinox_auth', oid, 'EXECUTE') AS auth, has_function_privilege('bodhinox_worker', oid, 'EXECUTE') AS worker
      FROM pg_proc WHERE oid = ANY(ARRAY['product_syncs_due()','product_sync_stale_runs()']::regprocedure[])`);
    const one = { definer: true, config: ["search_path=public, pg_temp"], app: false, auth: false, worker: true };
    expect(lists.rows).toEqual([one, one]);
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
