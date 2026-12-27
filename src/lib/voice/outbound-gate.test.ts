// ca3-c: what the gate for calls out says before it reads anything, and that nothing real allows a call yet. The rest needs the database:
// outbound-gate.integration.test.ts.
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TenantTransaction } from '@/lib/db/tenant';
import { NotDispatchedError } from '@/lib/jobs/dispatch';
import { assertVoiceOutboundAllowed, voiceOutboundCheck } from './outbound-gate';
import { outboundRules, type OutboundDial } from './outbound-rules';

const DIAL: OutboundDial = { accountId: '11111111-1111-4111-8111-111111111111', contactId: '22222222-2222-4222-8222-222222222222',
  lineId: '33333333-3333-4333-8333-333333333333', channel: 'pstn', purpose: 'service' };
/** Any use of the database is an error. */
const noDatabase = new Proxy({}, { get: () => { throw new Error('the database was asked'); } }) as TenantTransaction;
const source = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');
const switches = (over: Record<string, string | undefined> = {}) => {
  for (const [name, value] of Object.entries({ VOICE_AGENT_ENABLED: 'true', VOICE_LINES_ENABLED: 'true', VOICE_OUTBOUND_ENABLED: 'true', VOICE_WALLET_ENABLED: 'true',
    VOICE_DIALING_PAUSED: '', AI_ENABLED: 'true', ...over })) vi.stubEnv(name, value);
};

afterEach(() => vi.unstubAllEnvs());

describe('voiceOutboundCheck', () => {
  it('refuses without a query while one switch is off or dialling is paused', async () => {
    const rules = vi.fn(async () => null);
    for (const name of ['VOICE_AGENT_ENABLED', 'VOICE_LINES_ENABLED', 'VOICE_OUTBOUND_ENABLED', 'AI_ENABLED']) {
      switches({ [name]: 'false' });
      expect(await voiceOutboundCheck(noDatabase, DIAL, rules), name).toBe('switch_off');
    }
    switches({ VOICE_OUTBOUND_ENABLED: undefined });
    expect(await voiceOutboundCheck(noDatabase, DIAL, rules)).toBe('switch_off');
    switches({ VOICE_DIALING_PAUSED: 'yes' });
    expect(await voiceOutboundCheck(noDatabase, DIAL, rules)).toBe('paused');
    switches();
    for (const channel of ['whatsapp', 'web_test', '']) expect(await voiceOutboundCheck(noDatabase, { ...DIAL, channel }, rules), channel).toBe('channel_off');
    expect(rules).not.toHaveBeenCalled();
    // A fault is no yes.
    await expect(voiceOutboundCheck(noDatabase, DIAL, rules)).rejects.toThrow('the database was asked');
  });

  it('throws a refusal as "nothing was sent", with the code only', async () => {
    switches({ VOICE_DIALING_PAUSED: 'true' });
    const error = await assertVoiceOutboundAllowed(noDatabase, DIAL).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NotDispatchedError);
    expect((error as Error).message).toBe('paused');
  });
});

describe('the rules, until they are built', () => {
  it('refuse everything, whatever the settings say, and read none', async () => {
    switches();
    for (const purpose of ['service', 'transactional', 'promotional'] as const) for (const channel of ['pstn', 'whatsapp'])
      expect(await outboundRules(noDatabase, { ...DIAL, purpose, channel })).toBe('rules_missing');
    expect(source('./outbound-rules.ts')).not.toMatch(/\benv\b|flag'/);
  });

  it('are not replaced where the jobs run', () => {
    expect(source('../jobs/handlers.ts')).not.toMatch(/outbound-?rules/i);
  });
});
