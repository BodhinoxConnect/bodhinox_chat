// Gives the platform console role (bodhinox_platform) its login password in production.
// Run by the "Platform console login" workflow with MIGRATION_DATABASE_URL (the migration owner)
// and PLATFORM_ROLE_PASSWORD from the production GitHub environment. Unlike `npm run db:roles`
// it touches only this one role, so the app, identity and worker logins are left as they are.
// The same password goes into PLATFORM_DATABASE_URL on the web service. Nothing secret is printed.
const path = require('node:path');
const pg = require('pg');

async function main() {
  const owner = process.env.MIGRATION_DATABASE_URL;
  const password = process.env.PLATFORM_ROLE_PASSWORD;
  if (!owner) throw new Error('MIGRATION_DATABASE_URL is required');
  if (!password || password.length < 32) throw new Error('PLATFORM_ROLE_PASSWORD needs at least 32 characters');
  const url = new URL(owner);
  // Same TLS settings as scripts/migrate-production.cjs.
  url.searchParams.set('sslrootcert', path.resolve('deploy/railway-postgres-ca.crt'));
  url.searchParams.set('sslmode', 'verify-ca');
  url.searchParams.set('uselibpqcompat', 'true');
  const db = new pg.Client({ connectionString: url.toString() });
  await db.connect();
  try {
    const statement = await db.query(
      "SELECT format('ALTER ROLE bodhinox_platform WITH LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS', $1::text) AS sql",
      [password],
    );
    await db.query(statement.rows[0].sql);
    const check = await db.query("SELECT rolcanlogin FROM pg_roles WHERE rolname='bodhinox_platform'");
    if (!check.rows[0]?.rolcanlogin) throw new Error('required: bodhinox_platform is still NOLOGIN');
    console.log('The platform console role can now sign in.');
  } finally {
    await db.end();
  }
}

main().catch((error) => {
  // SQL and connection errors can carry credentials; print only the safe configuration messages.
  console.error(error instanceof Error && /required|needs at least/.test(error.message) ? error.message : 'Setting the platform console login failed.');
  process.exitCode = 1;
});
