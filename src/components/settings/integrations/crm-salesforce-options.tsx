'use client';

// What an admin chooses before signing in to Salesforce (v2.1-f): where to sign in, and what a new person becomes there.
import { useState } from 'react';
import { useTranslations } from 'next-intl';

import { ChoiceList, ChoiceRow } from '@/components/ui/choice-list';

export interface SalesforceOptions { environment: 'production' | 'sandbox'; create_as: 'lead' | 'contact' }

/** The choices of a stored connection, or the defaults. */
export const salesforceOptionsOf = (stored?: Record<string, string>): SalesforceOptions => ({
  environment: stored?.environment === 'sandbox' ? 'sandbox' : 'production', create_as: stored?.create_as === 'contact' ? 'contact' : 'lead',
});

export function CrmSalesforceOptions({ initial, connected = false, onChange }: {
  initial: SalesforceOptions; connected?: boolean; onChange: (options: SalesforceOptions) => void;
}) {
  const t = useTranslations('Crm.salesforce');
  const [options, setOptions] = useState(initial);
  const choose = (change: Partial<SalesforceOptions>) => {
    const next = { ...options, ...change };
    setOptions(next);
    onChange(next);
  };
  return (
    <div className="mt-4 max-h-[50dvh] space-y-4 overflow-y-auto p-0.5 text-left">
      <div className="space-y-1.5">
        <p className="text-foreground text-sm font-medium">{t('where')}</p>
        <ChoiceList label={t('where')}>
          {(['production', 'sandbox'] as const).map((value) => (
            <ChoiceRow key={value} name="crm-sf-environment" value={value} checked={options.environment === value} label={t(value)} help={t(`${value}Text`)}
              onChoose={() => choose({ environment: value })} />
          ))}
        </ChoiceList>
      </div>
      <div className="space-y-1.5">
        <p className="text-foreground text-sm font-medium">{t('addAs')}</p>
        <ChoiceList label={t('addAs')}>
          <ChoiceRow name="crm-sf-create-as" value="lead" checked={options.create_as === 'lead'} label={t('leads')} onChoose={() => choose({ create_as: 'lead' })} />
          <ChoiceRow name="crm-sf-create-as" value="contact" checked={options.create_as === 'contact'} label={t('contacts')} help={t('contactsText')}
            onChoose={() => choose({ create_as: 'contact' })} />
        </ChoiceList>
      </div>
      {connected && (
        <div className="text-destructive space-y-1 text-xs">
          <p>{t('otherOrgWarning')}</p>
          <p>{t('fieldsClearWarning')}</p>
        </div>
      )}
      <p className="text-xs">{t('adminHint')}</p>
    </div>
  );
}
