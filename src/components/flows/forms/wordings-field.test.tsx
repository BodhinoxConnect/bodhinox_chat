// v2.4-i: the extra wordings field of a DM step. No DOM in unit tests: the component is called as a
// function (useTranslations mocked) and its element tree is walked to press the buttons.
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));

import { WordingsField } from './wordings-field';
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
