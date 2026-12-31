import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import { DisplayFieldsList, saveDisplayFields, toggleDisplayField } from './crm-display-fields';

const messages = JSON.parse(readFileSync('messages/en.json', 'utf8'));
const FIELDS = Array.from({ length: 10 }, (_, i) => ({ name: `f${i}`, label: `Field ${i}`, type: 'text' as const }));

describe('CRM fields beside the chat (v2.1-h)', () => {
  it('keeps the order picked and never takes a ninth', () => {
    let picked: string[] = [];
    for (const name of ['f3', 'f1', 'f7']) picked = toggleDisplayField(picked, name);
    expect(picked).toEqual(['f3', 'f1', 'f7']);
    expect(toggleDisplayField(picked, 'f1')).toEqual(['f3', 'f7']);
    const eight = FIELDS.slice(0, 8).map((f) => f.name);
    expect(toggleDisplayField(eight, 'f9')).toEqual(eight);
    const html = renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={messages}>
      <DisplayFieldsList fields={FIELDS} picked={eight} missing={[]} query="" onToggle={() => {}} /></NextIntlClientProvider>);
    expect(html.match(/data-disabled=""/g)?.length ?? html.match(/disabled=""/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it('sends only the names, in order', async () => {
    const send = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    expect(await saveDisplayFields(send, 'hubspot', { display_fields: ['f2', 'f0'] })).toBeNull();
    expect(send).toHaveBeenCalledWith('/api/integrations/crm/hubspot', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ display_fields: ['f2', 'f0'] }) }));
    send.mockResolvedValueOnce(new Response(JSON.stringify({ code: 'invalid_request' }), { status: 400 }));
    expect(await saveDisplayFields(send, 'hubspot', { display_fields: ['zz'] })).toBe('invalid_request');
  });
});

describe('the fields the AI may use (v3.4-d)', () => {
  const list = (ai?: string[]) => renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={messages}>
    <DisplayFieldsList fields={FIELDS} picked={['f0', 'f2']} missing={[]} query="" ai={ai} onToggle={() => {}} onToggleAi={() => {}} /></NextIntlClientProvider>);

  it('offers a tick under each shown field only, and none at all while the switch is off', () => {
    expect(list()).not.toContain(messages.Crm.display.aiUse);
    const html = list(['f2']);
    const ticks = [...html.matchAll(/<[^>]*aria-label="([^"]*: AI may use[^"]*)"[^>]*>/g)];
    expect(ticks.map((m) => [m[1].split(':')[0], m[0].includes('aria-checked="true"')])).toEqual([['Field 0', false], ['Field 2', true]]);
  });

  it('sends the ticks alone or with the shown fields', async () => {
    const send = vi.fn<(...args: unknown[]) => Promise<Response>>(async () => new Response('{}', { status: 200 }));
    await saveDisplayFields(send as never, 'zoho', { ai_read_fields: ['f2'] });
    await saveDisplayFields(send as never, 'zoho', { display_fields: ['f2'], ai_read_fields: [] });
    expect(send.mock.calls.map((call) => (call[1] as RequestInit).body)).toEqual(['{"ai_read_fields":["f2"]}', '{"display_fields":["f2"],"ai_read_fields":[]}']);
  });
});
