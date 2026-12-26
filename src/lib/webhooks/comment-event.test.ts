// v3.2-d: the fields of an instagram.comment_received webhook, and that nothing is read while the switch is off.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TenantTransaction } from '@/lib/db/tenant';
import { commentWebhookData, queueCommentWebhookTx } from './comment-event';

afterEach(() => vi.unstubAllEnvs());
const comment = { commentId: '1', mediaId: '2', parentCommentId: '3', fromIgsid: '4', live: true, adId: '5', text: 'Price?', fromUsername: 'fan', own: false };

describe('commentWebhookData', () => {
  it('has fixed keys and never the username', () => {
    expect(JSON.stringify(commentWebhookData({ instagramAccountId: 'ig' }, comment))).toBe(
      '{"comment_id":"1","post_id":"2","parent_comment_id":"3","instagram_account_id":"ig","from_instagram_user_id":"4","live":true,"ad_id":"5","text":"Price?"}');
  });
  it('says null for what Meta did not send', () => {
    expect(commentWebhookData({ instagramAccountId: 'ig' }, { commentId: '1', mediaId: null, parentCommentId: null, fromIgsid: null, text: 'Hi' }))
      .toEqual({ comment_id: '1', post_id: null, parent_comment_id: null, instagram_account_id: 'ig', from_instagram_user_id: null, live: false, ad_id: null, text: 'Hi' });
  });
});

it('switch off: queues nothing and runs no query', async () => {
  vi.stubEnv('WEBHOOK_SOURCE_ENABLED', '');
  const tx = { $queryRaw: vi.fn(), $executeRaw: vi.fn() };
  expect(await queueCommentWebhookTx(tx as unknown as TenantTransaction, { accountId: 'a', instagramAccountId: 'ig' }, comment)).toBe(0);
  expect(tx.$queryRaw).not.toHaveBeenCalled();
  expect(tx.$executeRaw).not.toHaveBeenCalled();
});
