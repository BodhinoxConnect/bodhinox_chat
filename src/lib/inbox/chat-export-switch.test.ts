import { expect, it } from 'vitest';
import { chatExportV2Enabled, isChatExportFormat } from './chat-export-switch';

it('is on only for exactly "true"', () => {
  for (const value of [undefined, '', 'false', 'TRUE', '1', 'true ']) expect(chatExportV2Enabled({ CHAT_EXPORT_V2_ENABLED: value })).toBe(false);
  expect(chatExportV2Enabled({ CHAT_EXPORT_V2_ENABLED: 'true' })).toBe(true);
});

it('knows three formats', () => {
  expect(['csv', 'xlsx', 'txt'].every(isChatExportFormat)).toBe(true);
  for (const value of ['pdf', 'CSV', '', null, undefined, ['csv']]) expect(isChatExportFormat(value)).toBe(false);
});
