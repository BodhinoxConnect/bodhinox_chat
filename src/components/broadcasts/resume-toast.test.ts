import { expect, it } from 'vitest';
import { numberLeftOut, quietHoursToast, resumeToast } from './resume-toast';

it('says the messages wait when it is quiet hours for everybody, else that sending started', () => {
  expect(resumeToast({ resuming: 3, remaining: 0, waits_for_quiet_hours: true })).toEqual(['toastResumeQuietHours', { count: 3 }]);
  expect(resumeToast({ resuming: 3, remaining: 0 })).toEqual(['toastResumeStarted', { count: 3 }]);
  expect(resumeToast({ resuming: 1000, remaining: 5 })).toEqual(['toastResumeStartedCapped', { count: 1000, remaining: 5 }]);
  expect(resumeToast({ resuming: 0, waits_for_quiet_hours: true })).toEqual(['toastResumeNothing']);
  expect(resumeToast({})).toEqual(['toastResumeNothing']);
});

it('gives the header button and the campaigns list the waiting text only when everybody is held', () => {
  expect(quietHoursToast({ resuming: 3, waits_for_quiet_hours: true })).toEqual(['toastResumeQuietHours', { count: 3 }]);
  expect(quietHoursToast({ resuming: 3 })).toBeNull();
  expect(quietHoursToast({ resuming: 0, waits_for_quiet_hours: true })).toBeNull();
});

it('says how many people of a number that cannot send are left out of a retry', () => {
  expect([numberLeftOut({ resuming: 2, number_not_working: 1 }), numberLeftOut({ resuming: 2 })]).toEqual([['retrySkipped', { count: 1 }], null]);
});
