// v2.4-i: the extra wordings field of a DM step. No DOM in unit tests: the component is called as a
// function (useTranslations mocked) and its element tree is walked to press the buttons.
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) => (values ? `${key}:${JSON.stringify(values)}` : key),
  useFormatter: () => ({ number: (value: number) => `${Math.round(value * 100)}%` }),
}));
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import { renderToStaticMarkup } from 'react-dom/server';
import { WordingsField, WordingStatsList } from './wordings-field';
import { AddRowButton } from './message-bubble';
import { TextRow } from './fields';

type El = React.ReactElement<Record<string, unknown>>;
function find(node: unknown, match: (el: El) => boolean, out: El[] = []): El[] {
  if (Array.isArray(node)) { node.forEach((n) => find(n, match, out)); return out; }
  if (!node || typeof node !== 'object' || !('props' in node)) return out;
  const el = node as El;
  if (match(el)) out.push(el);
  find(el.props.children, match, out);
  return out;
}
const render = (value: string[] | undefined, onChange = vi.fn()) =>
  WordingsField({ value, onChange, maxLength: 4096 }) as unknown;

afterEach(() => vi.unstubAllEnvs());

describe('WordingsField', () => {
  it('renders nothing while NEXT_PUBLIC_DM_VARIATIONS_ENABLED is unset', () => {
    vi.stubEnv('NEXT_PUBLIC_DM_VARIATIONS_ENABLED', '');
    expect(render(['B'])).toBeNull();
  });

  it('adds wordings up to 4, then the add button is disabled', () => {
    vi.stubEnv('NEXT_PUBLIC_DM_VARIATIONS_ENABLED', 'true');
    let value: string[] = [];
    const onChange = vi.fn((next: string[]) => { value = next; });
    for (let i = 0; i < 4; i += 1) {
      const add = find(render(value, onChange), (el) => el.type === AddRowButton)[0];
      expect(add.props.disabled).toBe(false);
      (add.props.onClick as () => void)();
    }
    expect(value).toEqual(['', '', '', '']);
    const tree = render(value, onChange);
    expect(find(tree, (el) => el.type === TextRow)).toHaveLength(4);
    const add = find(tree, (el) => el.type === AddRowButton)[0];
    expect(add.props.disabled).toBe(true);
    (add.props.onClick as () => void)();
    expect(onChange).toHaveBeenCalledTimes(4);
  });

  it('left-c: shows the counts of the wordings the step has now, and nothing without counts', () => {
    vi.stubEnv('NEXT_PUBLIC_DM_VARIATIONS_ENABLED', 'true');
    const lists = (stats?: { index: number; sends: number; replies: number }[], value: string[] = ['B']) =>
      find(WordingsField({ value, onChange: vi.fn(), maxLength: 4096, stats }) as unknown, (el) => el.type === WordingStatsList);
    expect(lists()).toEqual([]);
    expect(lists([])).toEqual([]);
    expect(lists([{ index: 0, sends: 1, replies: 0 }], [])).toEqual([]);
    const [list] = lists([{ index: 0, sends: 8, replies: 2 }, { index: 3, sends: 5, replies: 5 }]);
    const html = renderToStaticMarkup(list).replaceAll('&quot;', '"');
    expect(html).toContain('wordingStat:{"n":1,"sends":8,"replies":2,"rate":"25%"}');
    expect(html).toContain('wordingStat:{"n":2,"sends":0,"replies":0,"rate":"0%"}');
    expect(html).not.toContain('"n":4');
    expect(html).toContain('wordingStatsHint');
  });

  it('removing calls onChange with the shorter array, and [] after the last one', () => {
    vi.stubEnv('NEXT_PUBLIC_DM_VARIATIONS_ENABLED', 'true');
    const onChange = vi.fn();
    const remove = (value: string[], i: number) => {
      const buttons = find(render(value, onChange), (el) => el.props['aria-label'] === 'removeWording');
      (buttons[i].props.onClick as () => void)();
    };
    remove(['B', 'C', 'D'], 1);
    expect(onChange).toHaveBeenLastCalledWith(['B', 'D']);
    remove(['B'], 0);
    expect(onChange).toHaveBeenLastCalledWith([]);
  });
});
