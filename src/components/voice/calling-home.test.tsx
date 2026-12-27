import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';

import en from '../../../messages/en.json';

const h = vi.hoisted(() => ({ data: null as object | null, isAdmin: false, isAgent: true, closed: '' }));
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('not_found'); } }));
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/hooks/use-can', () => ({ useCan: (action: string, area?: string) => area === 'calls' && (action === 'send-messages' ? h.isAgent : h.isAdmin) }));
vi.mock('@/hooks/use-area', () => ({ useAreaAccess: () => ({ isOpen: (href: string) => !h.closed || !href.startsWith(h.closed) }) }));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => ({ data: h.data }) }));

import CallingAgentPage from '@/app/(dashboard)/calling-agent/page';
import CheckPage from '@/app/(dashboard)/calling-agent/check/page';
import { CallChecks } from './call-checks';
import { CallingHome } from './calling-home';

const render = (captures = false, checks = false) => renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en}><CallingHome captures={captures} checks={checks} /></NextIntlClientProvider>);
const links = (captures?: boolean, checks?: boolean) => [...render(captures, checks).matchAll(/href="([^"]+)"/g)].map((m) => m[1]);

describe('Calling agent page', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('links to the agents and calls, and to the settings for admins only', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_AGENT_ENABLED', 'true');
    h.data = { voice: { available: true } };
    h.isAdmin = false;
    expect(links()).toEqual(['/agents?tab=agents', '/inbox/calls']);
    h.isAdmin = true;
    expect(links()).toEqual(['/agents?tab=agents', '/inbox/calls', '/settings?tab=voice']);
    expect(render()).toContain('Calling agent');
    // A custom role without AI has no link to the agents.
    h.closed = '/agents';
    expect(links()).toEqual(['/inbox/calls', '/settings?tab=voice']);
    h.closed = '';
  });

  it('links to the captured details only while calls are read for them', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_AGENT_ENABLED', 'true');
    h.data = { voice: { available: true } };
    h.isAdmin = false;
    expect(links(true)).toEqual(['/agents?tab=agents', '/inbox/calls', '/calling-agent/captures']);
    expect(links(false)).not.toContain('/calling-agent/captures');
    // Not for a viewer: the list would refuse.
    h.isAgent = false;
    expect(links(true)).not.toContain('/calling-agent/captures');
    h.isAgent = true;
    // Nor for a custom role without contacts.
    h.closed = '/contacts';
    expect(links(true)).toEqual(['/agents?tab=agents', '/inbox/calls']);
    h.closed = '';
  });

  it('links to the weekly check only while its switch is on, for agents and up', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_AGENT_ENABLED', 'true');
    h.data = { voice: { available: true } };
    h.isAdmin = false;
    expect(links(false, true)).toEqual(['/agents?tab=agents', '/inbox/calls', '/calling-agent/check']);
    expect(links(true, false)).not.toContain('/calling-agent/check');
    h.isAgent = false;
    expect(links(false, true)).not.toContain('/calling-agent/check');
    h.isAgent = true;
  });

  it('without VOICE_LINES_ENABLED the check page is not found and nothing links to it', () => {
    for (const name of ['VOICE_AGENT_ENABLED', 'NEXT_PUBLIC_VOICE_AGENT_ENABLED', 'VOICE_LINES_ENABLED']) vi.stubEnv(name, 'true');
    h.data = { voice: { available: true } };
    const home = () => renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en}><CallingAgentPage /></NextIntlClientProvider>);
    expect(home()).toContain('/calling-agent/check');
    expect(CheckPage().type).toBe(CallChecks);
    vi.stubEnv('VOICE_LINES_ENABLED', '');
    expect(home()).toContain('/inbox/calls');
    expect(home()).not.toContain('/calling-agent/check');
    expect(() => CheckPage()).toThrow('not_found');
    vi.stubEnv('VOICE_LINES_ENABLED', 'true');
    for (const off of ['VOICE_AGENT_ENABLED', 'NEXT_PUBLIC_VOICE_AGENT_ENABLED']) {
      vi.stubEnv(off, '');
      expect(() => CheckPage(), off).toThrow('not_found');
      vi.stubEnv(off, 'true');
    }
  });

  it('waits for the channel state, then is not found without AI phone calls', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_AGENT_ENABLED', 'true');
    h.data = null;
    expect(render()).toBe('');
    h.data = {};
    expect(() => render()).toThrow('not_found');
    vi.stubEnv('NEXT_PUBLIC_VOICE_AGENT_ENABLED', 'false');
    h.data = { voice: { available: true } };
    expect(() => render()).toThrow('not_found');
  });
});
