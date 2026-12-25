// The job's routing and guards, and the draft's failure tag field. failed-tags.integration.test.ts covers the database.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Job } from '@/lib/jobs/queue';
import { handleJob } from '@/lib/jobs/handlers';
import { draftSchema } from './drafts';
import { failedTagSchema } from './create-campaign';
import { handleFailedTagJob } from './failed-tags';

describe('campaign.failed_tag job', () => {
  it('reaches the handler, which refuses another workspace and a bad id before any query', async () => {
    const account = randomUUID();
    const job = (payload: object) => ({ id: randomUUID(), type: 'campaign.failed_tag', tenant_id: account, payload, attempts: 1, max_attempts: 5 }) as unknown as Job;
    await expect(handleJob(job({ accountId: randomUUID(), contactTagId: randomUUID() }))).rejects.toThrow('Invalid campaign failed tag job');
    await expect(handleFailedTagJob(account, { accountId: account, contactTagId: 'x' })).rejects.toThrow('Invalid campaign failed tag job');
  });
});

describe('the failure tag field', () => {
  it('takes a tag id and the cannot-receive choice only', () => {
    const tagId = randomUUID();
    expect(failedTagSchema.safeParse({ tagId, onlyNotOnWhatsapp: true }).success).toBe(true);
    expect(failedTagSchema.safeParse({ tagId: 'x' }).success).toBe(false);
    expect(failedTagSchema.safeParse({ tagId, extra: 1 }).success).toBe(false);
  });

  it('is kept by a draft, and an older draft still parses', () => {
    const draft = { name: 'D', channel: 'whatsapp', audience: { type: 'all' } };
    expect(draftSchema.safeParse(draft).success).toBe(true);
    const failedTag = { tagId: randomUUID() };
    expect(draftSchema.parse({ ...draft, failedTag }).failedTag).toEqual(failedTag);
  });
});
