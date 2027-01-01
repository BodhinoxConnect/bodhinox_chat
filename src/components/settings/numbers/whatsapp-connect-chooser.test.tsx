// Settings › WhatsApp: the "Connect WhatsApp" chooser hides Embedded Signup
// when this build has no Embedded Signup configuration, keeps the WhatsApp
// Business app choice information-only, and sends API details to the existing
// "Add number manually" form. Once Embedded Signup is configured, API details
// are only an "Advanced" option for owners and platform admins.
import { describe, expect, it, vi } from 'vitest';

import { runWhatsAppChoice, whatsappChoices } from './whatsapp-connect-chooser';

describe('whatsappChoices', () => {
  it('keeps API details as a normal choice without Embedded Signup', () => {
    expect(whatsappChoices(false)).toEqual({ choices: ['businessApp', 'manual'], advanced: false });
    expect(whatsappChoices(false, true)).toEqual({ choices: ['businessApp', 'manual'], advanced: false });
  });
  it('shows only Connect with Facebook to normal workspace admins when configured', () => {
    expect(whatsappChoices(true)).toEqual({ choices: ['signup', 'businessApp'], advanced: false });
    expect(whatsappChoices(true, false).choices).not.toContain('manual');
  });
  it('offers API details behind Advanced to owners and platform admins when configured', () => {
    expect(whatsappChoices(true, true)).toEqual({ choices: ['signup', 'businessApp'], advanced: true });
  });
  it('offers the guide for a number with another provider only when switched on and Embedded Signup is configured', () => {
    expect(whatsappChoices(true, true, true)).toEqual({ choices: ['signup', 'provider', 'businessApp'], advanced: true });
    expect(whatsappChoices(false, true, true).choices).not.toContain('provider');
  });
});

describe('runWhatsAppChoice', () => {
  it('API details call the manual handler and close the chooser', () => {
    const actions = { startSignup: vi.fn(), addManually: vi.fn() };
    expect(runWhatsAppChoice('manual', actions)).toBe(true);
    expect(actions.addManually).toHaveBeenCalledOnce();
    expect(actions.startSignup).not.toHaveBeenCalled();
  });
  it('a new number starts Embedded Signup', () => {
    const actions = { startSignup: vi.fn(), addManually: vi.fn() };
    expect(runWhatsAppChoice('signup', actions)).toBe(true);
    expect(actions.startSignup).toHaveBeenCalledOnce();
    expect(actions.addManually).not.toHaveBeenCalled();
  });
  it('a WhatsApp Business app number does nothing and keeps the chooser open', () => {
    const actions = { startSignup: vi.fn(), addManually: vi.fn() };
    expect(runWhatsAppChoice('businessApp', actions)).toBe(false);
    expect(actions.startSignup).not.toHaveBeenCalled();
    expect(actions.addManually).not.toHaveBeenCalled();
  });
});
