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
