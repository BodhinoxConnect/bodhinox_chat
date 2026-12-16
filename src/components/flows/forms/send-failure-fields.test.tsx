// The "Continue on a Failed path" block of a message step (v1.3-f).
import React, { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ editor: null as { sendFailurePath: boolean } | null }));
vi.mock('next-intl', async (load) => ({ ...(await load<typeof import('next-intl')>()), useTranslations: () => (key: string) => key }));
vi.mock('../flow-editor-state', async (load) => ({
  ...(await load<typeof import('../flow-editor-state')>()),
  useOptionalFlowEditor: () => h.editor,
}));

import type { BuilderNode } from '../shared';
import { SendFailureFields } from './node-config-form';

const onUpdateConfig = vi.fn();
const render = (node_type: BuilderNode['node_type'], config: Record<string, unknown> = {}, showTiming?: boolean) =>
  SendFailureFields({ node: { node_key: 'step', node_type, config }, allNodes: [], showTiming, onUpdateConfig });
/** Every element of a rendered tree that has `prop`. */
function withProp(tree: ReactNode, prop: string): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(tree)) return tree.flatMap((child) => withProp(child, prop));
  if (!isValidElement<Record<string, unknown>>(tree)) return [];
  return [...(prop in tree.props ? [tree as ReactElement<Record<string, unknown>>] : []), ...withProp(tree.props.children as ReactNode, prop)];
}

beforeEach(() => { h.editor = { sendFailurePath: true }; onUpdateConfig.mockClear(); });

it('is hidden while the switch is off, outside an editor, and on steps that send nothing', () => {
  expect(render('condition')).toBeNull();
  expect(render('google_sheets', { failure_next: '' })).toBeNull();
  h.editor = { sendFailurePath: false };
  expect(render('send_message')).toBeNull();
  h.editor = null;
  expect(render('send_message')).toBeNull();
});

it('turns the path on and off', () => {
  const [off] = withProp(render('send_message'), 'onCheckedChange');
  expect(off.props.checked).toBe(false);
  (off.props.onCheckedChange as (on: boolean) => void)(true);
  expect(onUpdateConfig).toHaveBeenLastCalledWith({ failure_next: '' });
  const tree = render('send_message', { failure_next: 'backup' });
  const [on] = withProp(tree, 'onCheckedChange');
  expect(on.props.checked).toBe(true);
  (on.props.onCheckedChange as (on: boolean) => void)(false);
  expect(onUpdateConfig).toHaveBeenLastCalledWith({ failure_next: undefined });
  const [next] = withProp(tree, 'currentKey');
  (next.props.onChange as (v: string) => void)('other');
  expect(onUpdateConfig).toHaveBeenLastCalledWith({ failure_next: 'other' });
  expect(renderToStaticMarkup(<>{render('send_message')}</>)).toContain('form.failurePathHint');
});

it('stays visible on a step that has a path, so it can be removed after the switch is off or with options folded', () => {
  h.editor = { sendFailurePath: false };
  expect(render('send_message', { failure_next: '' })).not.toBeNull();
  h.editor = { sendFailurePath: true };
  expect(render('send_message', {}, false)).toBeNull();
  expect(render('send_message', { failure_next: 'x' }, false)).not.toBeNull();
});
