// The Create task button of a message (v1.3-i).
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { expect, it, vi } from 'vitest';
import messages from '../../../messages/en.json';
import type { Message } from '@/types';
import { MessageActions } from './message-actions';

const message = { id: 'm1', sender_type: 'customer', content_type: 'text', content_text: 'my secret text' } as Message;
const render = (over: Partial<Message>, onCreateTask?: () => void) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
    <MessageActions message={{ ...message, ...over }} onCreateTask={onCreateTask}><p>bubble</p></MessageActions>
  </NextIntlClientProvider>);

it('appears only with a handler, without the message\'s text, and not on a deleted message', () => {
  expect(render({})).not.toContain('Create task');
  const html = render({}, vi.fn());
  expect(html).toContain('aria-label="Create task"');
  expect(html).not.toContain('my secret text');
  expect(render({ deleted_by_customer_at: '2027-01-01T00:00:00Z' }, vi.fn())).not.toContain('Create task');
});

const renderHide = (over: Partial<Message>, onHide?: () => void) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
    <MessageActions message={{ ...message, ...over }} onHide={onHide}><p>bubble</p></MessageActions>
  </NextIntlClientProvider>);

it('shows Hide from team (v2.4-j) only with a handler and not on a deleted message', () => {
  expect(renderHide({})).not.toContain('Hide from team');
  expect(renderHide({}, vi.fn())).toContain('aria-label="Hide from team"');
  expect(renderHide({ deleted_by_customer_at: '2027-01-01T00:00:00Z' }, vi.fn())).not.toContain('Hide from team');
});

const renderTicket = (over: Partial<Message>, onCreateTicket?: () => void) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
    <MessageActions message={{ ...message, ...over }} onCreateTicket={onCreateTicket}><p>bubble</p></MessageActions>
  </NextIntlClientProvider>);

it('shows Create ticket (v2.2-d) only with a handler, without the message\'s text, and not on a deleted message', () => {
  expect(renderTicket({})).not.toContain('Create ticket');
  const html = renderTicket({}, vi.fn());
  expect(html).toContain('aria-label="Create ticket"');
  expect(html).not.toContain('my secret text');
  expect(renderTicket({ deleted_by_customer_at: '2027-01-01T00:00:00Z' }, vi.fn())).not.toContain('Create ticket');
});

it('opens the message\'s menu for Remind me alone (A04, 197), and not on a deleted message', () => {
  const html = (tools?: object, over: Partial<Message> = {}) => renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      <MessageActions message={{ ...message, ...over }} tools={tools}><p>bubble</p></MessageActions>
    </NextIntlClientProvider>);
  expect(html({})).not.toContain('data-message-more');
  expect(html({ onRemind: vi.fn() })).toContain('data-message-more');
  expect(html({ onRemind: vi.fn() }, { deleted_by_customer_at: '2027-01-01T00:00:00Z' })).not.toContain('data-message-more');
});
