'use client';

// The hand-off page's Meta ads panel: Facebook's sign-in gives a token.

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { loadMetaSdk, metaAdsLogin } from '@/lib/meta-ads/login-popup';
import { handoffFlow, type HandoffState } from './handoff-flow';
import { HandoffPanel, postHandoff, type HandoffShown } from './handoff-panel';

export function MetaAdsHandoff({ code, workspace, requestedBy, csrf, appId, loginConfigId }: HandoffShown & { appId: string; loginConfigId: string }) {
  const t = useTranslations('MobileHandoff');
  const [state, setState] = useState<HandoffState>({ step: 'ready' });
  const [flow] = useState(() => handoffFlow({
    purpose: 'meta_ads', code, csrf, show: setState, post: postHandoff,
    login: async () => {
      const accessToken = await metaAdsLogin(appId, loginConfigId);
      return accessToken ? { accessToken } : 'cancelled';
    },
  }));

  // Loaded early, so the press opens Facebook's window at once and the browser does not block it.
  useEffect(() => { loadMetaSdk(appId).catch(() => undefined); }, [appId]);

  return <HandoffPanel state={state} title={t('title')} body={t('body', { workspace })} requestedBy={requestedBy} action={t('continue')}
    problem={'problem' in state && state.problem ? t(`errors.${state.problem}`) : null} onPress={() => void flow.press()} />;
}
