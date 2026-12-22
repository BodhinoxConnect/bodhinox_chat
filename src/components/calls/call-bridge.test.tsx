// v2.0-h the transfer and bridge components rendered to static markup. The flow is in src/lib/calls/bridge-controller.test.ts.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';

import en from '../../../messages/en.json';
import es from '../../../messages/es.json';
import hi from '../../../messages/hi.json';
import ko from '../../../messages/ko.json';
import pt from '../../../messages/pt.json';
import { EMPTY_BRIDGE, type BridgeView, type GuestView, type HostView } from '@/lib/calls/bridge-controller';
import type { BridgeInfo, BridgeInviteInfo, CallInfo, SessionView } from '@/lib/calls/call-controller';
import { BridgeBar } from './bridge-bar';
import { BridgeInviteBanner } from './bridge-invite-banner';
import { CallBar } from './call-bar';
import { CallWatchList, CallWatchListView, closeWatched, NOTHING_CLOSED, visibleWatched } from './call-watch-list';
import { TargetList } from './send-to-menu';
import { BridgeContext, type BridgeApi } from './use-call-bridge';

const noop = () => {};
const call: CallInfo = { id: 'c1', started_at: '2027-01-01T00:00:00Z', conversation_id: null, contact: { id: 'x', name: 'Asha', phone: null }, number: { id: 'n', label: 'Sales' } };
const api = (view: Partial<BridgeView>): BridgeApi => ({
  view: { ...EMPTY_BRIDGE, ...view }, invite: noop, handOver: noop, remove: noop, join: noop, decline: noop, toggleListenOnly: noop, leave: noop, endCall: noop,
});
const render = (node: React.ReactNode, view?: Partial<BridgeView>, locale = 'en', texts: object = en.Calls) => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={{ Calls: texts as typeof en.Calls }}>
    <BridgeContext.Provider value={view ? api(view) : null}>{node}</BridgeContext.Provider>
  </NextIntlClientProvider>,
);
const button = (html: string, id: string) => html.match(new RegExp(`<button[^>]*data-testid="${id}"[^>]*>`))?.[0];

describe('TargetList', () => {
  it('lists teammates, offline ones disabled, and says when nobody is online or the list failed', () => {
    const targets = [{ user_id: 'r', name: 'Ravi', online: true }, { user_id: 'm', name: null, online: false }];
    const html = render(<TargetList targets={targets} onPick={noop} />);
    expect(html).toMatch(/data-call-target="r"[^>]*>/);
    expect(html.match(/<button[^>]*data-call-target="r"[^>]*>/)![0]).not.toContain('disabled=""');
    expect(html.match(/<button[^>]*data-call-target="m"[^>]*>/)![0]).toContain('disabled=""');
    expect(html).toContain('Offline');
    expect(html).not.toContain('No teammate is online');
    expect(render(<TargetList targets={[targets[1]]} onPick={noop} />)).toContain('No teammate is online');
    expect(render(<TargetList targets={[]} onPick={noop} />)).toContain('No teammate is online');
    expect(render(<TargetList targets={null} onPick={noop} />)).toContain('role="alert"');
  });
});

describe('CallWatchList', () => {
  it('renders only when a call rings for someone else, without a ringtone', () => {
    expect(render(<CallWatchList calls={[]} canAnswer error={null} onTakeOver={noop} />)).toBe('');
    const html = render(<CallWatchList calls={[{ ...call, ringing_for: 'Ravi' }]} canAnswer error={null} onTakeOver={noop} />);
    expect(html).toContain('Ringing for Ravi');
    expect(html).toContain('data-testid="call-take-over"');
    expect(html).not.toContain('<audio');
    expect(render(<CallWatchList calls={[{ ...call, ringing_for: null }]} canAnswer={false} error={null} onTakeOver={noop} />)).not.toContain('call-take-over');
    expect(render(<CallWatchList calls={[{ ...call, ringing_for: null }]} canAnswer error={{ id: 'c1', key: 'micDenied' }} onTakeOver={noop} />)).toContain('role="alert"');
  });
});

