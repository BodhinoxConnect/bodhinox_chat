// Settings › WhatsApp: the "Connect WhatsApp" chooser hides Embedded Signup
// when this build has no Embedded Signup configuration and keeps the WhatsApp
// Business app choice information-only. There is no pasted-API-key choice.
import { describe, expect, it, vi } from 'vitest';

import { runWhatsAppChoice, whatsappChoices } from './whatsapp-connect-chooser';

describe('whatsappChoices', () => {
  it('hides Embedded Signup without its configuration', () => {
    expect(whatsappChoices(false)).toEqual(['businessApp']);
  });
  it('lists Embedded Signup first when configured', () => {
    expect(whatsappChoices(true)).toEqual(['signup', 'businessApp']);
  });
  it('never offers a manual API-details choice', () => {
    expect(whatsappChoices(true)).not.toContain('manual');
    expect(whatsappChoices(false)).not.toContain('manual');
  });
});

describe('runWhatsAppChoice', () => {
  it('a new number starts Embedded Signup and closes the chooser', () => {
    const actions = { startSignup: vi.fn() };
    expect(runWhatsAppChoice('signup', actions)).toBe(true);
    expect(actions.startSignup).toHaveBeenCalledOnce();
  });
  it('a WhatsApp Business app number does nothing and keeps the chooser open', () => {
    const actions = { startSignup: vi.fn() };
    expect(runWhatsAppChoice('businessApp', actions)).toBe(false);
    expect(actions.startSignup).not.toHaveBeenCalled();
  });
});
