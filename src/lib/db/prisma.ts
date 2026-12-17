import { PrismaClient, type Prisma } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { assertLocalTestDatabaseUrl, testDatabaseGuardActive } from "./test-db-guard";
import { assertEnvironmentDatabaseUrl } from "../runtime/app-env";
import { recordSlowQuery, setSlowQueryFlusher, slowQueryThresholdMs, stopSlowQueryTimer, type SlowQueryRow } from "@/lib/ops/slow-queries";

type DatabaseKind = "app" | "auth" | "worker" | "migration" | "platform";
const state = globalThis as typeof globalThis & { bodhinoxPrisma?: Partial<Record<DatabaseKind, PrismaClient>> };

function databaseUrl(kind: DatabaseKind): string {
  const variables = { app: "DATABASE_URL", auth: "AUTH_DATABASE_URL", worker: "WORKER_DATABASE_URL", migration: "MIGRATION_DATABASE_URL",
    platform: "PLATFORM_DATABASE_URL" } as const;
  const key = variables[kind];
  // The platform console role never falls back to another connection, in any environment:
  // without PLATFORM_DATABASE_URL the console is off (404).
  const value = process.env[key] || (process.env.NODE_ENV !== "production" && kind !== "platform" ? process.env.DATABASE_URL : undefined);
  if (!value) throw new Error(`Missing required configuration: ${key}`);
  let url: URL;
  try { url = new URL(value); } catch { throw new Error(`${key} must be a valid PostgreSQL connection URL`); }
  if (!["postgres:", "postgresql:"].includes(url.protocol)) throw new Error(`${key} must use PostgreSQL`);
  // Staging (APP_ENV) never connects to a production database host; a no-op in production.
  assertEnvironmentDatabaseUrl(key, url);
  // Test runs only reach a local database unless ALLOW_REMOTE_TEST_DB=1 (npm run test:db / test:all).
  if (testDatabaseGuardActive()) assertLocalTestDatabaseUrl(key, value);
  const expectedRole = { app: "bodhinox_app", auth: "bodhinox_auth", worker: "bodhinox_worker", platform: "bodhinox_platform" } as const;
  if (process.env.NODE_ENV === "production" && kind !== "migration" && decodeURIComponent(url.username) !== expectedRole[kind]) {
    throw new Error(`${key} must use the constrained ${expectedRole[kind]} role`);
  }
  return value;
}

/**
 * Sends slow-query counts (src/lib/ops/slow-queries.ts) through a client that already exists, in the
 * order worker, app, auth: never creates a pool and never uses the platform client. None = dropped.
 */
async function flushSlowQueryRows(rows: SlowQueryRow[]): Promise<void> {
  const db = state.bodhinoxPrisma?.worker ?? state.bodhinoxPrisma?.app ?? state.bodhinoxPrisma?.auth;
  if (!db) return;
  await db.$queryRaw`SELECT crm_ops_record_slow_queries(${JSON.stringify(rows)}::jsonb)`;
}

type QueryEvents = { $on(event: "query", listener: (event: Prisma.QueryEvent) => void): void };

function client(kind: DatabaseKind): PrismaClient {
  state.bodhinoxPrisma ??= {};
  if (!state.bodhinoxPrisma[kind]) {
    // SLOW_QUERY_MS (default 500 ms, 0 = off); never for migrations. Off = no query events at all.
    const slowMs = kind === "migration" ? 0 : slowQueryThresholdMs();
    const created = new PrismaClient({
      adapter: new PrismaPg({ connectionString: databaseUrl(kind), max: Number(process.env.DB_POOL_SIZE || "10"),
        connectionTimeoutMillis: 10_000, idleTimeoutMillis: 30_000 }),
      // Repository error envelopes/loggers redact query content; raw SQL is never logged here, only a
      // literal-free shape of a slow statement (normalizeSql). Parameters are never read.
      log: slowMs > 0 ? [{ emit: "event", level: "query" }] : [],
    });
    if (slowMs > 0 && kind !== "migration") {
      const role = kind;
      // Runs inside the query path: a throwing listener would make a successful statement look failed.
      (created as unknown as QueryEvents).$on("query", (event) => {
        try { if (event.duration >= slowMs) recordSlowQuery(role, event.query, event.duration); } catch { /* never propagates */ }
      });
      setSlowQueryFlusher(flushSlowQueryRows);
    }
    state.bodhinoxPrisma[kind] = created;
  }
  return state.bodhinoxPrisma[kind]!;
}

export const getPrisma = (): PrismaClient => client("app");
export const getAuthPrisma = (): PrismaClient => client("auth");
export const getWorkerPrisma = (): PrismaClient => client("worker");
export const getMigrationPrisma = (): PrismaClient => client("migration");
/** Whether the platform console has its own database role configured (PLATFORM_DATABASE_URL). */
export const platformDatabaseConfigured = (): boolean => !!process.env.PLATFORM_DATABASE_URL?.trim();
/**
 * The platform console connection (bodhinox_platform: EXECUTE on crm_platform_* only, no table
 * grants). Throws when PLATFORM_DATABASE_URL is unset; callers check platformDatabaseConfigured().
 */
export const getPlatformPrisma = (): PrismaClient => client("platform");

export async function disconnectDatabases(): Promise<void> {
  stopSlowQueryTimer();
  await Promise.all(Object.values(state.bodhinoxPrisma || {}).map((db) => db?.$disconnect()));
  state.bodhinoxPrisma = {};
}
