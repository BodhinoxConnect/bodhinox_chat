import { expect, it } from 'vitest';
import { shopSmsCodeLimits } from './config';

it('codes of a shop: 500 a day unless set, never more than the workspace sends, a fifth of it an hour but at least ten', () => {
  expect(shopSmsCodeLimits(1000, {})).toEqual({ day: 500, hour: 100 });
  expect(shopSmsCodeLimits(100_000, { SHOP_SMS_CODE_DAILY_LIMIT: '2000' })).toEqual({ day: 2000, hour: 400 });
  expect(shopSmsCodeLimits(1000, { SHOP_SMS_CODE_DAILY_LIMIT: '2000' })).toEqual({ day: 1000, hour: 200 });
  expect(shopSmsCodeLimits(20, {})).toEqual({ day: 20, hour: 10 });
  expect(shopSmsCodeLimits(5, {})).toEqual({ day: 5, hour: 5 });
  for (const value of ['', '0', '-5', '1.5', 'lots', '1e9']) expect(shopSmsCodeLimits(1000, { SHOP_SMS_CODE_DAILY_LIMIT: value }).day, value).toBe(500);
});
