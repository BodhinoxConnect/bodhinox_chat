import { randomUUID } from "node:crypto";
import { config } from "dotenv";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createAdminClient } from "@/lib/data/admin";
import { disconnectDatabases, getWorkerPrisma } from "@/lib/db/prisma";
import { encrypt } from "@/lib/whatsapp/encryption";
import { createBroadcast, deliverBroadcast } from "./broadcast-core";
import { campaignRetrySummary } from "./send-retry-log";

const configured = config({ path: ".env.test", quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
const accountId = randomUUID(), userId = randomUUID();
let owner: pg.Client;

describe.skipIf(!ownerUrl || !workerUrl)("public API broadcast creation on PostgreSQL", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    const ownerName = (await owner.query("SELECT current_database() AS name")).rows[0].name;
    const workerName = await getWorkerPrisma().$queryRaw<{ name: string }[]>`SELECT current_database() AS name`;
    if (!/test/i.test(ownerName) || workerName[0].name !== ownerName) throw new Error("Broadcast tests require isolated matching test database URLs");
    await owner.query("BEGIN");
    await owner.query("SET LOCAL ROLE bodhinox_auth");
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'API broadcast test','test-only-hash')", [userId, `${userId}@example.invalid`]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'API broadcast',$2)", [accountId, userId]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [accountId, userId]);
    await owner.query("COMMIT");
    await owner.query("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token) VALUES($1,$2,$3,$4)",
      [accountId, userId, `test-${accountId}`, encrypt("test-only-token")]);
  });
  afterEach(() => { vi.unstubAllGlobals(); });
  afterAll(async () => {
    if (owner) {
      await owner.query("DELETE FROM outbound_intents WHERE account_id=$1", [accountId]);
      await owner.query("DELETE FROM jobs WHERE tenant_id=$1", [accountId]);
      await owner.query("DELETE FROM accounts WHERE id=$1", [accountId]);
      await owner.query("DELETE FROM auth_users WHERE id=$1", [userId]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it("commits the campaign, frozen recipient params and its dispatch job together", async () => {
    const plan = await createBroadcast(createAdminClient({ accountId, role: "owner" }), accountId, userId, {
      name: "API launch",
      templateName: "promo",
      recipients: [{ to: "+14155550123", params: ["Jane"] }, { to: "+14155550124" }],
    });
    expect(plan.planned).toHaveLength(2);
    const recipients = (await owner.query("SELECT template_params FROM broadcast_recipients WHERE broadcast_id=$1 ORDER BY template_params::text", [plan.broadcastId])).rows;
    expect(recipients.map((r) => r.template_params)).toEqual([[], ["Jane"]]);
    const jobs = (await owner.query("SELECT type,tenant_id,payload FROM jobs WHERE dedupe_key=$1", [`broadcast:${plan.broadcastId}:initial`])).rows;
    expect(jobs).toEqual([{ type: "broadcast.dispatch", tenant_id: accountId, payload: { broadcastId: plan.broadcastId } }]);
  });

  it("drops opted-out, blocked and archived recipients as rejected", async () => {
    await owner.query("INSERT INTO contacts(account_id,user_id,name,phone,opted_out_at) VALUES($1,$2,'Opted out','14155550181',NOW())", [accountId, userId]);
    await owner.query("INSERT INTO contacts(account_id,user_id,name,phone,blocked_at) VALUES($1,$2,'Blocked','14155550182',NOW())", [accountId, userId]);
    await owner.query("INSERT INTO contacts(account_id,user_id,name,phone,archived_at) VALUES($1,$2,'Archived','14155550184',NOW())", [accountId, userId]);
    const plan = await createBroadcast(createAdminClient({ accountId, role: "owner" }), accountId, userId, {
      templateName: "promo",
      recipients: [{ to: "+14155550181" }, { to: "+14155550182" }, { to: "+14155550183" }, { to: "+14155550184" }],
    });
    expect(plan.rejected).toBe(3);
    expect(plan.planned).toHaveLength(1);
    await expect(createBroadcast(createAdminClient({ accountId, role: "owner" }), accountId, userId, {
      templateName: "promo",
      recipients: [{ to: "+14155550181" }],
    })).rejects.toMatchObject({ status: 400 });
  });

  // Batch D: a throttled recipient gets a 'retrying' log row per pass and counts as recovered once sent;
  // an ambiguous or permanently refused recipient is never re-sent and never logged.
  it("logs throttled recipients per pass and summarises the ones that got through", async () => {
    const plan = await createBroadcast(createAdminClient({ accountId, role: "owner" }), accountId, userId, {
      templateName: "promo",
      recipients: [{ to: "+14155550191" }, { to: "+14155550192" }, { to: "+14155550193" }],
    });
    const byPhone = (tail: string) => plan.planned.find((r) => r.phone.endsWith(tail))!;
    const [r1, r2, r3] = [byPhone("0191"), byPhone("0192"), byPhone("0193")];
    const db = createAdminClient({ accountId, role: "owner" });
    const options = { accountId, assertLease: () => {}, attemptId: "job" };
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const refusal = (status: number, code: number) => json(status, { error: { message: `(#${code}) refused`, type: "OAuthException", code } });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const log = async () => (await owner.query(
      "SELECT recipient_id, attempt, outcome, reason_code FROM send_retry_log WHERE account_id=$1 AND broadcast_id=$2 ORDER BY attempt",
      [accountId, plan.broadcastId])).rows;
    const status = async (id: string) => (await owner.query("SELECT status FROM broadcast_recipients WHERE id=$1", [id])).rows[0].status;

    // Pass 1 and 2: the first recipient is rate-limited and stays pending.
    fetchMock.mockImplementation(async () => refusal(400, 130429));
    expect(await deliverBroadcast(db, { ...plan, planned: [r1, r2, r3] }, options)).toMatchObject({ throttled: true, sent: 0 });
    expect(await deliverBroadcast(db, { ...plan, planned: [r1, r2, r3] }, { ...options, retryRejected: true })).toMatchObject({ throttled: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await status(r1.recipientRowId)).toBe("pending");
    expect(await log()).toEqual([
      { recipient_id: r1.recipientRowId, attempt: 1, outcome: "retrying", reason_code: "meta_130429" },
      { recipient_id: r1.recipientRowId, attempt: 2, outcome: "retrying", reason_code: "meta_130429" },
    ]);

    // Pass 3: it goes through; the second is ambiguous (HTTP 500) and the third refused for good.
    fetchMock.mockReset().mockImplementation(async (_url: string, init?: { body?: string }) => {
      const body = init?.body ?? "";
      if (body.includes("5550191")) return json(200, { messaging_product: "whatsapp", contacts: [{ wa_id: "1" }], messages: [{ id: "wamid.campaign.1" }] });
      return body.includes("5550193") ? refusal(400, 131026) : refusal(500, 131000);
    });
    expect(await deliverBroadcast(db, { ...plan, planned: [r1, r2, r3] }, { ...options, retryRejected: true })).toMatchObject({ throttled: false, sent: 1 });
    expect(await status(r1.recipientRowId)).toBe("sent");
    expect(await status(r3.recipientRowId)).toBe("failed");
    const callsAfterPass3 = fetchMock.mock.calls.length;

    // The ambiguous recipient is never sent again, even on a retry pass.
    await deliverBroadcast(db, { ...plan, planned: [r2] }, { ...options, retryRejected: true });
    expect(fetchMock.mock.calls.length).toBe(callsAfterPass3);
    expect((await log()).map((r) => r.recipient_id)).toEqual([r1.recipientRowId, r1.recipientRowId]);
    expect(await campaignRetrySummary({ accountId, role: "owner" }, plan.broadcastId)).toEqual({ retried: 1, recovered: 1 });
  });
});