describe('closing and collapsing the watch list (fix-j)', () => {
  const calls = [{ ...call, ringing_for: 'Ravi' }, { ...call, id: 'c2', ringing_for: null }];
  const view = (extra: Partial<React.ComponentProps<typeof CallWatchListView>> = {}, locale?: string, texts?: object) => render(
    <CallWatchListView calls={calls} canAnswer error={null} expanded={false} onToggle={noop} onClose={noop} onTakeOver={noop} {...extra} />, undefined, locale, texts);

  it('is one line with a close button until opened; the list always shows from the sm breakpoint up', () => {
    const html = view();
    expect(html).toContain('2 calls are ringing for teammates');
    expect(view({ calls: calls.slice(0, 1) })).toContain('1 call is ringing for a teammate');
    expect(button(html, 'call-watch-close')).toContain('aria-label="Close"');
    expect(button(html, 'call-watch-toggle')).toContain('aria-expanded="false"');
    expect(button(html, 'call-watch-toggle')).toContain('aria-label="Show calls"');
    expect(html.match(/<ul[^>]*>/)![0]).toContain('hidden sm:flex');
    const open = view({ expanded: true, canAnswer: false });
    expect(button(open, 'call-watch-toggle')).toContain('aria-expanded="true"');
    expect(button(open, 'call-watch-toggle')).toContain('aria-label="Hide calls"');
    expect(open.match(/<ul[^>]*>/)![0]).not.toContain('hidden');
    expect(open).not.toContain('call-take-over');
  });
  it('a failed Take over is also visible while collapsed', () => {
    expect(view({ error: { id: 'c1', key: 'micDenied' } }).split('<ul')[0]).toContain('role="alert"');
    expect(view({ error: { id: 'gone', key: 'micDenied' } })).not.toContain('role="alert"');
  });
  it('closed calls stay away; a new call or a Take over that failed since then shows', () => {
    const failed = () => ({ id: 'c1', key: 'micDenied' as const });
    const ids = (closed: typeof NOTHING_CLOSED, error: ReturnType<typeof failed> | null = null, list = calls) => visibleWatched(list, closed, error).map((c) => c.id);
    expect(ids(NOTHING_CLOSED)).toEqual(['c1', 'c2']);
    const onScreen = failed();
    const closed = closeWatched(NOTHING_CLOSED, calls, onScreen);
    expect(ids(closed)).toEqual([]);
    expect(ids(closed, onScreen)).toEqual([]);
    expect(ids(closed, failed())).toEqual(['c1']);
    const more = [...calls, { ...calls[0], id: 'c3' }];
    expect(ids(closed, null, more)).toEqual(['c3']);
    // Closing again keeps the earlier ones closed.
    expect(ids(closeWatched(closed, [more[2]], null), null, more)).toEqual([]);
  });
  it.each([['es', es], ['ko', ko], ['pt', pt], ['hi', hi]] as const)('has its texts in %s', (locale, texts) => {
    const html = view({}, locale, texts.Calls);
    expect(html).toContain(`aria-label="${texts.Calls.transfer.close}"`);
    expect(html).toContain(`aria-label="${texts.Calls.transfer.show}"`);
    expect(html).not.toContain('Calls.transfer');
    expect(html).toMatch(/sm:hidden">[^<{]*2[^<{]*</);
  });
});

describe('the host in the call bar', () => {
  const session: SessionView = { id: 'c1', call, status: 'live', acceptedAt: 1000, muted: false, held: false, quality: 'good', audioFailed: false };
  const bar = (view?: Partial<BridgeView>, s = session) => render(<CallBar sessions={[s]} lost={[]} ending={[]} now={2000} onEnd={noop} onMute={noop} onHold={noop} />, view);
  const host = (extra: Partial<HostView>) => ({ hosting: { c1: { bridgeId: 'b', peer: { id: 'r', name: 'Ravi' }, status: 'inviting' as const, handedOver: false, ...extra } } });

  it('shows nothing while the bridge is off or the call is still connecting', () => {
    expect(bar()).not.toMatch(/call-add-teammate|data-call-bridge/);
    expect(bar({}, { ...session, status: 'connecting' })).not.toContain('call-add-teammate');
    expect(bar({})).toContain('data-testid="call-add-teammate"');
  });
  it('invited, joined and handed over; Hold is off meanwhile and Mute after a hand-over', () => {
    const inviting = bar(host({}));
    expect(inviting).toContain('Inviting Ravi…');
    expect(inviting).toContain('Cancel');
    expect(button(inviting, 'call-hold')).toContain('disabled=""');
    expect(button(inviting, 'call-mute')).not.toContain('disabled=""');
    const joined = bar(host({ status: 'joined' }));
    expect(joined).toContain('Ravi is on the call');
    expect(joined).toContain('data-testid="call-hand-over"');
    expect(joined).toContain('Remove');
    const handed = bar(host({ status: 'joined', handedOver: true }));
    expect(handed).toContain('Ravi leads this call. Keep this tab open');
    expect(handed).not.toContain('call-hand-over');
    expect(button(handed, 'call-mute')).toContain('disabled=""');
    expect(button(bar({}), 'call-hold')).not.toContain('disabled=""');
  });
  it('on hold: Hand over and Remove stay, and Resume works when it is the only call left', () => {
    const held = { ...session, held: true };
    const two = render(<CallBar sessions={[held, { ...session, id: 'c2' }]} lost={[]} ending={[]} now={2000} onEnd={noop} onMute={noop} onHold={noop} />, host({ status: 'joined' }));
    const row = two.slice(two.indexOf('data-testid="call-bar-held"'));
    expect(row).toContain('data-testid="call-hand-over"');
    expect(row).toContain('data-testid="call-bridge-remove"');
    expect(button(bar(host({ status: 'joined' }), held), 'call-hold')).not.toContain('disabled=""');
  });
});

describe('the invited teammate', () => {
  const invite: BridgeInviteInfo = { bridge_id: 'b', expires_at: new Date(60_000).toISOString(), from: { name: 'Meera' }, call };
  const banner = (view?: Partial<BridgeView>, now = 15_000) => render(<BridgeInviteBanner invites={[invite]} below={false} now={now} />, view);
  it('sees who asks, the customer and the time left; nothing when off, answered, expired or already on a call', () => {
    const html = banner({});
    expect(html).toContain('Meera asks you to join a call with Asha');
    expect(html).toContain('45 s left');
    expect(html).toContain('data-testid="bridge-join"');
    expect(html).toContain('data-testid="bridge-decline"');
    expect(html).not.toContain(' loop');
    expect(banner()).toBe('');
    expect(banner({ handled: ['b'] })).toBe('');
    expect(banner({}, 60_000)).toBe('');
    expect(banner({ error: { bridgeId: 'b', key: 'micDenied' } })).toContain('Allow microphone access in your browser to join the call');
  });

  it('is told before Join that the call is being recorded (fix-j)', () => {
    const recorded = (locale?: string, texts?: object) => render(<BridgeInviteBanner invites={[{ ...invite, recording: true }]} below={false} now={15_000} />, {}, locale, texts);
    const html = recorded();
    expect(html).toContain('This call is being recorded');
    expect(html.indexOf('data-testid="bridge-recording-notice"')).toBeGreaterThan(-1);
    expect(html.indexOf('data-testid="bridge-recording-notice"')).toBeLessThan(html.indexOf('data-testid="bridge-join"'));
    expect(banner({})).not.toContain('bridge-recording-notice');
    for (const [locale, texts] of [['es', es], ['ko', ko], ['pt', pt], ['hi', hi]] as const)
      expect(recorded(locale, texts.Calls)).toContain(texts.Calls.bridge.recordingNotice);
  });

  const guest = (extra: Partial<GuestView> = {}) => ({ guest: { bridgeId: 'b', call, joinedAt: 1000, listenOnly: true, owner: false, ending: false, ...extra } });
  it('keeps seeing it while connecting and on the call (fix-j)', () => {
    const info: BridgeInfo = { bridge_id: 'b', call_id: 'c1', role: 'guest', status: 'live', handed_over: false, peer: { id: 'm', name: 'Meera' }, call };
    const bar = (bridges: BridgeInfo[], joinedAt: number | null = 1000, invites: BridgeInviteInfo[] = []) =>
      render(<BridgeBar bridges={bridges} invites={invites} now={6000} />, guest({ joinedAt }));
    for (const joinedAt of [null, 1000]) expect(bar([{ ...info, recording: true }], joinedAt)).toContain('This call is being recorded');
    for (const bridges of [[], [info], [{ ...info, recording: false }], [{ ...info, bridge_id: 'other', recording: true }]])
      expect(bar(bridges)).not.toContain('bridge-recording-notice');
    // Until the next poll the bridge is still listed as the invite.
    expect(bar([], null, [{ ...invite, recording: true }])).toContain('This call is being recorded');
    expect(bar([], null, [{ ...invite, bridge_id: 'other', recording: true }])).not.toContain('bridge-recording-notice');
  });
  it('has listen only and Leave; End call only as the owner', () => {
    expect(render(<BridgeBar bridges={[]} invites={[]} now={6000} />)).toBe('');
    expect(render(<BridgeBar bridges={[]} invites={[]} now={6000} />, {})).toBe('');
    const html = render(<BridgeBar bridges={[]} invites={[]} now={6000} />, guest());
    expect(html).toContain('00:05');
    expect(button(html, 'bridge-listen-only')).toContain('aria-pressed="true"');
    expect(html).toContain('data-testid="bridge-leave"');
    expect(html).not.toContain('bridge-end');
    expect(render(<BridgeBar bridges={[]} invites={[]} now={6000} />, guest({ owner: true, listenOnly: false }))).toContain('data-testid="bridge-end"');
    expect(render(<BridgeBar bridges={[]} invites={[]} now={6000} />, guest({ joinedAt: null }))).toContain('Connecting');
  });
});

it('the texts exist in every language with the same placeholders', () => {
  const flat = (value: object, prefix = ''): [string, string][] => Object.entries(value).flatMap(([key, v]) =>
    typeof v === 'string' ? [[prefix + key, (v.match(/{\w+}/g) ?? []).sort().join()]] as [string, string][] : flat(v, `${prefix}${key}.`));
  const part = (m: typeof en) => flat({ callSent: m.Calls.callSent, sendFailed: m.Calls.sendFailed, transfer: m.Calls.transfer, bridge: m.Calls.bridge });
  for (const other of [es, ko, pt, hi]) expect(part(other as unknown as typeof en)).toEqual(part(en));
});
