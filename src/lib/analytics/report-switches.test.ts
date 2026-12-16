import { afterEach, describe, expect, it, vi } from 'vitest';
import { isReportKind, isRunKind, REPORT_KINDS, requestableKinds, shareRolesFor } from './report-kinds';
import { runKindAvailable } from './report-switches';

afterEach(() => vi.unstubAllEnvs());

describe('the message log export kind', () => {
  it('is a stored kind only: never requested, scheduled or shared below admin', () => {
    expect(isRunKind('message_log')).toBe(true);
    expect(isReportKind('message_log')).toBe(false);
    expect([...requestableKinds(true), ...REPORT_KINDS]).not.toContain('message_log');
    expect(shareRolesFor('message_log')).toEqual(['admin']);
  });

  it('follows MESSAGE_LOG_ENABLED and leaves the other kinds alone', () => {
    vi.stubEnv('MESSAGE_LOG_ENABLED', '');
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', '');
    expect(['message_log', 'call_summary', 'campaign_daily'].map(runKindAvailable)).toEqual([false, false, true]);
    vi.stubEnv('MESSAGE_LOG_ENABLED', 'true');
    expect(['message_log', 'call_summary'].map(runKindAvailable)).toEqual([true, false]);
    vi.stubEnv('MESSAGE_LOG_ENABLED', '');
    vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
    expect(['message_log', 'call_summary'].map(runKindAvailable)).toEqual([false, true]);
  });
});
