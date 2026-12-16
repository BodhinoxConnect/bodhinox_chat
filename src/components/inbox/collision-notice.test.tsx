import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import en from '../../../messages/en.json';
import es from '../../../messages/es.json';
import ko from '../../../messages/ko.json';
import pt from '../../../messages/pt.json';

const buttons = vi.hoisted(() => [] as { children: React.ReactNode; onClick: () => void }[]);
vi.mock('@/components/ui/button', () => ({
  Button: (props: { children: React.ReactNode; onClick: () => void }) => {
    buttons.push(props);
    return <button>{props.children}</button>;
  },
}));

import { CollisionBanner, CollisionSendWarning } from './collision-notice';

const render = (node: React.ReactNode) =>
  renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en}>{node}</NextIntlClientProvider>);
const here = (name: string) => ({ name, typing: false });
const typing = (name: string) => ({ name, typing: true });

describe('CollisionBanner', () => {
  it('renders nothing when nobody else is here', () => {
    expect(render(<CollisionBanner others={[]} />)).toBe('');
  });

  it('says who is here', () => {
    const one = render(<CollisionBanner others={[here('Priya')]} />);
    expect(one).toContain('Priya is also here');
    expect(one).toContain('data-collision-banner');
    expect(one).toContain('role="status"');
    expect(one).toContain('aria-live="polite"');
    expect(render(<CollisionBanner others={[here('Priya'), here('Arjun')]} />)).toContain('Priya and Arjun are also here');
    expect(render(<CollisionBanner others={[here('Priya'), here('Arjun'), here('Meera')]} />)).toContain('Priya and 2 others are also here');
    expect(render(<CollisionBanner others={[here('Priya'), here('B'), here('C'), here('D')]} />)).toContain('Priya and 3 others are also here');
  });

  it('says who is typing, and typing wins', () => {
    expect(render(<CollisionBanner others={[here('Priya'), typing('Arjun')]} />)).toContain('Arjun is typing…');
    expect(render(<CollisionBanner others={[typing('Priya'), typing('Arjun')]} />)).toContain('Priya and Arjun are typing…');
    expect(render(<CollisionBanner others={[typing('A'), typing('B'), typing('C')]} />)).toContain('3 teammates are typing…');
  });

  it('falls back to "A teammate" for a member without a name', () => {
    expect(render(<CollisionBanner others={[here('')]} />)).toContain('A teammate is also here');
  });

  it('escapes names', () => {
    expect(render(<CollisionBanner others={[here('<b>x</b>')]} />)).not.toContain('<b>x</b>');
  });
});

describe('CollisionSendWarning', () => {
  it('names the typist and wires Send anyway and Wait', () => {
    buttons.length = 0;
    const onSendAnyway = vi.fn();
    const onCancel = vi.fn();
    const html = render(<CollisionSendWarning names={['Priya']} count={1} onSendAnyway={onSendAnyway} onCancel={onCancel} />);
    expect(html).toContain('Priya is typing a reply in this chat.');
    expect(html).toContain('data-collision-warning');
    expect(html).toContain('role="alert"');
    const send = buttons.find((b) => b.children === 'Send anyway');
    const wait = buttons.find((b) => b.children === 'Wait');
    send?.onClick();
    expect(onSendAnyway).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
    wait?.onClick();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('counts several typists and falls back for an empty name', () => {
    expect(render(<CollisionSendWarning names={['A', 'B']} count={2} onSendAnyway={() => {}} onCancel={() => {}} />)).toContain(
      '2 teammates are typing replies in this chat.'
    );
    expect(render(<CollisionSendWarning names={['']} count={1} onSendAnyway={() => {}} onCancel={() => {}} />)).toContain(
      'A teammate is typing a reply in this chat.'
    );
  });
});

describe('translations', () => {
  const keys = Object.keys(en.Inbox.collision);
  it.each([
    ['es', es],
    ['ko', ko],
    ['pt', pt],
  ] as const)('%s has every collision key and the eye-dot label', (_lang, messages) => {
    expect(Object.keys(messages.Inbox.collision).sort()).toEqual([...keys].sort());
    for (const key of keys) expect((messages.Inbox.collision as Record<string, string>)[key]).toBeTruthy();
    expect(messages.Inbox.conversationList.viewingDot).toBeTruthy();
  });

  it('en has the eye-dot label', () => {
    expect(en.Inbox.conversationList.viewingDot).toBe('A teammate has this chat open');
  });
});
