import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/data/client', () => ({
  createClient: () => {
    throw new Error('the default loaders must not run in these tests');
  },
}));

import { fillPickedQuickReply } from './quick-reply-fill';
import type { WorkspaceLists } from './contact-details';

const base = { contact: { name: 'Priya Sharma' }, agentName: 'Ravi' };
const loaders = () => ({
  lists: vi.fn(async (): Promise<WorkspaceLists> => ({
    availableTags: [],
    customFields: [{ id: 'f1', field_name: 'Plan' }] as WorkspaceLists['customFields'],
  })),
  values: vi.fn(async (): Promise<Record<string, string>> => ({ f1: 'Gold' })),
});

describe('fillPickedQuickReply', () => {
  it('makes no request for a reply without custom fields', async () => {
    const load = loaders();
    expect(await fillPickedQuickReply('Hi {{first_name}}, {{agent_name}} here', base, 'c1', 'a1', load)).toEqual({
      text: 'Hi Priya, Ravi here',
      customFailed: false,
    });
    expect(load.lists).not.toHaveBeenCalled();
    expect(load.values).not.toHaveBeenCalled();
  });

  it('loads the field list and this contact\'s values once and fills them', async () => {
    const load = loaders();
    const result = await fillPickedQuickReply('{{first_name}}: {{custom.plan}}', base, 'c1', 'a1', load);
    expect(result).toEqual({ text: 'Priya: Gold', customFailed: false });
    expect(load.lists).toHaveBeenCalledTimes(1);
    expect(load.lists).toHaveBeenCalledWith('a1');
    expect(load.values).toHaveBeenCalledTimes(1);
    expect(load.values).toHaveBeenCalledWith('c1');
  });

  it('re-reads a stale field list once when the text names a field it lacks', async () => {
    const load = loaders();
    load.lists
      .mockResolvedValueOnce({ availableTags: [], customFields: [] })
      .mockResolvedValueOnce({ availableTags: [], customFields: [{ id: 'f1', field_name: 'Plan' }] as WorkspaceLists['customFields'] });
    expect(await fillPickedQuickReply('{{custom.Plan}}', base, 'c1', 'a1', load)).toEqual({
      text: 'Gold',
      customFailed: false,
    });
    expect(load.lists).toHaveBeenCalledTimes(2);
    expect(load.lists).toHaveBeenLastCalledWith('a1', { fresh: true });
  });

  it('reports a field still unknown after the fresh read, leaving its token', async () => {
    const load = loaders();
    expect(await fillPickedQuickReply('{{custom.Plan}} {{custom.Missing|x}}', base, 'c1', 'a1', load)).toEqual({
      text: 'Gold {{custom.Missing|x}}',
      customFailed: true,
    });
    expect(load.lists).toHaveBeenCalledTimes(2);
  });

  it('does not re-read when a known field holds text that looks like a token', async () => {
    const load = loaders();
    load.values.mockResolvedValueOnce({ f1: '{{custom.Nope}}' });
    expect(await fillPickedQuickReply('{{custom.plan}}', base, 'c1', 'a1', load)).toEqual({
      text: '{{custom.Nope}}',
      customFailed: false,
    });
    expect(load.lists).toHaveBeenCalledTimes(1);
  });

  it('fills the built-ins and leaves custom tokens when a load fails', async () => {
    const load = loaders();
    load.values.mockRejectedValueOnce(new Error('denied'));
    expect(await fillPickedQuickReply('{{first_name}}: {{custom.Plan|x}}', base, 'c1', 'a1', load)).toEqual({
      text: 'Priya: {{custom.Plan|x}}',
      customFailed: true,
    });
  });

  it('reports a failure without loading when the contact or account is unknown', async () => {
    for (const [contactId, accountId] of [[null, 'a1'], ['c1', null]] as const) {
      const load = loaders();
      expect(await fillPickedQuickReply('{{first_name}} {{custom.Plan}}', base, contactId, accountId, load)).toEqual({
        text: 'Priya {{custom.Plan}}',
        customFailed: true,
      });
      expect(load.lists).not.toHaveBeenCalled();
      expect(load.values).not.toHaveBeenCalled();
    }
  });
});
