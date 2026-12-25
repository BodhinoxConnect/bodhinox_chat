'use client';

import { useTranslations } from 'next-intl';

/** What Meta answered on a failed call (the "meta" field of /api/whatsapp/config). */
export type MetaErrorMeta = {
  code: number | null;
  subcode: number | null;
  fbtrace_id: string | null;
  step: string;
  field?: string | null;
  message?: string | null;
};

/**
 * Step + code + trace id in small muted text, so a user can quote them to Meta support (issue #505).
 * The step names are wire values from the route, shown verbatim.
 */
export function MetaErrorDetails({ meta }: { meta: MetaErrorMeta }) {
  const t = useTranslations('Settings.whatsapp');
  return (
    <div className="text-muted-foreground mt-2 space-y-0.5 text-xs leading-relaxed break-all">
      <p>
        {t('metaErrorStep')}: <code>{meta.step}</code>
        {meta.code !== null && meta.code !== undefined && (
          <>
            {' · '}
            {t('metaErrorCode')}:{' '}
            <code>
              {meta.code}
              {meta.subcode !== null && meta.subcode !== undefined
                ? `/${meta.subcode}`
                : ''}
            </code>
          </>
        )}
        {meta.fbtrace_id && (
          <>
            {' · '}
            {t('metaErrorTrace')}: <code>{meta.fbtrace_id}</code>
          </>
        )}
      </p>
      {meta.message && (
        <p>
          {t('metaErrorMessage')}: {meta.message}
        </p>
      )}
      <p>{t('metaErrorDetailsHint')}</p>
    </div>
  );
}
