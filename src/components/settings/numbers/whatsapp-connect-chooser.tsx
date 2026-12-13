'use client';

/**
 * Settings > WhatsApp: one "Connect WhatsApp" button that asks which number
 * the admin wants to use. A number not on WhatsApp yet starts Meta's
 * Embedded Signup (the existing EmbeddedSignupButton, hidden unless its two
 * build variables are set); a WhatsApp Business app number starts the same popup
 * on its WhatsApp Business app path when coexistence is on
 * (NEXT_PUBLIC_WHATSAPP_COEXISTENCE_ENABLED and Embedded Signup configured), and
 * is information only otherwise; API details open the existing "Add number
 * manually" form. Nothing here talks to a server.
 */

import { useRef, useState } from 'react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { GroupedList, GroupedListRow } from '@/components/ui/grouped-list';
import { coexistencePublicEnabled, embeddedSignupPublicConfig } from '@/lib/whatsapp/embedded-signup';
import { EmbeddedSignupButton, type EmbeddedSignupConnected } from './embedded-signup-button';

export type WhatsAppChoice = 'signup' | 'businessApp' | 'manual';

/** The choices to show, in order; Embedded Signup only when it is configured on this build. */
export function whatsappChoices(signupConfigured: boolean): WhatsAppChoice[] {
  return signupConfigured ? ['signup', 'businessApp', 'manual'] : ['businessApp', 'manual'];
}

/** Runs a choice. Returns true when the chooser should close (the information-only choice keeps it open). */
export function runWhatsAppChoice(
  choice: WhatsAppChoice,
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

export function WhatsAppConnectChooser({ onConnected, onAddManually }: {
  onConnected: (number: EmbeddedSignupConnected) => void;
  onAddManually: () => void;
}) {
  const t = useTranslations('whatsappNumbers.chooser');
  const [open, setOpen] = useState(false);
  // Embedded Signup lives outside the dialog, so its popup answer and the PIN shown once survive the dialog closing.
  const startSignup = useRef<(() => void) | null>(null);
  const startBizApp = useRef<(() => void) | null>(null);
  const signupConfigured = embeddedSignupPublicConfig() !== null;
  const choices = whatsappChoices(signupConfigured);
  // Coexistence on and Embedded Signup configured: a WhatsApp Business app number can be connected.
  const bizApp = signupConfigured && coexistencePublicEnabled();
  const choose = (choice: WhatsAppChoice) => {
    const close = runWhatsAppChoice(choice, {
      startSignup: () => startSignup.current?.(),
      addManually: onAddManually,
      startBizApp: bizApp ? () => startBizApp.current?.() : null,
    });
    if (close) setOpen(false);
  };

  return (
    <>
      <Button type="button" className="min-h-11 sm:min-h-9" onClick={() => setOpen(true)}>{t('title')}</Button>
      <EmbeddedSignupButton canEdit onConnected={onConnected} openRef={startSignup} openBizAppRef={startBizApp} />
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="bg-popover text-popover-foreground sm:max-w-md">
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
        </DialogContent>
      </Dialog>
    </>
  );
}
