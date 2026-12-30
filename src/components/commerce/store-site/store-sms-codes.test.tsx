// v2.3-c: buyers' codes by SMS in the shop's ordering dialog.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import en from '../../../../messages/en.json';
import type { ShopSiteView } from '@/lib/commerce/shop-site';

// The dialog's window draws in a portal, which a server render leaves out.
vi.mock('@/components/ui/dialog', () => {
  const Part = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return { Dialog: Part, DialogContent: Part, DialogDescription: Part, DialogFooter: Part, DialogHeader: Part, DialogTitle: Part };
});
import { OrderingDialog, smsCodesStopped } from './store-dialogs';

const t = en.Commerce.storeSite;
const template = { id: 't1', name: 'Order code', header: 'BDHNOX' };
const view = (site: object = {}, over: object = {}) => ({
  site: { saved: true, handle: 'demo', published: true, whatsappConfigId: null, whatsappPhone: null, otpTemplateId: null, version: 1, url: 'https://x/s/demo', ...site },
  checklist: [], numbers: [], otpTemplates: [], limits: [], ...over,
}) as unknown as ShopSiteView;
const draw = (v: ShopSiteView, canEdit = true) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}><OrderingDialog view={v} canEdit={canEdit} onSave={async () => true} onClose={() => {}} /></NextIntlClientProvider>);
const trigger = (html: string) => html.match(/<button[^>]*id="shop-sms-template"[^>]*>/)![0];

describe('codes by SMS in the ordering dialog', () => {
  it('does not show without the switch', () => {
    const html = draw(view());
    expect(html).not.toContain('SMS');
    expect(html).toContain(t.orderingHint);
    expect(html).toContain(t.otpNoneHint);
  });
  it('offers the templates, and says that codes never fall back to WhatsApp', () => {
    const html = draw(view({ otpSmsTemplateId: null }, { otpSmsTemplates: [template] }));
    expect(html).toContain(`for="shop-sms-template"`);
    expect(html).toContain(t.smsHint);
    expect(html).toContain(t.noSms);
    expect(trigger(html)).toContain('aria-describedby="shop-sms-hint"');
    const chosen = draw(view({ otpSmsTemplateId: 't1' }, { otpSmsTemplates: [template] }));
    expect(chosen).toContain('Order code (BDHNOX)');
    expect(chosen).toContain(t.otpUnusedHint);
    expect(chosen).toContain(t.noNumberSms);
    expect(chosen).not.toContain('role="alert"');
  });
  it('warns when the chosen template cannot send any more', () => {
    const v = view({ otpSmsTemplateId: 'gone' }, { otpSmsTemplates: [template] });
    expect([smsCodesStopped(v), smsCodesStopped(view({ otpSmsTemplateId: 't1' }, { otpSmsTemplates: [template] })), smsCodesStopped(view())]).toEqual([true, false, false]);
    const html = draw(v);
    expect(html).toContain(t.smsTemplateGone);
    expect(html).toMatch(/id="shop-sms-stopped" role="alert"/);
    expect(html).toContain('href="/settings?tab=sms"');
    expect(trigger(html)).toContain('aria-invalid="true"');
  });
  it('explains an empty list, with the way to the SMS settings for those who may change them', () => {
    const v = view({ otpSmsTemplateId: null }, { otpSmsTemplates: [] });
    expect(draw(v)).toContain(t.smsNoneHint);
    expect(draw(v)).toContain('/settings?tab=sms');
    expect(draw(v, false)).not.toContain('/settings?tab=sms');
  });
});
