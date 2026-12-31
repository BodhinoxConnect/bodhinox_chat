// The support window that takes a member's custom role away (v3.2-a): one press is one request, and a refusal keeps it open.
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ api: vi.fn(), success: vi.fn() }));
vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original<typeof import('react')>()));
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('sonner', () => ({ toast: { success: h.success } }));
vi.mock('../../../_components/platform-api', () => ({ platformApi: h.api, useErrorText: () => () => 'It did not work' }));

import { mount } from '@/test/hook-runner';
import { MemberSupportAction } from './member-support-action';

type Props = Record<string, unknown> & { children?: ReactNode };
const all = (node: ReactNode): ReactElement<Props>[] => (Array.isArray(node) ? node.flatMap(all)
  : isValidElement<Props>(node) ? [node, ...all(node.props.children)] : []);

let view: ReturnType<typeof mount<ReactNode>>;
const find = (match: (el: ReactElement<Props>) => boolean) => all(view.result()).find(match)?.props;
const submitButton = () => find((el) => el.props.type === 'submit')!;
const open = () => find((el) => 'onOpenChange' in el.props)!.open;
const submit = () => { if (!submitButton().disabled) (find((el) => el.type === 'form')!.onSubmit as (e: unknown) => void)({ preventDefault() {} }); };

beforeEach(async () => {
  vi.clearAllMocks();
  view = mount(() => MemberSupportAction({ action: 'removeCustomRole', accountId: 'a', userId: 'u', name: 'Asha' }));
  const button = find((el) => 'aria-label' in el.props)!;
  expect(button.className).toContain('min-h-11');
  (button.onClick as () => void)();
  await view.settle();
  (find((el) => el.props.id === 'removeCustomRole-reason')!.onChange as (e: unknown) => void)({ target: { value: 'The owner asked in writing' } });
  await view.settle();
});

it('sends one request for a double click', async () => {
  let answer!: (body: { changed: boolean }) => void;
  h.api.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
  submit();
  await view.settle();
  submit();
  expect(h.api).toHaveBeenCalledTimes(1);
  expect(h.api).toHaveBeenCalledWith('/api/platform/tenants/a/members/custom-role', { body: { userId: 'u', reason: 'The owner asked in writing' } });
  answer({ changed: true });
  await view.settle();
  expect(open()).toBe(false);
  expect(h.success).toHaveBeenCalledWith('done');
});

it('stays open with the reason and the message after a server error, and can be sent again', async () => {
  h.api.mockRejectedValueOnce(new Error('500')).mockResolvedValueOnce({ changed: false });
  submit();
  await view.settle();
  expect(open()).toBe(true);
  expect(find((el) => el.props.role === 'alert')!.children).toBe('It did not work');
  expect(find((el) => el.props.id === 'removeCustomRole-reason')!.value).toBe('The owner asked in writing');
  submit();
  await view.settle();
  expect(open()).toBe(false);
  expect(h.success).toHaveBeenCalledWith('none');
});
