import { describe, expect, it } from 'vitest';
import { parseTicketSettings, renderSolvedMessage } from './settings';
import { MAX_SOLVED_MESSAGE } from './types';

describe('ticket settings (v2.2-e)', () => {
  it('turning the message on needs a text', () => {
    for (const text of [undefined, null, '', '   '])
      expect(() => parseTicketSettings({ solved_message_enabled: true, solved_message_text: text })).toThrow(expect.objectContaining({ field: 'solved_message_text' }));
    expect(parseTicketSettings({ solved_message_enabled: false })).toEqual({ solved_message_enabled: false, solved_message_text: null });
    expect(parseTicketSettings({ solved_message_enabled: true, solved_message_text: ' Done ' })).toEqual({ solved_message_enabled: true, solved_message_text: 'Done' });
  });

  it('refuses a long text, a wrong type and a body that is no object', () => {
    expect(() => parseTicketSettings({ solved_message_enabled: false, solved_message_text: 'x'.repeat(MAX_SOLVED_MESSAGE + 1) })).toThrow(expect.objectContaining({ field: 'solved_message_text' }));
    expect(() => parseTicketSettings({ solved_message_enabled: false, solved_message_text: 5 })).toThrow(expect.objectContaining({ field: 'solved_message_text' }));
    expect(() => parseTicketSettings({ solved_message_enabled: 'true' })).toThrow(expect.objectContaining({ field: 'solved_message_enabled' }));
    for (const raw of [null, [], 'x']) expect(() => parseTicketSettings(raw)).toThrow(expect.objectContaining({ code: 'invalid' }));
  });

  it('only the ticket number is filled in; the rest stays as written', () => {
    expect(renderSolvedMessage('#{{ticket_number}} is solved. {{ticket_number}}! $& {{name}}', 12)).toBe('#12 is solved. 12! $& {{name}}');
  });
});
