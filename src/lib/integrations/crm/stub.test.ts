import { describe, expect, it } from 'vitest';
import { stubAdapter } from './stub';

describe('stub CRM adapter', () => {
  it('refuses the chat-link write (v2.1-k)', async () => {
    await expect(stubAdapter('zoho').updateRecord({ connectionId: 'c', credentials: {}, externalAccountId: 'x', apiBase: null }, 'leads', '1', { a: 'b' }))
      .rejects.toMatchObject({ kind: 'rejected', code: 'not_available' });
  });
});
