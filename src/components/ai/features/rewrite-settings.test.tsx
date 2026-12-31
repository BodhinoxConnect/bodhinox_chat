// v1.3-g: the Polish row and its settings: hidden while the deployment switch is off, ten prompts at most,
// and the requests the editor makes.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.authFetch }));

import en from '../../../../messages/en.json';
import { FEATURES, visibleFeatures } from './features-view';
import { loadPrompts, removePrompt, savePrompt } from './rewrite-prompts-api';
import { BrandToneEditor, PromptList } from './rewrite-settings';

const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={{ AiStudio: en.AiStudio, UiKit: en.UiKit }} timeZone="UTC">{node}</NextIntlClientProvider>);
const reply = (status: number, body: unknown) => h.authFetch.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
const prompts = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `p${i}`, position: i, label: `Prompt ${i}`, instruction: 'Do it' }));
const list = (n: number) => render(<PromptList prompts={prompts(n)} busy={false} onSave={async () => true} onDelete={async () => true} />);
const button = (html: string, text: string) => [...html.matchAll(/<button[^>]*>.*?<\/button>/g)].map((m) => m[0]).find((b) => b.includes(text)) ?? '';
/** The disabled attribute, not the "disabled:" classes. */
const isDisabled = (markup: string) => /\sdisabled=""/.test(markup);

beforeEach(() => { h.authFetch.mockReset(); });

describe('visibleFeatures', () => {
  it('shows Polish after Translation only while the deployment offers it', () => {
    const base = FEATURES.filter((f) => f.key !== 'rewrite' && f.key !== 'transcribe' && f.key !== 'goodsOrders' && f.key !== 'callDetails');
    expect(visibleFeatures(false, false, false, false)).toEqual(base);
    const keys = visibleFeatures(true, false, false, false).map((f) => f.key);
    expect(keys[keys.indexOf('translate') + 1]).toBe('rewrite');
    expect(keys).not.toContain('transcribe');
  });
  it('shows voice note transcripts only while the deployment offers them', () => {
    expect(visibleFeatures(false, true, false, false).map((f) => f.key)).toEqual(['suggest', 'summary', 'assess', 'label', 'translate', 'transcribe', 'route', 'insights']);
  });
  it('shows AI orders for goods that ship only while the deployment offers them (left-d)', () => {
    expect(visibleFeatures(true, true, false, false).map((f) => f.key)).not.toContain('goodsOrders');
    const keys = visibleFeatures(false, false, true, false).map((f) => f.key);
    expect(keys[keys.indexOf('route') + 1]).toBe('goodsOrders');
  });
});

describe('Polish settings', () => {
  it('counts the prompts and stops adding at ten', () => {
    expect(list(3)).toContain('3 of 10');
    expect(button(list(3), 'Add prompt')).not.toBe('');
    expect(isDisabled(button(list(3), 'Add prompt'))).toBe(false);
    expect(isDisabled(button(list(10), 'Add prompt'))).toBe(true);
    expect(list(10)).toContain('Delete one to add another');
  });

  it('offers Clear only when a brand tone is saved', () => {
    const tone = (value: string | null) => render(<BrandToneEditor value={value} busy={false} onSave={async () => true} />);
    expect(button(tone(null), 'Clear')).toBe('');
    expect(button(tone('Warm'), 'Clear')).not.toBe('');
    expect(isDisabled(button(tone('Warm'), 'Save'))).toBe(true);
  });

  it('calls the prompt routes and names each refusal', async () => {
    const input = { label: 'A', instruction: 'B' };
    reply(201, { prompt: {} });
    expect(await savePrompt(null, input)).toBeNull();
    expect(h.authFetch).toHaveBeenLastCalledWith('/api/ai/assist/rewrite/prompts', expect.objectContaining({ method: 'POST', body: JSON.stringify(input) }));
    reply(409, { code: 'limit' });
    expect(await savePrompt(null, input)).toBe('limit');
    reply(200, {});
    expect(await savePrompt('p1', input)).toBeNull();
    expect(h.authFetch).toHaveBeenLastCalledWith('/api/ai/assist/rewrite/prompts/p1', expect.objectContaining({ method: 'PATCH' }));
    reply(404, { code: 'not_found' });
    expect(await removePrompt('p1')).toBe('not_found');
    h.authFetch.mockRejectedValueOnce(new Error('offline'));
    expect(await removePrompt('p1')).toBe('failed');
    reply(200, { prompts: prompts(1) });
    expect(await loadPrompts()).toEqual(prompts(1));
    reply(500, {});
    expect(await loadPrompts()).toBeNull();
  });
});
