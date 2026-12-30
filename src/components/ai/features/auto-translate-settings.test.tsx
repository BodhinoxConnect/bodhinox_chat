// v3.4-c: "Translate every incoming message" under Translation: the switch, the estimate, the daily number and why it is paused.
import { expect, it, vi } from 'vitest';

vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original()));
vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) => (values ? `${key} ${JSON.stringify(values)}` : key),
  useFormatter: () => ({ number: (n: number) => n.toLocaleString('en') }),
}));
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import type { AutoTranslateOverview } from '@/lib/ai/auto-translate';
import { elements, find, text } from '@/test/drawn';
import { mount } from '@/test/hook-runner';
import { AutoTranslateSettings } from './auto-translate-settings';
import { parseDailyLimit } from './features-view';

const overview: AutoTranslateOverview = { estimate: { messages: 1200, credits: 300 }, used_today: 12, paused: null };
function panel(over: Partial<Parameters<typeof AutoTranslateSettings>[0]> = {}) {
  const onSave = vi.fn(async () => true);
  const page = mount(() => AutoTranslateSettings({ overview, translationOn: true, on: false, dailyLimit: 500, busy: false, onSave, ...over }));
  const drawn = () => elements(page.result());
  return { onSave, page, drawn, words: () => text(page.result()), toggle: () => find(drawn(), 'Switch')!.props as { checked: boolean; disabled: boolean; onCheckedChange: (v: boolean) => void },
    async type(value: string) {
      (find(drawn(), 'Input')!.props as { onChange: (e: unknown) => void }).onChange({ target: { value } });
      await page.settle();
    },
    async submit() {
      (find(drawn(), 'form')!.props as { onSubmit: (e: unknown) => void }).onSubmit({ preventDefault() {} });
      await page.settle();
    } };
}

it('waits for Translation, and says so', () => {
  const off = panel({ translationOn: false, on: true });
  expect(off.toggle()).toMatchObject({ checked: false, disabled: true });
  expect(off.words()).toContain('autoTranslate.needsTranslation');
  expect(find(off.drawn(), 'form')).toBeUndefined();
  const on = panel();
  expect(on.toggle().disabled).toBe(false);
  expect(on.words()).not.toContain('autoTranslate.needsTranslation');
  on.toggle().onCheckedChange(true);
  expect(on.onSave).toHaveBeenCalledWith({ auto_translate_enabled: true }, expect.stringContaining('features.turnedOn'));
});

it('names the cost, or that the own key pays', () => {
  expect(panel().words()).toContain('autoTranslate.estimate {"messages":"1,200","credits":"300"}');
  const own = panel({ overview: { ...overview, estimate: { messages: 1200, credits: 0 } } }).words();
  expect(own).toContain('autoTranslate.ownKey');
  expect(own).not.toContain('autoTranslate.estimate');
  expect(panel({ overview: { ...overview, estimate: { messages: 0, credits: 0 } } }).words()).toContain('autoTranslate.estimate');
});

it('says what is used today and why it is paused', () => {
  expect(panel().words()).toContain('autoTranslate.usedToday {"count":"12"}');
  expect(panel().words()).not.toContain('autoTranslate.paused');
  for (const paused of ['credits', 'tokens', 'daily'] as const) expect(panel({ overview: { ...overview, paused } }).words()).toContain(`autoTranslate.paused.${paused}`);
});

it('saves only a number from 1 to 10,000', async () => {
  const p = panel();
  expect(find(p.drawn(), 'Button')).toBeUndefined();
  await p.type('0');
  await p.submit();
  expect(p.onSave).not.toHaveBeenCalled();
  expect(p.words()).toContain('autoTranslate.limitError');
  await p.type('1,000');
  expect(p.words()).not.toContain('autoTranslate.limitError');
  await p.submit();
  expect(p.onSave).toHaveBeenCalledWith({ auto_translate_daily_limit: 1000 }, 'autoTranslate.limitSaved');
  expect(['1', '10000', ' 10 000 '].map(parseDailyLimit)).toEqual([1, 10_000, 10_000]);
  expect(['', '0', '10001', '1.5', '-3', 'abc', '123456'].map(parseDailyLimit)).toEqual(Array(7).fill(null));
});
