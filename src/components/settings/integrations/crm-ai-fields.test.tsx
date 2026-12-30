import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import { AiFieldsList, kindOf, saveAiFields, toggleAiField, type CrmAiChoice, type CrmAiEntry } from './crm-ai-fields';

const messages = JSON.parse(readFileSync('messages/en.json', 'utf8'));
const t = messages.Crm.aiFields;
const field = (name: string, over: Partial<CrmAiChoice> = {}): CrmAiChoice =>
  ({ name, label: `Field ${name}`, type: 'text', objects: ['contact'], auto_allowed: true, auto_refused: null, ...over });
const FIELDS = [field('a', { type: 'choice' }), field('t', { auto_allowed: false, auto_refused: 'text' }), field('n', { type: 'number', auto_allowed: false, auto_refused: 'number' }), field('s', { type: 'choice', auto_allowed: false, auto_refused: 'stage' }),
  field('m', { auto_allowed: false, auto_refused: 'money' })];
const entry = (name: string, auto = false): CrmAiEntry => ({ name, when: 'says so', auto });
const list = (over: Partial<React.ComponentProps<typeof AiFieldsList>> = {}) => renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={messages}>
  <AiFieldsList provider="hubspot" fields={FIELDS} entries={[]} missing={[]} savedAuto={[]} query="" isOwner onToggle={() => {}} onChange={() => {}} {...over} /></NextIntlClientProvider>)
  .replaceAll('&#x27;', "'");
const auto = (html: string, name: string) => new RegExp(`<[^>]*aria-label="Field ${name}: ${t.auto}"[^>]*>`).exec(html)?.[0] ?? '';

describe('fields the AI may propose (v3.4-e)', () => {
  it('takes at most ten, in order, and a new one always asks first', () => {
    const ten = Array.from({ length: 10 }, (_, i) => `f${i}`).reduce<CrmAiEntry[]>((all, name) => toggleAiField(all, name), []);
    expect(ten.map((e) => e.name)).toEqual(['f0', 'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9']);
    expect(ten.every((e) => !e.auto && e.when === '')).toBe(true);
    expect(toggleAiField(ten, 'f10')).toBe(ten);
    expect(toggleAiField(ten, 'f3')).toHaveLength(9);
  });

  it('the owner may tick "Apply without asking" where the server allows it; else the reason is there', () => {
    const html = list({ entries: [entry('a'), entry('t'), entry('n'), entry('s'), entry('m')] });
    expect(auto(html, 'a')).toContain('aria-checked="false"');
    expect(auto(html, 'a')).not.toContain('data-disabled');
    for (const [name, why] of [['t', t.refused.text], ['n', t.refused.number], ['s', t.refused.stage], ['m', t.refused.money]] as const) {
      expect(auto(html, name)).toContain('data-disabled');
      expect(auto(html, name)).toContain(`aria-describedby="crm-ai-${name}-why"`);
      expect(html).toContain(why);
    }
    expect(html).not.toContain(t.ownerOnly);
  });

  it('an admin sees the tick but cannot change it, nor the "when" the owner agreed to', () => {
    const html = list({ entries: [entry('a', true)], savedAuto: ['a'], isOwner: false });
    expect(auto(html, 'a')).toMatch(/aria-checked="true".*data-disabled|data-disabled.*aria-checked="true"/);
    expect(html).toContain(t.ownerOnly);
    expect(html).toMatch(/<textarea[^>]*disabled=""/);
    expect(list({ entries: [entry('a')], isOwner: false })).not.toMatch(/<textarea[^>]*disabled=""/);
  });

  it('names the type, and the kind of record where a CRM has two', () => {
    expect(list()).toContain(t.types.choice);
    expect(kindOf({ objects: ['contact'] }, 'hubspot')).toBeNull();
    expect(kindOf({ objects: ['Leads'] }, 'zoho')).toBe('lead');
    expect(kindOf({ objects: ['contact'] }, 'salesforce')).toBe('contact');
    expect(kindOf({ objects: ['lead', 'contact'] }, 'salesforce')).toBeNull();
    expect(list({ provider: 'zoho' })).toContain(`${t.types.text} · ${t.kinds.contact}`);
  });

  it('a saved field that is gone can only be taken off; an empty list says so', () => {
    const html = list({ entries: [entry('old')], missing: [{ name: 'old', label: 'Old one' }] });
    expect(html).toContain('Old one');
    expect(html).toContain(messages.Crm.display.missing);
    expect(html).not.toContain('<textarea');
    expect(list({ fields: [] })).toContain(t.none);
  });

  it('sends the whole list with three keys each', async () => {
    const send = vi.fn(async () => new Response('{}', { status: 200 }));
    expect(await saveAiFields(send, 'zoho', [{ ...entry('a', true), when: ' x ' }])).toBeNull();
    expect(send).toHaveBeenCalledWith('/api/integrations/crm/zoho', expect.objectContaining({ method: 'PATCH', body: '{"ai_write_fields":[{"name":"a","when":"x","auto":true}]}' }));
    expect(await saveAiFields(vi.fn(async () => new Response('{"code":"ai_list_too_long"}', { status: 400 })), 'zoho', [])).toBe('ai_list_too_long');
  });
});
