'use client';

// "Translate this chat" in the chat's More menu (v3.4-c): follow the workspace, on or off. Only for a member who may change it, and nothing
// while the switch is off.

import { Languages } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import {
  DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger,
} from '@/components/ui/dropdown-menu';
import { PanelIcon } from '../panel-icon';
import type { ThreadTranslations } from './use-thread-translations';

const CHOICES = { workspace: null, on: true, off: false } as const;
type Choice = keyof typeof CHOICES;

export function TranslateChatItem({ translations }: { translations: ThreadTranslations | null }) {
  const t = useTranslations('InboxTranslations');
  if (!translations?.canChange) return null;
  const { choice, active, choose } = translations;
  const value: Choice = choice === null ? 'workspace' : choice ? 'on' : 'off';
  const save = async (next: Choice) => {
    if (next === value) return;
    const result = await choose(CHOICES[next]);
    if (!result) toast.error(t('saveFailed'));
    // On for this chat, yet nothing will be translated: the workspace's Translation feature is off.
    else if (next === 'on' && !result.active) toast.warning(t('needsTranslation'));
    else toast.success(t('saved'));
  };
  return (
    <>
      <DropdownMenuSeparator className="bg-border" />
      <DropdownMenuSub>
        <DropdownMenuSubTrigger className="text-sm" data-thread-translate>
          <PanelIcon icon={Languages} tone="blue" />
          <span className="flex-1">{t('chat')}</span>
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="border-border bg-popover min-w-44">
          <DropdownMenuRadioGroup value={value} aria-label={t('chat')} onValueChange={(next) => void save(next as Choice)}>
            {/* What the workspace does is known only while the chat follows it. */}
            <DropdownMenuRadioItem value="workspace" closeOnClick>
              {t(choice !== null ? 'follow' : active ? 'followOn' : 'followOff')}
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="on" closeOnClick>{t('on')}</DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="off" closeOnClick>{t('off')}</DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuSubContent>
      </DropdownMenuSub>
    </>
  );
}
