// End-to-end tooling for the Instagram AI auto-reply. There is no worker in
// end-to-end runs and the dev server leaves INSTAGRAM_ENABLED unset, so this
// child process (started by drainInstagramDm in e2e/journeys.ts with its own
// test-only Instagram settings) does what the route and the worker would:
// stores one Instagram DM as a webhook receipt, processes it, then runs the
// workspace's queued `inbound.actions` and `ai.auto_reply_burst` jobs (the
// burst wait is not waited out). The model is the dev server's local
// OpenAI-compatible stub; Meta is never called: requests to an Instagram or
// Facebook Graph host get a fake accepted response here. Refuses any database
// whose name does not contain "test", like e2e/drain-whatsapp.ts.
// With `messenger` as the last argument it is a Facebook Messenger message to a Page (drainMessengerMessage, v2.3-g).
import { randomUUID } from 'node:crypto';
import { disconnectDatabases, getWorkerPrisma } from '../src/lib/db/prisma';
import { handleJob } from '../src/lib/jobs/handlers';
import { finishJob, type Job } from '../src/lib/jobs/queue';
import { persistInstagramWebhook } from '../src/lib/instagram/webhook';
import { processInstagramWebhookJob } from '../src/lib/instagram/process-webhook';
import { processMessengerWebhookJob } from '../src/lib/messenger/process-webhook';
import { persistMessengerWebhook } from '../src/lib/messenger/webhook';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIGITS = /^\d{5,30}$/;

async function assertTestDatabase() {
  if (!process.env.WORKER_DATABASE_URL) throw new Error('drain-instagram-ai: WORKER_DATABASE_URL is required');
  const rows = await getWorkerPrisma().$queryRaw<Array<{ name: string }>>`SELECT current_database() AS name`;
  if (!/test/i.test(rows[0]?.name ?? '')) throw new Error('drain-instagram-ai: WORKER_DATABASE_URL must be an isolated test database');
}

/** Graph hosts answer "accepted" without leaving the machine; anything else goes out as usual (the local AI stub). */
function stubGraph() {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
    if (host === 'graph.instagram.com' || host === 'graph.facebook.com' || host.endsWith('.instagram.com') || host.endsWith('.facebook.com')) {
      return new Response(JSON.stringify({ recipient_id: '0', message_id: `mid.e2e-out-${randomUUID()}` }),
        { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return real(input, init);
  }) as typeof fetch;
}

async function runQueued(accountId: string) {
  // A few rounds: the inbound job queues the burst job.
  for (let round = 0; round < 5; round++) {
    const lease = randomUUID();
    const rows = await getWorkerPrisma().$queryRaw<Job[]>`
      UPDATE jobs SET status='running',attempts=attempts+1,lease_token=${lease}::uuid,lease_until=NOW()+INTERVAL '90 seconds',updated_at=NOW()
      WHERE id=(SELECT id FROM jobs WHERE tenant_id=${accountId}::uuid AND status='pending'
        AND type IN ('inbound.actions','ai.auto_reply_burst') ORDER BY created_at LIMIT 1)
      RETURNING id,type,tenant_id,payload,attempts,max_attempts,lease_token`;
    const job = rows[0];
    if (!job) return;
    try {
      await handleJob(job);
      await finishJob(job);
    } catch (error) {
      await finishJob(job, error);
      throw error;
    }
  }
}

async function main() {
  const [accountId, accountIgId, customerIgsid, text, channel] = process.argv.slice(2);
  const messenger = channel === 'messenger';
  if (!UUID.test(accountId ?? '') || !DIGITS.test(accountIgId ?? '') || !DIGITS.test(customerIgsid ?? '') || !text) {
    throw new Error('drain-instagram-ai: account id, Instagram account or Page id, customer id and text required');
  }
  await assertTestDatabase();
  stubGraph();
  const body = { object: messenger ? 'page' : 'instagram', entry: [{ id: accountIgId, time: Date.now(), messaging: [{
    sender: { id: customerIgsid }, recipient: { id: accountIgId }, timestamp: Date.now() - 1000,
    message: { mid: `mid.e2e-in-${randomUUID()}`, text },
  }] }] };
  if (messenger) {
    await persistMessengerWebhook(JSON.stringify(body), body);
    const [receipt] = await getWorkerPrisma().$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM webhook_receipts
      WHERE provider='meta_messenger' AND payload->>'pageId'=${accountIgId} ORDER BY created_at DESC LIMIT 1`;
    if (!receipt) throw new Error('drain-instagram-ai: no live Page with this id');
    await processMessengerWebhookJob({ receiptId: receipt.id });
  } else {
    const receiptId = await persistInstagramWebhook(JSON.stringify(body), body);
    await processInstagramWebhookJob({ receiptId });
  }
  await runQueued(accountId);
}

main()
  .then(() => disconnectDatabases())
  .catch(async (error: unknown) => {
    // Test tooling against the local test database only; the message helps a failing spec.
    console.error('[drain-instagram-ai] failed', error instanceof Error ? `${error.name}: ${error.message}` : 'Error');
    await disconnectDatabases().catch(() => undefined);
    process.exit(1);
  });
