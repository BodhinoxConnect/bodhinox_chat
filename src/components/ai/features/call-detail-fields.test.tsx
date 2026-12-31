// v3.4-b: "Read contact details from call transcripts": hidden while the switch is off, and at most ten fields.
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ fields: [] as { id: string; field_name: string }[], failed: false }));
vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original()));
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('@/components/contacts/contacts-client', () => ({ useCustomFields: () => ({ fields: h.fields, loading: false, failed: h.failed, reload: vi.fn() }) }));
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import en from '../../../../messages/en.json';
import { MAX_CALL_DETAIL_FIELDS } from '@/lib/ai/settings';
import { elements, find } from '@/test/drawn';
import { mount } from '@/test/hook-runner';
import { CallDetailFields } from './call-detail-fields';
import { CALL_DETAIL_FIELDS_MAX, visibleFeatures } from './features-view';

beforeEach(() => { h.failed = false; h.fields = Array.from({ length: 9 }, (_, i) => ({ id: `f${i}`, field_name: `Field ${i}` })); });
async function form(value: string[]) {
  const onSave = vi.fn(async () => true);
  const page = mount(() => CallDetailFields({ value, busy: false, onSave }));
  await page.settle();
  const boxes = () => elements(page.result()).filter((e) => e.name === 'Checkbox').map((e) => e.props as { checked: boolean; disabled: boolean; onCheckedChange: () => void });
  return { page, onSave, boxes, save: () => find(elements(page.result()), 'Button')!.props as { disabled: boolean; onClick: () => void } };
}

it('is offered only while the server says so, with a label for its use', () => {
  expect(visibleFeatures(true, true, true, false).map((f) => f.key)).not.toContain('callDetails');
  expect(visibleFeatures(false, false, false, true).map((f) => f.key)).toContain('callDetails');
  expect(en.AiStudio.usage.modes.call_details).toBeTruthy();
});

it('stops at the ten the server accepts', async () => {
  expect(CALL_DETAIL_FIELDS_MAX).toBe(MAX_CALL_DETAIL_FIELDS);
  const { page, boxes, save, onSave } = await form(['name', 'email', 'company', ...[0, 1, 2, 3, 4, 5].map((i) => `custom:f${i}`)]);
  expect(save().disabled).toBe(true);
  expect(boxes().some((b) => b.disabled)).toBe(false);
  boxes()[9].onCheckedChange();
  await page.settle();
  expect(boxes().map((b) => b.disabled)).toEqual([...Array(10).fill(false), true, true]);
  save().onClick();
  expect(onSave).toHaveBeenCalledWith(['name', 'email', 'company', ...[0, 1, 2, 3, 4, 5, 6].map((i) => `custom:f${i}`)]);
});

it('drops a deleted field, but never when the fields could not be loaded', async () => {
  const saved = ['name', 'custom:gone'];
  const known = await form(saved);
  known.save().onClick();
  expect(known.onSave).toHaveBeenCalledWith(['name']);
  h.failed = true; h.fields = [];
  const unknown = await form(saved);
  expect(unknown.save().disabled).toBe(true);
});
