import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';

import en from '../../../messages/en.json';

const h = vi.hoisted(() => ({ data: null as object | null, isAdmin: false, closed: '' }));
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('not_found'); } }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => h.isAdmin }));
vi.mock('@/hooks/use-area', () => ({ useAreaAccess: () => ({ isOpen: (href: string) => !h.closed || !href.startsWith(h.closed) }) }));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => ({ data: h.data }) }));

import { CallingHome } from './calling-home';

const render = () => renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en}><CallingHome /></NextIntlClientProvider>);
const links = () => [...render().matchAll(/href="([^"]+)"/g)].map((m) => m[1]);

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

  it('waits for the channel state, then is not found without AI phone calls', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_AGENT_ENABLED', 'true');
    h.data = null;
    expect(render()).toBe('');
    h.data = {};
    expect(render).toThrow('not_found');
    vi.stubEnv('NEXT_PUBLIC_VOICE_AGENT_ENABLED', 'false');
    h.data = { voice: { available: true } };
    expect(render).toThrow('not_found');
  });
});
