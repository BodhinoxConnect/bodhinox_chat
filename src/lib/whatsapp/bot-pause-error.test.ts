import { describe, expect, it } from 'vitest';
import { BotRepliesPausedError, ConsentSuppressedError, isConsentSuppressed, MarketingOffError, suppressedReason } from './bot-pause-error';

describe('the reason stored for a refusal before Meta', () => {
  it('tells marketing messages being off from an opt-out, in the caller\'s own word', () => {
    expect(suppressedReason(new MarketingOffError(), 'opted_out')).toBe('marketing_off');
    expect(suppressedReason(new ConsentSuppressedError(), 'opted_out')).toBe('opted_out');
    expect(suppressedReason(new ConsentSuppressedError(), 'contact_opted_out')).toBe('contact_opted_out');
  });

  it('still ends every sender quietly: both are refusals before Meta, a paused bot is not', () => {
    for (const error of [new MarketingOffError(), new ConsentSuppressedError()]) expect(isConsentSuppressed(error)).toBe(true);
    expect(isConsentSuppressed(new BotRepliesPausedError())).toBe(false);
    expect(new MarketingOffError('Sync this template first').message).toBe('Sync this template first');
  });
});
