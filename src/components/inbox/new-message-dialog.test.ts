import { expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/lib/data/client', () => ({ createClient: vi.fn() }));

import { pickWhatsAppConversation } from './new-message-dialog';

const A = 'number-a', B = 'number-b';
const onB = { id: 'c-b', whatsapp_config_id: B };
const onA = { id: 'c-a', whatsapp_config_id: A };
const legacy = { id: 'c-legacy', whatsapp_config_id: null };

it('opens the conversation on the chosen number, never one on another number', () => {
  expect(pickWhatsAppConversation([onB, onA], A, A)).toBe(onA);
  expect(pickWhatsAppConversation([onA], B, A)).toBeNull();
});

it('counts a legacy conversation without a number for the default number only', () => {
  expect(pickWhatsAppConversation([legacy], A, A)).toBe(legacy);
  expect(pickWhatsAppConversation([legacy], B, A)).toBeNull();
});

it('with one number (no choice) opens the newest, as before', () => {
  expect(pickWhatsAppConversation([onB, onA], null, null)).toBe(onB);
  expect(pickWhatsAppConversation([], null, null)).toBeNull();
});
