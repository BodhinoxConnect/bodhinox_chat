import { useTranslations } from 'next-intl';

export function HandoffEnded() {
  const t = useTranslations('MobileHandoff');
  return (
    <div role="status" className="flex flex-col gap-2">
      <h1 className="text-xl font-semibold">{t('ended')}</h1>
      <p className="text-muted-foreground">{t('endedHelp')}</p>
    </div>
  );
}
