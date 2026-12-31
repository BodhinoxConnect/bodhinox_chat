'use client';

/**
 * Settings > WhatsApp: one "Connect WhatsApp" button that asks which number
 * the admin wants to use. A number not on WhatsApp yet starts Meta's
 * Embedded Signup (the existing EmbeddedSignupButton, hidden unless its two
 * build variables are set); a WhatsApp Business app number starts the same popup
 * on its WhatsApp Business app path when coexistence is on
 * (NEXT_PUBLIC_WHATSAPP_COEXISTENCE_ENABLED and Embedded Signup configured), and
 * is information only otherwise; API details open the existing "Add number
 * manually" form. Once Embedded Signup is configured, API details are only
 * offered to workspace owners and platform admins, behind a small "Advanced"
 * disclosure. Nothing here talks to a server.
 * With `moveGuide` (NUMBER_MOVE_GUIDE_ENABLED) and Embedded Signup configured, "My number
 * is with another provider" shows what to do first in the same dialog, on two pages so that it never
 * scrolls on a small phone, then starts the same Embedded Signup. Its statements follow Meta's "Updates
 * to WhatsApp Business accounts", "Embedded Signup Flow Errors", "Business phone numbers" and
 * "Conversation Routing" (read 1 January 2027).
 */

import { useRef, useState } from 'react';
import { ChevronLeft } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { GroupedList, GroupedListRow } from '@/components/ui/grouped-list';
import { coexistencePublicEnabled, embeddedSignupPublicConfig } from '@/lib/whatsapp/embedded-signup';
import { EmbeddedSignupButton, type EmbeddedSignupConnected } from './embedded-signup-button';

export type WhatsAppChoice = 'signup' | 'provider' | 'businessApp' | 'manual';

/**
 * The choices to show, in order. With Embedded Signup configured on this build,
 * Connect with Facebook is the path and API details move to `advanced` (shown
 * only to callers allowed to paste a token); without it, API details stay a
 * normal choice as before.
 */
export function whatsappChoices(signupConfigured: boolean, manualAllowed = false, moveGuide = false): { choices: WhatsAppChoice[]; advanced: boolean } {
  return signupConfigured
    ? { choices: moveGuide ? ['signup', 'provider', 'businessApp'] : ['signup', 'businessApp'], advanced: manualAllowed }
    : { choices: ['businessApp', 'manual'], advanced: false };
}

/** Runs a choice ('provider' only opens the guide, in the component). Returns true when the chooser should close (the information-only choice keeps it open). */
export function runWhatsAppChoice(
  choice: Exclude<WhatsAppChoice, 'provider'>,
  actions: { startSignup: () => void; addManually: () => void; startBizApp?: (() => void) | null }
): boolean {
  if (choice === 'signup') actions.startSignup();
  else if (choice === 'manual') actions.addManually();
  else if (actions.startBizApp) {
    actions.startBizApp();
    return true;
  }
  return choice !== 'businessApp';
}

