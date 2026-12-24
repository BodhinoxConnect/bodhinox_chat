import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/lib/data/client', () => ({ createClient: vi.fn() }));

import { chatLinkOptions, fieldMapBody } from './crm-field-map';

const FIELDS = [
  { name: 'size', label: 'Size', type: 'number' as const },
  { name: 'bodhinox_chat', label: 'Bodhinox chat', type: 'text' as const },
  { name: 'notes_text', label: 'Notes', type: 'text' as const },
];
const LABELS = { none: 'None', missing: 'Gone' };

describe('chat-link field choice (v2.1-k)', () => {
  it('lists None and only the text fields the map does not fill', () => {
    expect(chatLinkOptions(FIELDS, [{ custom_field_id: 'c1', target: 'notes_text' }], '', LABELS)).toEqual([
      { value: '', label: 'None' }, { value: 'bodhinox_chat', label: 'Bodhinox chat' },
    ]);
  });
  it('keeps a saved field the CRM no longer lists so it can be cleared', () => {
    expect(chatLinkOptions(FIELDS, [], 'old_field', LABELS).at(-1)).toEqual({ value: 'old_field', label: 'Gone' });
  });
  it('saves the field, or null for None, only when it changed', () => {
    expect(fieldMapBody([], 'bodhinox_chat', null)).toEqual({ field_map: [], chat_link_field: 'bodhinox_chat' });
    expect(fieldMapBody([], '', 'bodhinox_chat')).toEqual({ field_map: [], chat_link_field: null });
    // Unchanged (also a saved field the CRM no longer lists): the map saves on its own.
    expect(fieldMapBody([], 'old_field', 'old_field')).toEqual({ field_map: [] });
    expect(fieldMapBody([], '', null)).toEqual({ field_map: [] });
  });
});
