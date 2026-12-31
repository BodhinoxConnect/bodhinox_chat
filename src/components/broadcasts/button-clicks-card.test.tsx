// Backlog 313 b on screen: the card of clicks per button, and when it stays away.
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import en from '../../../messages/en.json';
import type { ButtonClicks } from '@/lib/broadcasts/button-clicks';
import { ButtonClicksCard, ButtonClicksView } from './button-clicks-card';

const html = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>{node}</NextIntlClientProvider>);
const view = (over: Partial<ButtonClicks>) => html(<ButtonClicksView clicks={{ versions: [], devices: [], countries: [], ...over }} />)
  .split(/<[^>]+>/).filter(Boolean).join(' ');

describe('clicks per button', () => {
  it('shows nothing before (or without) an answer, and for a campaign without buttons', () => {
    expect(html(<ButtonClicksCard broadcastId="b" status="sent" />)).toBe('');
    expect(view({ versions: [{ label: null, link: null, answers: [] }] })).toBe('');
  });

  it('names each button and says that the rows do not add up', () => {
    const out = view({ versions: [{ label: null, link: { name: 'Shop now', people: 1200, opens: 1500 }, answers: [{ name: 'Yes', people: 1 }, { name: 'No', people: 0 }] }] });
    for (const part of ['Shop now', '1,200 people opened it', '1,500 opens', 'Yes', '1 person tapped it', 'No', '0 people tapped it', 'do not add up']) expect(out).toContain(part);
    expect(out).not.toMatch(/Version|Device|Country|Not known/);
  });

  it('keeps versions apart, and names device and country, Other and Not known', () => {
    const out = view({
      versions: [{ label: 'A', link: { name: null, people: 7, opens: 7 }, answers: [] }, { label: 'B', link: null, answers: [{ name: 'Later', people: 2 }] }],
      devices: [{ key: 'mobile', people: 6 }, { key: null, people: 1 }], countries: [{ key: 'IN', people: 5 }, { key: 'other', people: 2 }],
    });
    for (const part of ['Version A', 'Link button', 'Version B', 'Later', 'Device', 'Phone', 'Not known', 'Country', 'India', 'Other', 'Fewer than 5']) expect(out).toContain(part);
  });
});
