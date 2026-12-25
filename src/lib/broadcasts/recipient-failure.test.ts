import { expect, it } from 'vitest';
import { UNCERTAIN_SEND_MESSAGE } from '@/lib/whatsapp/send-refusal-codes';
import { recipientFailure } from './recipient-failure';

it('explains a failed recipient from the catalogue, and keeps stored text without a code', () => {
  expect(recipientFailure({ status: 'failed', error_code: 131026, error_message: 'x' })).toMatchObject({ reason: { id: 'cannot_receive' }, code: 131026 });
  expect(recipientFailure({ status: 'failed', error_code: 999999, error_message: 'Meta says why' })).toMatchObject({ reason: { id: 'unlisted_code' }, code: 999999, metaText: 'Meta says why' });
  for (const error_code of [null, 130429])
    expect(recipientFailure({ status: 'failed', error_code, error_message: UNCERTAIN_SEND_MESSAGE })).toMatchObject({ reason: { id: 'outcome_unclear' }, code: null, metaText: null });
  expect(recipientFailure({ status: 'failed', error_code: null, error_message: 'Opted out' })).toEqual({ text: 'Opted out' });
  expect(recipientFailure({ status: 'failed' })).toBeNull();
  expect(recipientFailure({ status: 'pending', error_code: 131026, error_message: 'Waiting' })).toEqual({ text: 'Waiting' });
  expect(recipientFailure({ status: 'sent' })).toBeNull();
});

it("shows no number for Bodhinox's own skips, and keeps the stored detail (v3.1-a)", () => {
  expect(recipientFailure({ status: 'failed', error_code: -4702, error_message: 'The link did not open' }))
    .toMatchObject({ reason: { id: 'campaign_media_link' }, code: null, metaText: 'The link did not open' });
});
