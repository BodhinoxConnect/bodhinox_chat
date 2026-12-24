'use client';

/** Settings › Payment providers: Razorpay, PayU and WhatsApp Pay as a short list, each on its own page (app-list.tsx). */
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { CreditCard, MessageCircle } from 'lucide-react';

import { authFetch } from '@/lib/auth/client';
import { whatsappPayUiEnabled } from '@/lib/payments/whatsapp-pay/enabled';
import { AppList, useOpenApp, type SettingsApp } from './app-list';
import { useIntegrationHealth } from './integrations/health-card';
import { stateFor } from './integrations-section';
import { PaymentsCard } from './payments-card';
import { PayuCard, PAYU_ENDPOINT, type PayuStatus } from './payu-card';
import { SettingsPanelHead } from './settings-panel-head';
import { WhatsAppPayCard } from './whatsapp-pay-card';

export type PaymentApp = 'razorpay' | 'payu' | 'whatsapp-pay';

export function PaymentsSection({ onOpenApp }: { onOpenApp: (app: PaymentApp) => void }) {
  const t = useTranslations('Payments.settings');
  const app = useOpenApp();
  const page = (id: PaymentApp, title: string, card: ReactNode) => (
    <>
      <SettingsPanelHead title={title} />
      <div id={`integration-${id}`} tabIndex={-1} className="outline-none">{card}</div>
    </>
  );
  return (
    <div data-support-area="settings.payments">
      {app === 'razorpay' ? page(app, t('razorpay'), <PaymentsCard />)
        : app === 'payu' ? page(app, t('payu.title'), <PayuCard />)
          : app === 'whatsapp-pay' && whatsappPayUiEnabled() ? page(app, t('whatsappPay.title'), <WhatsAppPayCard />)
            : <PaymentList onOpen={onOpenApp} />}
    </div>
  );
}

function PaymentList({ onOpen }: { onOpen: (app: PaymentApp) => void }) {
  const t = useTranslations('Payments.settings');
  const tSettings = useTranslations('Settings');
  const tApps = useTranslations('SettingsRedesign.integrations.apps');
  const { rows } = useIntegrationHealth();
  // PayU is offered only while the server says it is on.
  const [payu, setPayu] = useState<PayuStatus | null>(null);
  useEffect(() => {
    let live = true;
    void authFetch(PAYU_ENDPOINT, { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: PayuStatus | { enabled: false } | null) => { if (live && data?.enabled) setPayu(data); })
      .catch(() => {});
    return () => { live = false; };
  }, []);

  const apps: SettingsApp<PaymentApp>[] = [
    { id: 'razorpay', name: t('razorpay'), text: tApps('razorpay.text'), icon: CreditCard, state: rows ? stateFor(rows, 'razorpay') : undefined },
    ...(payu ? [{ id: 'payu' as const, name: t('payu.title'), text: tApps('payu.text'), icon: CreditCard, state: payu.connected ? 'ok' as const : null }] : []),
    ...(whatsappPayUiEnabled() ? [{ id: 'whatsapp-pay' as const, name: t('whatsappPay.title'), text: tApps('whatsappPay.text'), icon: MessageCircle }] : []),
  ];
  return (
    <>
      <SettingsPanelHead title={tSettings('sections.payments')} />
      <AppList apps={apps} footer={tSettings('paymentsDescription')} onOpen={onOpen} />
    </>
  );
}
