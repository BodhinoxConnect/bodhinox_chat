// v3.3-d: who may publish. The switch first, then the workspace (demo, suspended, closing), then the account and its permission.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ suspended: null as string | null, account: null as { status: string; scopes: string[] } | null }));
vi.mock('@/lib/billing/suspension', () => ({ suspensionReason: async () => h.suspended }));

import type { TenantTransaction } from '@/lib/db/tenant';
import { BASIC_SCOPE, COMMENTS_SCOPE, MESSAGES_SCOPE, PUBLISH_SCOPE } from './config';
import { accountPublishBlock, publishBlock } from './publish-access';

const A = '11111111-1111-4111-8111-111111111111';
const tx = { $queryRaw: vi.fn(async () => (h.account ? [h.account] : [])) };
const block = () => publishBlock(tx as unknown as TenantTransaction, A, A);

beforeEach(() => {
  h.suspended = null;
  h.account = { status: 'active', scopes: [BASIC_SCOPE, MESSAGES_SCOPE, PUBLISH_SCOPE] };
  tx.$queryRaw.mockClear();
  vi.stubEnv('INSTAGRAM_ENABLED', 'true');
  vi.stubEnv('IG_PUBLISHING_ENABLED', 'true');
});
afterEach(() => vi.unstubAllEnvs());

describe('publishBlock', () => {
  it('allows a connected account with the permission, also when messages are not allowed', async () => {
    expect(await block()).toBeNull();
    expect(accountPublishBlock({ status: 'permission_missing', scopes: [BASIC_SCOPE, PUBLISH_SCOPE] })).toBeNull();
  });

  it('asks for the comments permission for a first comment (v3.3-e)', async () => {
    const comment = () => publishBlock(tx as unknown as TenantTransaction, A, A, 'comments');
    expect(await comment()).toBe('permission_missing');
    h.account = { status: 'active', scopes: [BASIC_SCOPE, COMMENTS_SCOPE] };
    expect(await comment()).toBeNull();
    expect(await block()).toBe('permission_missing');
  });

  it('refuses while the switch is off, for a blocked or demo workspace and for an account of nobody, before anything else', async () => {
    vi.stubEnv('IG_PUBLISHING_ENABLED', '');
    expect(await block()).toBe('publishing_off');
    vi.stubEnv('IG_PUBLISHING_ENABLED', 'true');
    vi.stubEnv('IG_PUBLISHING_ACCOUNTS', '99999999-9999-4999-8999-999999999999');
    expect(await block()).toBe('publishing_off');
    vi.stubEnv('IG_PUBLISHING_ACCOUNTS', A);
    for (const reason of ['demo', 'admin', 'closing', 'billing']) {
      h.suspended = reason;
      expect(await block()).toBe('workspace_blocked');
    }
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    h.suspended = null;
    h.account = null;
    expect(await block()).toBe('account_not_found');
  });

  it('names what the account lacks', async () => {
    const scopes = [BASIC_SCOPE, PUBLISH_SCOPE];
    expect(accountPublishBlock({ status: 'disconnected', scopes })).toBe('account_disconnected');
    expect(accountPublishBlock({ status: 'token_invalid', scopes })).toBe('token_invalid');
    expect(accountPublishBlock({ status: 'active', scopes: [BASIC_SCOPE, MESSAGES_SCOPE, COMMENTS_SCOPE] })).toBe('permission_missing');
    expect(accountPublishBlock({ status: 'active', scopes: [PUBLISH_SCOPE] })).toBe('permission_missing');
  });
});
