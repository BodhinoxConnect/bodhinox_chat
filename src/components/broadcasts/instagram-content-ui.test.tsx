// Backlog 69 on screen: what an Instagram campaign sends and when, and nothing new while the server does not offer it.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, expect, it, vi } from 'vitest';

type Props = Record<string, unknown> & { children?: React.ReactNode };
const h = vi.hoisted(() => ({ selects: [] as Props[], segments: [] as Props[], pickers: [] as Props[], buttons: [] as Props[] }));
vi.mock('@/components/ui/option-select', () => ({ OptionSelect: (p: Props) => { h.selects.push(p); return null; } }));
vi.mock('@/components/ui/segmented-control', () => ({ SegmentedControl: (p: Props) => { h.segments.push(p); return null; } }));
vi.mock('@/components/ui/date-picker', () => ({ DatePicker: (p: Props) => { h.pickers.push(p); return null; } }));
vi.mock('@/components/ui/button', () => ({ Button: (p: Props) => { h.buttons.push(p); return <button disabled={!!p.disabled}>{p.children}</button>; } }));

import messages from '../../../messages/en.json';
import { InstagramMessageStep, InstagramReviewStep, type InstagramContentPicker, type InstagramTime } from './instagram-steps';
import { InstagramPhonePreview } from './instagram-phone-preview';
import { prefillFromBroadcast } from './wizard-prefill';
import type { Broadcast } from '@/types';

const draw = (node: React.ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale="en" timeZone="UTC" messages={messages}>{node}</NextIntlClientProvider>);
const onNext = vi.fn(), onChange = vi.fn(), onSend = vi.fn();
const options = { templates: [{ id: 't1', name: 'New sarees', kind: 'cards' as const, payload: {} }], flows: [] };
const message = (content?: Partial<InstagramContentPicker>, text = '') => draw(<InstagramMessageStep text={text} onTextChange={vi.fn()} onNext={onNext} onBack={vi.fn()}
  content={content && { value: null, options, onChange, onRetry: vi.fn(), ...content }} />);
const time: InstagramTime = { later: true, at: '2099-06-01T10:00', onChange, scheduled: new Date('2099-06-01T04:30:00Z'), timeZone: 'Asia/Kolkata', allowed: true };
const review = (t?: Partial<InstagramTime>, sends?: string) => draw(<InstagramReviewStep name="Sale" onNameChange={vi.fn()} sends={sends} time={t && { ...time, ...t }} audience={{ type: 'all' }}
  audienceLabel="All contacts" sending={false} onSend={onSend} onBack={vi.fn()} />);
/** Presses the last button of the step. */
const press = () => (h.buttons.at(-1)!.onClick as () => void)();
beforeEach(() => { for (const list of Object.values(h)) list.length = 0; onNext.mockClear(); onChange.mockClear(); onSend.mockClear(); });

it('shows today\'s two steps while it is not offered', () => {
  expect(message()).toContain('Write the message');
  expect(h.segments).toEqual([]);
  const page = review();
  expect(page).toContain('Instagram campaigns send right away');
  expect([h.segments, h.pickers]).toEqual([[], []]);
  press();
  expect(onSend).toHaveBeenCalledTimes(1);
});

it('offers text, a saved message and a flow, and goes on only with one that exists', () => {
  expect(message({}, 'Hi')).toContain('<textarea');
  const [what] = h.segments as { value: string; options: { value: string }[]; onValueChange: (v: string) => void }[];
  expect([what.value, what.options.map((o) => o.value)]).toEqual(['text', ['text', 'template', 'flow']]);
  what.onValueChange('template'); what.onValueChange('text');
  expect(onChange.mock.calls).toEqual([[{ type: 'template', id: '' }], [null]]);
  press();
  expect(onNext).toHaveBeenCalledTimes(1);

  expect(message({ value: { type: 'template', id: 't1' } })).not.toContain('<textarea');
  expect(h.selects.at(-1)).toMatchObject({ value: 't1', options: [{ value: 't1', label: 'New sarees' }] });
  press();
  expect(onNext).toHaveBeenCalledTimes(2);
  // Not chosen yet, or gone since the campaign was copied.
  for (const id of ['', 'gone']) { message({ value: { type: 'template', id } }); expect(h.selects.at(-1)!.value).toBe(''); press(); }
  expect(message({ value: { type: 'flow', id: '' } })).toContain('No live Instagram flow yet.');
  press();
  expect(message({ value: { type: 'flow', id: 'f' }, options: 'failed' })).toMatch(/role="alert"[^>]*>Couldn&#x27;t load/);
  press();
  expect(onNext).toHaveBeenCalledTimes(2);
});

it('sends later only at a time to come', () => {
  const page = review({}, 'New sarees');
  for (const text of ['New sarees', 'Jun 1, 2099', 'Asia/Kolkata']) expect(page).toContain(text);
  expect(page).not.toContain('Instagram campaigns send right away');
  press();
  expect(onSend).toHaveBeenCalledTimes(1);
  review({ scheduled: new Date(Date.now() - 1000) }); press();
  review({ scheduled: null }); press();
  expect(onSend).toHaveBeenCalledTimes(1);
  expect(review({ at: '', scheduled: null })).toContain('Choose a time');
  expect(h.buttons.at(-1)!.disabled).toBe(true);
  // Without scheduled campaigns in the plan "later" cannot be chosen.
  review({ later: false, allowed: false });
  expect((h.segments.at(-1)!.options as { value: string; disabled?: boolean }[])[1]).toMatchObject({ value: 'later', disabled: true });
});

it('draws the saved message in the preview, and a copy keeps what the campaign sends', () => {
  const show = (saved?: unknown) => draw(<InstagramPhonePreview text="" emptyLabel="nothing" saved={saved} />);
  expect(show()).toContain('nothing');
  const card = show({ cards: [{ title: 'Red saree', buttons: [{ type: 'web_url', title: 'Open', url: 'https://shop.example' }] }] });
  expect(card).toContain('Red saree'); expect(card).toContain('Open');
  const button = show({ text: 'Sale today', buttons: [{ type: 'postback', title: 'Tell me', payload: 'x' }] });
  expect(button).toContain('Sale today'); expect(button).toContain('Tell me');
  const copy = (content?: object) => prefillFromBroadcast({ id: 'b', name: 'Sale', channel: 'instagram', message_text: null, audience_filter: { type: 'all' },
    template_variables: content ? { $instagram: content } : null } as unknown as Broadcast).content;
  expect(copy({ kind: 'cards', template_id: 't1', name: 'New sarees', payload: {} })).toEqual({ type: 'template', id: 't1' });
  expect(copy({ kind: 'flow', flow_id: 'f1', name: 'Welcome' })).toEqual({ type: 'flow', id: 'f1' });
  expect(copy()).toBeNull();
});
