import { expect, it } from 'vitest';

import { automationDoctorEnabled } from './flag';

it('is on only for the exact text "true"', () => {
  expect(automationDoctorEnabled({ AI_AUTOMATION_DOCTOR_ENABLED: 'true' })).toBe(true);
  for (const value of [undefined, '', 'TRUE', '1', 'yes', ' true', 'false']) expect(automationDoctorEnabled({ AI_AUTOMATION_DOCTOR_ENABLED: value })).toBe(false);
});
