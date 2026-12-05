// Settings › WhatsApp: the "Connect WhatsApp" chooser hides Embedded Signup
// when this build has no Embedded Signup configuration, keeps the WhatsApp
// Business app choice information-only, and sends API details to the existing
// "Add number manually" form.
import { describe, expect, it, vi } from 'vitest';

import { runWhatsAppChoice, whatsappChoices } from './whatsapp-connect-chooser';

describe('whatsappChoices', () => {
  it('hides Embedded Signup without its configuration', () => {
    expect(whatsappChoices(false)).toEqual(['businessApp', 'manual']);
  });
  it('lists Embedded Signup first when configured', () => {
    expect(whatsappChoices(true)).toEqual(['signup', 'businessApp', 'manual']);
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
