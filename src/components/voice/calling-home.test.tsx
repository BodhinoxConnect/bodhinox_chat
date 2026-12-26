import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';

import en from '../../../messages/en.json';

const h = vi.hoisted(() => ({ data: null as object | null, isAdmin: false, isAgent: true }));
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('not_found'); } }));
vi.mock('@/hooks/use-can', () => ({ useCan: (action: string) => (action === 'send-messages' ? h.isAgent : h.isAdmin) }));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => ({ data: h.data }) }));

import { CallingHome } from './calling-home';

const render = (captures = false) => renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en}><CallingHome captures={captures} /></NextIntlClientProvider>);
const links = (captures?: boolean) => [...render(captures).matchAll(/href="([^"]+)"/g)].map((m) => m[1]);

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
