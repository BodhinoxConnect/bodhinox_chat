'use client';

import type { ReactNode } from 'react';
import { useTranslations } from 'next-intl';

const REASONS: Record<string, string> = {
  invalid_key: 'invalid_key',
  access_denied: 'invalid_key',
  quota_exceeded: 'quota_exceeded',
  unsupported_model: 'unsupported_model',
  invalid_base_url: 'invalid_base_url',
  blocked_url: 'invalid_base_url',
  rate_limited: 'rate_limited',
};

/** v1.3-c: the workspace's own AI key keeps failing; what to do, and the Test button. */
export function AiKeyAlert({ code, action }: { code: string; action: ReactNode }) {
  const t = useTranslations('Settings.aiConfig.keyAlert');
  return (
    <div role="status" data-testid="ai-key-alert"
      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm">
      <div className="min-w-0 flex-[1_1_14rem]">
        <p className="font-semibold text-amber-800 dark:text-amber-200">{t('title')}</p>
        <p>{t(`reasons.${REASONS[code] ?? 'unreachable'}`)}</p>
      </div>
      {action}
    </div>
  );
}
