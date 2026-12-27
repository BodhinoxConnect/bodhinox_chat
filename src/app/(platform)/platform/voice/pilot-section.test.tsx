// The tab Pilot (ca3-f): each figure with its counts, target, source and state in words, the period asked for, and loading and errors.
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// A server render keeps no state and runs no effects: the chosen period is kept here, and the answer is given here instead of by the fetch.
const h = vi.hoisted(() => ({ days: '14', choose: (() => {}) as (days: string) => void, paths: [] as string[], answer: { data: null as unknown, error: null as unknown } }));
vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>();
  const useState = (initial: unknown) => {
    if (initial !== '14') return react.useState(initial);
    h.choose = (days) => { h.days = days; };
    return [h.days, h.choose];
  };
  return { ...react, default: { ...react, useState }, useState };
});
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('../../_components/platform-api', async (original) => ({ ...await original<typeof import('../../_components/platform-api')>(),
  usePlatformData: (path: string) => { h.paths.push(path); return { ...h.answer, retry: () => {} }; } }));

import en from '../../../../../messages/en.json';
import type { PlatformVoicePilot, PlatformVoicePilotLanguage, PlatformVoicePilotWorkspace } from '@/types/platform';
import { PlatformApiError } from '../../_components/platform-api';
import { PilotSection, PilotView } from './pilot-section';

const T = en.Platform.voice.pilot;
const language = (over: Partial<PlatformVoicePilotLanguage> = {}): PlatformVoicePilotLanguage => ({ language: 'te-IN', calls: 1200, timedCalls: 1200, providerCalls: 1200, optOutsVoice: 2, optOutsKey: 1,
  figures: [
    { figure: 'delayP50', value: 1004, target: 1000, part: 1100, of: 1200, state: 'below' },
    { figure: 'delayP95', value: 1900, target: 2000, part: 1100, of: 1200, state: 'good' },
    { figure: 'opening', value: 100, target: 100, part: 1, of: 1, state: 'few' },
    { figure: 'task', value: 70, target: 70, part: 14, of: 20, state: 'good' },
    { figure: 'captured', value: 74.9, target: 75, part: 749, of: 1000, state: 'below' },
    { figure: 'written', value: null, target: 95, part: 0, of: 0, state: 'few' },
    { figure: 'optOut', value: 66.6, target: 100, part: 2, of: 3, state: 'below' },
    { figure: 'minutes', value: 2.4, target: 3, part: 1024, of: 1000, state: 'good' }], ...over });
const workspace = (over: Partial<PlatformVoicePilotWorkspace> = {}): PlatformVoicePilotWorkspace => ({ accountId: '11111111-1111-4111-8111-111111111111', accountName: 'Acme',
  complaintsOperator: 1, complaintsAuthority: 0, complaintsState: 'below', optOutsVoiceOther: 3, optOutsKeyOther: 4, languages: [language()], ...over });
const pilot = (...workspaces: PlatformVoicePilotWorkspace[]): PlatformVoicePilot => ({ linesOn: true, days: '14', workspaces });
const html = (children: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="UTC" onError={(error) => { throw error; }}>{children}</NextIntlClientProvider>)
  .replaceAll('&#x27;', "'").replaceAll('&quot;', '"');
const view = (data: PlatformVoicePilot) => html(<PilotView data={data} />);
const part = (page: string, id: string) => page.split(`data-testid="voice-pilot-${id}"`)[1].split('</tr>')[0];

describe('the figures', () => {
  it('stand with their counts, their target, where they come from and a state in words', () => {
    const page = view(pilot(workspace()));
    const { good, below, few } = T.states;
    for (const [figure, texts] of Object.entries({
      delayP50: ['1.004 s', '1,100 of 1,200 calls with a reply time', '1.0 s or less', 'Per call', below],
      delayP95: ['1.9 s', '2.0 s or less', 'Per call', good],
      opening: ['100%', '1 of 1 checked call', 'From the weekly sheet', few],
      task: ['70%', '14 of 20 tasks', '70% or more', 'From the weekly sheet', good],
      captured: ['74.9%', '749 of 1,000 details', '75% or more', 'From the weekly sheet', below],
      written: [T.noValue, '0 of 0 details', '95% or more', 'From the weekly sheet', few],
      optOut: ['66.6%', '2 of 3 wishes', '100%', 'From the weekly sheet', '2 by voice, 1 by key 9', below],
      minutes: ['2.4%', '1,024 s ours, 1,000 s theirs', '3% apart or less', "Our seconds against the phone company's. Compare the bills by hand once a month.", good],
    })) for (const text of texts) expect(part(page, figure), figure).toContain(text);
    for (const text of ['Acme', 'Telugu', '1,200 calls', '3 by voice, 4 by key 9']) expect(page).toContain(text);
    for (const text of ['1 from the phone company, 0 from an authority', T.complaints.target, below]) expect(page.split('data-testid="voice-pilot-complaints"')[1].split('</dd>')[0]).toContain(text);
    // Green only for good; on a narrow table the target stands under its row.
    expect(page.match(/data-tone="green"/g)).toHaveLength(3);
    expect(part(page, 'task')).toContain('data-tone="green"');
    expect(page.match(/1\.0 s or less/g)).toHaveLength(2);
  });

  it('a length that is missing on one side is named', () => {
    expect(view(pilot(workspace()))).not.toContain('our length is missing');
    for (const [over, text] of [[{ timedCalls: 1190 }, 'Of 1,200 calls, our length is missing for 10 and theirs for 0.'], [{ providerCalls: 0 }, 'our length is missing for 0 and theirs for 1,200.']] as const)
      expect(part(view(pilot(workspace({ languages: [language(over)] }))), 'minutes')).toContain(text);
  });

  it('shows a language without a name, a workspace without a call, an empty period and the switch', () => {
    expect(view(pilot(workspace({ languages: [language({ language: null }), language({ language: 'ta-IN' })] })))).toMatch(new RegExp(`${T.noLanguage}.*ta-IN`));
    expect(view(pilot(workspace({ languages: [] })))).toContain(T.noCalls);
    expect(view(pilot())).toContain(T.empty);
    expect(view(pilot(workspace()))).not.toContain(T.switchedOff);
    expect(view({ ...pilot(workspace()), linesOn: false })).toContain(T.switchedOff);
  });
});

describe('the tab', () => {
  beforeEach(() => { h.days = '14'; h.paths = []; h.answer = { data: null, error: null }; });

  it('starts at 14 days and asks for the period that is chosen', () => {
    const chosen = (page: string) => [...page.matchAll(/aria-checked="true"[^>]*>([^<]+)</g)].map((m) => m[1]);
    expect(chosen(html(<PilotSection />))).toEqual(['14 days']);
    h.choose('28');
    expect(chosen(html(<PilotSection />))).toEqual(['28 days']);
    expect(h.paths).toEqual(['/api/platform/voice/pilot?days=14', '/api/platform/voice/pilot?days=28']);
  });

  it('says what counts, and shows loading, a failure and the figures', () => {
    const loading = html(<PilotSection />);
    for (const text of Object.values(T.help)) expect(loading).toContain(text);
    expect(loading).not.toContain('voice-pilot-workspace');
    h.answer = { data: null, error: new PlatformApiError(500, 'failed') };
    expect(html(<PilotSection />)).toContain(T.loadFailed);
    h.answer = { data: pilot(workspace()), error: null };
    const page = html(<PilotSection />);
    expect(page).toContain('voice-pilot-workspace');
    expect(page).not.toContain(T.loadFailed);
  });
});
