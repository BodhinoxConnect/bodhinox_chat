// Settings -> Saved replies: the customer-detail chips and their hints render
// in every locale (a broken ICU brace would throw or show the raw key).
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import en from '../../../messages/en.json';
import es from '../../../messages/es.json';
import ko from '../../../messages/ko.json';
import pt from '../../../messages/pt.json';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { QuickReplyVariableChips } from './quick-replies-manager';
import { QUICK_REPLY_VARIABLES, appendQuickReplyToken } from '@/lib/inbox/quick-reply-variables';

const render = (locale: string, messages: Record<string, unknown>) => {
  const errors: unknown[] = [];
  const html = renderToStaticMarkup(
    <NextIntlClientProvider locale={locale} timeZone="UTC" messages={messages} onError={(e) => errors.push(e)}>
      <QuickReplyVariableChips onAdd={() => {}} />
    </NextIntlClientProvider>,
  );
  return { html, errors };
};

describe('QuickReplyVariableChips', () => {
  for (const [locale, messages] of [['en', en], ['es', es], ['ko', ko], ['pt', pt]] as const) {
    it(`renders the eight chips and both examples in ${locale}`, () => {
      const { html, errors } = render(locale, messages as Record<string, unknown>);
      expect(errors).toEqual([]);
      expect(QUICK_REPLY_VARIABLES).toHaveLength(8);
      for (const v of QUICK_REPLY_VARIABLES) expect(html).toContain(`>{{${v}}}</button>`);
      expect(html).toContain('{{first_name|there}}');
      expect(html).toContain('{{custom.Field name}}');
      expect(html).not.toContain('Settings.quickReplies');
    });
  }
});

describe('appendQuickReplyToken', () => {
  it('adds a space only when the text does not already end in whitespace', () => {
    expect(appendQuickReplyToken('', '{{name}}')).toBe('{{name}}');
    expect(appendQuickReplyToken('Hi', '{{name}}')).toBe('Hi {{name}}');
    expect(appendQuickReplyToken('Hi ', '{{name}}')).toBe('Hi {{name}}');
    expect(appendQuickReplyToken('Hi\n', '{{name}}')).toBe('Hi\n{{name}}');
  });
});
