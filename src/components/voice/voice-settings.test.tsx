// ca1-e Settings › AI phone calls: the consent box in its cases, the limits, the lines, and what a workspace without the plan sees.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next-intl', () => ({
  useLocale: () => 'en', useMessages: () => ({}), NextIntlClientProvider: ({ children }: { children: React.ReactNode }) => children,
  useTranslations: (ns: string) => (key: string, values?: object) => `${ns}.${key}${values ? JSON.stringify(values).replaceAll('"', '') : ''}`,
}));
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => async () => true }));

import type { VoiceLinesPage, VoiceSettingsView } from '@/lib/voice/settings';
import { lineChange, VoiceLinesView } from './voice-lines';
import { CALL_MINUTES, consentBox, loadProblem, retentionDays, VoiceSettingsForm } from './voice-settings';

const stored = (change: Partial<VoiceSettingsView> = {}): VoiceSettingsView => ({
  enabled: false, recording_mode: 'on', retention_days: 90, default_max_call_seconds: 300, consent_confirmed_at: null, consent_confirmed_by_name: null, ...change,
});
const form = (change: Partial<VoiceSettingsView> = {}, plan = true, workspace_name: string | null = 'Asha Clinic') => renderToStaticMarkup(
  <VoiceSettingsForm initial={{ settings: stored(change), plan, workspace_name }} onOpenWorkspace={() => {}} />);
const tag = (html: string, marker: string) => html.match(new RegExp(`<[^>]*${marker}[^>]*>`))?.[0] ?? '';

describe('the consent box', () => {
  const both = { enabled: true, recording_mode: 'on' as const };
  const confirmed = { consent_confirmed_at: '2026-12-20T10:00:00.000Z' };
  it('follows the four cases', () => {
    expect(consentBox(stored(), { ...both, enabled: false })).toBe('hidden');
    expect(consentBox(stored(confirmed), { ...both, recording_mode: 'off' })).toBe('hidden');
    expect(consentBox(stored(), both)).toBe('ask');
    expect(consentBox(stored(confirmed), both)).toBe('confirmed');
    expect(consentBox(stored({ ...confirmed, enabled: true, recording_mode: 'off' }), both)).toBe('ask');
  });

  it('shows who confirmed and when, "a former member" without a name, and no box then', () => {
    const html = form({ enabled: true, ...confirmed, consent_confirmed_by_name: 'Asha Rao' });
    expect(html).toContain('name:Asha Rao');
    expect(html).not.toContain('data-voice-consent=');
    expect(form({ enabled: true, ...confirmed })).toContain('name:Voice.settings.formerMember');
    expect(form()).not.toContain('Voice.settings.consent');
  });

  it('is never ticked in advance', () => {
    const box = tag(form({ enabled: true }), 'data-voice-consent=');
    expect(box).toContain('aria-checked="false"');
    expect(box).toContain('aria-required="true"');
  });
});

describe('the form', () => {
  it('lets voice be turned off, but not on, without the plan', () => {
    expect(tag(form({}, false), 'data-voice-enabled')).toMatch(/data-disabled|disabled=""/);
    expect(tag(form({ enabled: true, consent_confirmed_at: '2026-12-20T10:00:00.000Z' }, false), 'data-voice-enabled')).not.toMatch(/data-disabled|disabled=""/);
    expect(form({}, false)).toContain('Voice.settings.planRequired');
  });

  it('names the workspace in the note about the first sentence', () => {
    expect(form()).toContain('opener{workspace:Asha Clinic}');
    expect(form({}, true, ' ')).toContain('workspace:Voice.settings.thisWorkspace');
  });

  it('takes 7 to 365 whole days and 1 to 15 minutes', () => {
    expect(['7', ' 365 ', '6', '366', '7.5', '', '-9', '1e2'].map(retentionDays)).toEqual([7, 365, null, null, null, null, null, null]);
    expect([CALL_MINUTES[0], CALL_MINUTES.at(-1), CALL_MINUTES.length]).toEqual([1, 15, 15]);
  });

  it('has a sentence for a missing permission, a switch turned off, and everything else', () => {
    expect([403, 404, 500, undefined].map(loadProblem)).toEqual(['forbidden', 'unavailable', 'failed', 'failed']);
  });
});

describe('lines', () => {
  const line: VoiceLinesPage['lines'][number] = { id: 'l1', label: 'Front desk', phone_number: '918012345678', status: 'active', agent: { id: 'a1', name: 'Mira' }, agent_answers: true };
  const view = (page: VoiceLinesPage | 'failed' | null) => renderToStaticMarkup(<VoiceLinesView page={page} onRetry={() => {}} onPage={() => {}} />);
  const agents = [{ id: 'a1', name: 'Mira' }];

  it('shows the number, the status in words, and a warning only when calls are refused', () => {
    const html = view({ lines: [line], agents });
    expect(html).toContain('+918012345678');
    expect(html).toContain('Voice.lines.statuses.active');
    expect(html).not.toContain('data-voice-line-refused');
    expect(view({ lines: [{ ...line, agent_answers: false }], agents })).toContain('Voice.lines.refusedAgentOff');
    expect(view({ lines: [{ ...line, agent: null, agent_answers: false }], agents })).toContain('Voice.lines.refusedNoAgent');
  });

  it('says that no number is connected, and offers no button for it', () => {
    const html = view({ lines: [], agents });
    expect(html).toContain('Voice.lines.none');
    expect(html).not.toContain('Voice.lines.save');
    expect(view('failed')).toContain('Voice.lines.retry');
  });

  it('sends only what changed', () => {
    expect(lineChange(line, ' Front desk ', 'a1')).toBeNull();
    expect(lineChange(line, 'Shop', 'a1')).toEqual({ label: 'Shop' });
    expect(lineChange(line, 'Front desk', null)).toEqual({ agent_id: null });
    expect(lineChange({ ...line, agent: null }, '', 'a2')).toEqual({ agent_id: 'a2' });
  });
});
