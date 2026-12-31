'use client';

// The hand-off page's WhatsApp panel: Meta's Embedded Signup (signup-windows.ts), with the number's own two-step PIN when it
// has one. A PIN the server sets is shown here once, whatever happens next, and nowhere else.

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { onlyDigits, PIN_RE } from '@/lib/whatsapp/embedded-signup';
import { handoffFlow, type HandoffState } from './handoff-flow';
import { HandoffPanel, postHandoff, type HandoffShown } from './handoff-panel';
import { signupWindows } from './signup-windows';

export function WhatsAppHandoff({ code, workspace, requestedBy, csrf, appId, configId, coexistence }: HandoffShown & Parameters<typeof signupWindows>[0]) {
  const t = useTranslations('MobileHandoff');
  const [state, setState] = useState<HandoffState>({ step: 'ready' });
  const [pin, setPin] = useState('');
  const [newPin, setNewPin] = useState<string | null>(null);
  const [windows] = useState(() => signupWindows({ appId, configId, coexistence }));
  const [flow] = useState(() => handoffFlow({
    purpose: 'whatsapp_signup', code, csrf, login: windows.login, post: postHandoff, showPin: setNewPin,
    show: (next) => {
      // The PIN that was typed, or none, was refused.
      if (next.step === 'pin') setPin('');
      setState(next);
    },
  }));
  useEffect(() => windows.listen(), [windows]);

  const wrong = pin !== '' && !PIN_RE.test(pin), retry = state.step === 'pin';
  const problem = 'problem' in state ? state.problem : undefined;
  return (
    <>
      {newPin ? (
        <div role="status" className="flex flex-col gap-2">
          <p className="font-semibold">{t('whatsapp.newPin')}</p>
          <p className="font-mono text-3xl tracking-[0.4em]">{newPin}</p>
          <p className="text-muted-foreground text-sm">{t('whatsapp.newPinHelp')}</p>
        </div>
      ) : null}
      <HandoffPanel state={state} title={t('whatsapp.title')} body={t('whatsapp.body', { workspace })} requestedBy={requestedBy}
        action={retry ? t('whatsapp.finish') : t('continue')} disabled={wrong || (retry && pin === '')}
        onPress={() => void (retry ? flow.sendPin(pin) : flow.press(pin ? { pin } : undefined))}
        problem={!problem ? null : t.has(`whatsapp.errors.${problem}`) ? t(`whatsapp.errors.${problem}`) : t(`errors.${problem}`)}>
        <div className="flex w-full flex-col gap-2 text-start">
          <Label htmlFor="handoff-pin">{t('whatsapp.pinLabel')}</Label>
          <Input id="handoff-pin" type="password" inputMode="numeric" autoComplete="off" maxLength={6} value={pin} aria-invalid={wrong}
            aria-describedby="handoff-pin-help" onChange={(event) => setPin(onlyDigits(event.target.value))} />
          <p id="handoff-pin-help" className="text-muted-foreground text-sm">{t(wrong ? 'whatsapp.pinInvalid' : retry ? 'whatsapp.pinRetry' : 'whatsapp.pinHelp')}</p>
        </div>
      </HandoffPanel>
    </>
  );
}
