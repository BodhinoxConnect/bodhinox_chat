'use client';

// The hand-off page's panel for a service with a sign-in page of its own: what must be known before it, then the browser
// goes there. The service sends it back to our callback, which ends on /m/handoff/done.

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { CrmSalesforceOptions } from '@/components/settings/integrations/crm-salesforce-options';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import type { SalesforceOptions } from '@/lib/integrations/crm/salesforce/choices';
import { handoffFlow, type HandoffState } from './handoff-flow';
import { HandoffPanel, postHandoff, type HandoffShown } from './handoff-panel';

export function IntegrationHandoff({ code, workspace, requestedBy, csrf, name, askShop, salesforce }: HandoffShown & {
  /** The service's own name. */
  name: string;
  askShop: boolean;
  /** Salesforce only: the choices to start from. */
  salesforce: { initial: SalesforceOptions; connected: boolean } | null;
}) {
  const t = useTranslations('MobileHandoff');
  const [state, setState] = useState<HandoffState>({ step: 'ready' });
  const [shop, setShop] = useState('');
  const [options, setOptions] = useState(salesforce?.initial);
  const [flow] = useState(() => handoffFlow({ purpose: 'integration', code, csrf, show: setState, post: postHandoff, leave: (url) => window.location.assign(url) }));

  // "Back" from the service may show this page as it was left, with a button that is busy for ever: ask the server again.
  useEffect(() => {
    const shown = (event: PageTransitionEvent) => { if (event.persisted) window.location.reload(); };
    window.addEventListener('pageshow', shown);
    return () => window.removeEventListener('pageshow', shown);
  }, []);

  const problem = 'problem' in state ? state.problem : undefined;
  return (
    <HandoffPanel state={state} title={t('integration.title', { provider: name })} body={t('integration.body', { provider: name, workspace })} requestedBy={requestedBy}
      action={t('integration.continue', { provider: name })} disabled={askShop && !shop.trim()}
      onPress={() => void flow.press(askShop ? { shop: shop.trim() } : { ...options })}
      problem={!problem ? null : t.has(`integration.errors.${problem}`) ? t(`integration.errors.${problem}`) : t(`errors.${problem}`)}>
      {askShop ? (
        <div className="flex w-full flex-col gap-2 text-start">
          <Label htmlFor="handoff-shop">{t('integration.shopLabel')}</Label>
          <Input id="handoff-shop" inputMode="url" autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="off" maxLength={300} value={shop}
            aria-invalid={problem === 'invalidShop'} aria-describedby="handoff-shop-help" onChange={(event) => setShop(event.target.value)} />
          <p id="handoff-shop-help" className="text-muted-foreground text-sm">{t('integration.shopHelp')}</p>
        </div>
      ) : null}
      {salesforce ? <div className="w-full"><CrmSalesforceOptions {...salesforce} onChange={setOptions} /></div> : null}
    </HandoffPanel>
  );
}
