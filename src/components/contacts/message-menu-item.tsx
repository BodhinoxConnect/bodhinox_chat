'use client';

import { useRouter } from 'next/navigation';
import { Send } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { useCan } from '@/hooks/use-can';

/** "Message" in a contact row's menu: it opens a chat, so a custom role needs its chats level (v3.2-a). */
export function MessageMenuItem({ contactId }: { contactId: string }) {
  const t = useTranslations('Contacts.redesign');
  const router = useRouter();
  const canMessage = useCan('send-messages', 'chats');
  if (!canMessage) return null;
  return (
    <DropdownMenuItem onClick={() => router.push(`/contacts/${contactId}?message=1`)}>
      <Send className="size-4" />
      {t('row.message')}
    </DropdownMenuItem>
  );
}
