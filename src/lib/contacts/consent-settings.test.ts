import { describe, expect, it } from 'vitest';
import {
  DEFAULT_WHATSAPP_CONSENT_SETTINGS, parseResubscribeButtonId, parseWhatsAppConsentSettingsInput, resubscribeButtonId,
  WhatsAppConsentSettingsError, whatsappConsentSettingsEnabled,
} from './consent-settings';

const ID = '0a1b2c3d-0000-4000-8000-00000000000a';

describe('whatsappConsentSettingsEnabled', () => {
  it('is on only for exactly true', () => {
    expect(whatsappConsentSettingsEnabled({ WHATSAPP_CONSENT_SETTINGS_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', 'TRUE', '1', ' true', 'false'])
      expect(whatsappConsentSettingsEnabled({ WHATSAPP_CONSENT_SETTINGS_ENABLED: value })).toBe(false);
  });
});

describe('parseWhatsAppConsentSettingsInput', () => {
  it('normalises the words, trims the texts and defaults what is absent', () => {
    // S10b: the last two are left to the save, which keeps the stored values.
    expect(parseWhatsAppConsentSettingsInput({})).toEqual({ ...DEFAULT_WHATSAPP_CONSENT_SETTINGS, marketing_enabled: undefined, api_opt_out_enabled: undefined });
    expect(parseWhatsAppConsentSettingsInput({ marketing_enabled: false, api_opt_out_enabled: true })).toMatchObject({ marketing_enabled: false, api_opt_out_enabled: true });
    expect(parseWhatsAppConsentSettingsInput({
      opt_out_keywords: [' Basta ', 'BASTA', 'no   más', ''], opt_in_keywords: ['Volver'], opt_out_reply: ' Done. ', opt_in_reply: '  ',
      resubscribe_button: true, resubscribe_label: ' Come back ', all_channels: true,
    })).toEqual({
      opt_out_keywords: ['basta', 'no más'], opt_in_keywords: ['volver'], opt_out_reply: 'Done.', opt_in_reply: null,
      resubscribe_button: true, resubscribe_label: 'Come back', all_channels: true,
    });
  });

  it.each([
    [null, 'invalid_keywords'],
    [[], 'invalid_keywords'],
    [{ opt_out_keywords: 'basta' }, 'invalid_keywords'],
    [{ opt_out_keywords: Array.from({ length: 21 }, (_, i) => `word ${i}`) }, 'invalid_keywords'],
    [{ opt_in_keywords: ['x'.repeat(51)] }, 'invalid_keywords'],
    [{ opt_out_keywords: ['Si'], opt_in_keywords: ['si'] }, 'invalid_keywords'],
    // Reads as a built-in opt-out, which always wins, so it could never opt in.
    [{ opt_in_keywords: ['stop'] }, 'invalid_keywords'],
    [{ opt_in_keywords: ['opt-out!'] }, 'invalid_keywords'],
    // Opt-out wins, so START would opt the customer out again.
    [{ opt_out_keywords: ['Start'] }, 'invalid_keywords'],
    [{ opt_out_keywords: ['subscribe'] }, 'invalid_keywords'],
    [{ opt_out_reply: 'x'.repeat(1001) }, 'invalid_reply'],
    [{ opt_in_reply: 5 }, 'invalid_reply'],
    [{ opt_in_reply: 'a\u0000b' }, 'invalid_reply'],
    [{ opt_out_reply: 'Done.', resubscribe_button: true, resubscribe_label: 'x'.repeat(21) }, 'invalid_button'],
    [{ opt_out_reply: 'Done.', resubscribe_button: 'yes' }, 'invalid_button'],
    [{ all_channels: null }, 'invalid_button'],
    [{ marketing_enabled: null }, 'invalid_setting'],
    [{ api_opt_out_enabled: 'yes' }, 'invalid_setting'],
    [{ opt_out_reply: ' ', resubscribe_button: true }, 'invalid_button'],
  ])('refuses %j with %s', (body, code) => {
    let error: unknown;
    try { parseWhatsAppConsentSettingsInput(body); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(WhatsAppConsentSettingsError);
    expect((error as WhatsAppConsentSettingsError).code).toBe(code);
  });
});

describe('the Resubscribe button id', () => {
  it('round-trips the opt-out message id', () => {
    expect(parseResubscribeButtonId(resubscribeButtonId(ID))).toBe(ID);
    expect(parseResubscribeButtonId(`bnx_resub:${ID.toUpperCase()}`)).toBe(ID);
  });
  it.each([null, undefined, '', ID, 'bnx_resub:', `x bnx_resub:${ID}`, `bnx_resub:${ID} `, `bnx_resub:${ID}1`, `bnx_resub:${ID}\n`, `qr_${ID}`,
    `bnx_resub:${'0'.repeat(36)}`])('ignores %j', (id) => {
    expect(parseResubscribeButtonId(id)).toBeNull();
  });
});
