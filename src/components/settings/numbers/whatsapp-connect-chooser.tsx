'use client';

/**
 * Settings > WhatsApp: one "Connect WhatsApp" button that asks which number
 * the admin wants to use. A number not on WhatsApp yet starts Meta's
 * Embedded Signup (the existing EmbeddedSignupButton, hidden unless its two
 * build variables are set); a WhatsApp Business app number is not supported
 * yet (information only). There is no pasted-API-key route: numbers are
 * connected through Embedded Signup only. Nothing here talks to a server.
 */

import { useRef, useState } from 'react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { GroupedList, GroupedListRow } from '@/components/ui/grouped-list';
import { embeddedSignupPublicConfig } from '@/lib/whatsapp/embedded-signup';
import { EmbeddedSignupButton, type EmbeddedSignupConnected } from './embedded-signup-button';

export type WhatsAppChoice = 'signup' | 'businessApp';

/** The choices to show, in order; Embedded Signup only when it is configured on this build. */
export function whatsappChoices(signupConfigured: boolean): WhatsAppChoice[] {
  return signupConfigured ? ['signup', 'businessApp'] : ['businessApp'];
}

/** Runs a choice. Returns true when the chooser should close (the information-only choice keeps it open). */
export function runWhatsAppChoice(choice: WhatsAppChoice, actions: { startSignup: () => void }): boolean {
  if (choice === 'signup') actions.startSignup();
  return choice !== 'businessApp';
}

export function WhatsAppConnectChooser({ onConnected, label }: {
  onConnected: (number: EmbeddedSignupConnected) => void;
  /** The button text; "Add number" once a number is connected (the dialog keeps its own title). */
  label?: string;
}) {
  const t = useTranslations('whatsappNumbers.chooser');
  const [open, setOpen] = useState(false);
  // Embedded Signup lives outside the dialog, so its popup answer and the PIN shown once survive the dialog closing.
  const startSignup = useRef<(() => void) | null>(null);
  const choices = whatsappChoices(embeddedSignupPublicConfig() !== null);
  const choose = (choice: WhatsAppChoice) => {
    const close = runWhatsAppChoice(choice, { startSignup: () => startSignup.current?.() });
    if (close) setOpen(false);
  };

  // No Embedded Signup on this build (its two build variables unset): there is nothing to start, so no button.
  if (!choices.includes('signup')) return null;

  return (
    <>
      <Button type="button" className="min-h-11 sm:min-h-9" onClick={() => setOpen(true)}>{label ?? t('title')}</Button>
      <EmbeddedSignupButton canEdit onConnected={onConnected} openRef={startSignup} />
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
                subtitle={t(`${choice}.help`)}
                onClick={choice === 'businessApp' ? undefined : () => choose(choice)}
                chevron={choice !== 'businessApp'}
                className={choice === 'businessApp' ? '[&_.truncate]:whitespace-normal text-muted-foreground' : '[&_.truncate]:whitespace-normal'}
              />
            ))}
          </GroupedList>
        </DialogContent>
      </Dialog>
    </>
  );
}