export function WhatsAppConnectChooser({ onConnected, onPin, onAddManually, manualAllowed = false, moveGuide = false, label }: {
  onConnected: (number: EmbeddedSignupConnected) => void;
  onPin: (pin: string) => void;
  onAddManually: () => void;
  /** The caller may connect with an access token (owners and platform admins; GET /api/whatsapp/numbers). */
  manualAllowed?: boolean;
  /** Offer the guide for a number with another provider (GET /api/whatsapp/numbers). */
  moveGuide?: boolean;
  /** The button text; "Add number" once a number is connected (the dialog keeps its own title). */
  label?: string;
}) {
  const t = useTranslations('whatsappNumbers.chooser');
  const tSignup = useTranslations('Settings.embeddedSignup');
  const [open, setOpen] = useState(false);
  /** The page of the guide that is open; 0: the choices. */
  const [guide, setGuide] = useState<0 | 1 | 2>(0);
  // Embedded Signup lives outside the dialog, so its popup answer and the PIN shown once survive the dialog closing.
  const startSignup = useRef<(() => void) | null>(null);
  const startBizApp = useRef<(() => void) | null>(null);
  const signupConfigured = embeddedSignupPublicConfig() !== null;
  const { choices, advanced } = whatsappChoices(signupConfigured, manualAllowed, moveGuide);
  // Coexistence on and Embedded Signup configured: a WhatsApp Business app number can be connected.
  const bizApp = signupConfigured && coexistencePublicEnabled();
  const choose = (choice: WhatsAppChoice) => {
    if (choice === 'provider') return setGuide(1);
    const close = runWhatsAppChoice(choice, {
      startSignup: () => startSignup.current?.(),
      addManually: onAddManually,
      startBizApp: bizApp ? () => startBizApp.current?.() : null,
    });
    if (close) setOpen(false);
  };

  return (
    <>
      <Button type="button" className="min-h-11 sm:min-h-9" onClick={() => { setGuide(0); setOpen(true); }}>{label ?? t('title')}</Button>
      <EmbeddedSignupButton canEdit onConnected={onConnected} onPin={onPin} openRef={startSignup} openBizAppRef={startBizApp} />
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="bg-popover text-popover-foreground sm:max-w-md">
          {guide ? <>
            <DialogHeader>
              <DialogTitle>{t('provider.title')}</DialogTitle>
              <DialogDescription>{t(guide === 1 ? 'provider.stays' : 'provider.both')}</DialogDescription>
            </DialogHeader>
            <ol start={guide === 1 ? 1 : 3} className="list-decimal space-y-2 ps-5 text-sm">
              {(guide === 1 ? ['access', 'twoStep'] as const : ['routing', 'release', 'leaves'] as const).map((step) => <li key={step}>{t(`provider.${step}`)}</li>)}
            </ol>
            <DialogFooter className="flex-row justify-end">
              <Button type="button" variant="outline" size="icon" className="max-sm:size-11" aria-label={t('provider.back')} onClick={() => setGuide(guide === 1 ? 0 : 1)}><ChevronLeft aria-hidden /></Button>
              <Button key={guide} type="button" autoFocus className="min-w-0 max-sm:h-auto max-sm:min-h-11 max-sm:flex-1 max-sm:whitespace-normal"
                onClick={() => (guide === 1 ? setGuide(2) : choose('signup'))}>{guide === 1 ? t('provider.next') : tSignup('continue')}</Button>
            </DialogFooter>
          </> : <>
          <DialogHeader>
            <DialogTitle>{t('title')}</DialogTitle>
            <DialogDescription>{t('description')}</DialogDescription>
          </DialogHeader>
          <GroupedList>
            {choices.map((choice) => (
              <GroupedListRow
                key={choice}
                title={t(`${choice}.title`)}
                subtitle={choice === 'businessApp' && bizApp ? t('businessApp.helpEnabled') : t(`${choice}.help`)}
                onClick={choice === 'businessApp' && !bizApp ? undefined : () => choose(choice)}
                chevron={choice !== 'businessApp' || bizApp}
                className={choice === 'businessApp' && !bizApp ? '[&_.truncate]:whitespace-normal text-muted-foreground' : '[&_.truncate]:whitespace-normal'}
              />
            ))}
          </GroupedList>
          {advanced && (
            <details className="text-sm" data-testid="whatsapp-connect-advanced">
              <summary className="w-fit cursor-pointer rounded-md text-xs font-medium text-muted-foreground transition-colors duration-150 hover:text-foreground">
                {t('advanced.summary')}
              </summary>
              <div className="mt-2 space-y-2">
                <p className="text-xs text-muted-foreground">{t('advanced.help')}</p>
                <Button type="button" variant="outline" size="sm" onClick={() => choose('manual')}>{t('advanced.action')}</Button>
              </div>
            </details>
          )}
          </>}
        </DialogContent>
      </Dialog>
    </>
  );
}
