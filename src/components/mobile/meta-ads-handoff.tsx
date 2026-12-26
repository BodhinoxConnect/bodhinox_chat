'use client';

// The hand-off page's Meta ads panel: one button. The press spends the address's code and opens Facebook's sign-in; its
// token goes to our server, which connects the workspace the app asked for (meta-ads-flow.ts). Nothing is handed back
// through the browser: the app reads the result from the server.

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { loadMetaSdk, metaAdsLogin } from '@/lib/meta-ads/login-popup';
import { HANDOFF_COMPLETE_PATH } from '@/lib/mobile/config';
import { HandoffEnded } from './handoff-ended';
import { metaAdsFlow, type HandoffState } from './meta-ads-flow';

export function MetaAdsHandoff({ code, workspace, requestedBy, csrf, appId, loginConfigId }: {
  code: string; workspace: string;
  /** Already masked: this reaches the browser. */
  requestedBy: string;
  csrf: string | null; appId: string; loginConfigId: string;
}) {
  const t = useTranslations('MobileHandoff');
  const [state, setState] = useState<HandoffState>({ step: 'ready' });
  const [connect] = useState(() => metaAdsFlow({
    code, csrf, show: setState,
    login: () => metaAdsLogin(appId, loginConfigId),
    post: (body, held) => fetch(HANDOFF_COMPLETE_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(held ? { 'x-csrf-token': held } : {}) },
      body: JSON.stringify(body),
    }),
  }));

  // Loaded early, so the press opens Facebook's window at once and the browser does not block it.
  useEffect(() => { loadMetaSdk(appId).catch(() => undefined); }, [appId]);

  if (state.step === 'ended') return <HandoffEnded />;
  if (state.step === 'done') return <p role="status" className="text-lg font-semibold">{t('done')}</p>;
  const problem = state.step === 'ready' ? state.problem : undefined;
  return (
    <>
      <h1 className="text-xl font-semibold">{t('title')}</h1>
      <p>{t('body', { workspace })}</p>
      <p className="font-medium break-words">{t('requestedBy', { email: requestedBy })}</p>
      <p className="text-muted-foreground text-sm">{t('safety')}</p>
      {/* Stays usable while Facebook's window is open: a blocked window is opened again by the next press. */}
      <Button size="lg" className="w-full" onClick={() => void connect()} disabled={state.step === 'opening' || state.step === 'connecting'}>
        {state.step === 'connecting' ? t('connecting') : t('continue')}
      </Button>
      <p role="status" className="text-sm">{state.step === 'waiting' ? t('waiting') : null}</p>
      {problem ? <p role="alert" className="text-destructive text-sm">{t(`errors.${problem}`)}</p> : null}
    </>
  );
}
