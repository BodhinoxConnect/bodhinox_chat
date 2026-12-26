'use client';

// A01 225: "Clear messages" and "Delete chat" in the More menu (admins and owners, while INBOX_CHAT_DELETE_ENABLED is
// on) and the window that asks first. The work runs in the background; the inbox changes when it is done.
import { Eraser, Trash2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu';
import { authFetch } from '@/lib/auth/client';
import type { ChatDeleteAction } from '@/lib/inbox/chat-delete';

const ITEMS = [['clear', Eraser], ['delete', Trash2]] as const;

export function ChatDeleteItems({ onAsk }: { onAsk: (action: ChatDeleteAction) => void }) {
  const t = useTranslations('Inbox.chatDelete');
  return (
    <>
      <DropdownMenuSeparator className="bg-border" />
      {ITEMS.map(([action, Icon]) => (
        <DropdownMenuItem key={action} onClick={() => onAsk(action)} className="text-destructive text-sm" data-thread-chat-delete={action}>
          <span aria-hidden className="bg-destructive/10 text-destructive flex size-6 shrink-0 items-center justify-center rounded-md">
            <Icon className="size-3.5" />
          </span>
          {t(action)}
        </DropdownMenuItem>
      ))}
    </>
  );
}

/** Asks the server to queue it; true when it was accepted. */
export async function sendChatDelete(conversationId: string, action: ChatDeleteAction): Promise<boolean> {
  try {
    const response = await authFetch(`/api/conversations/${encodeURIComponent(conversationId)}/erase`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/** `voice`: the workspace has AI calls (ca2-e), so the window also says that calls stay. */
export function ChatDeleteDialog({ conversationId, action, voice, onClose }: { conversationId: string; action: ChatDeleteAction | null; voice: boolean; onClose: () => void }) {
  const t = useTranslations('Inbox.chatDelete');
  const asked = action ?? 'clear';
  return (
    <ConfirmDialog
      open={action !== null}
      onOpenChange={(open) => { if (!open) onClose(); }}
      title={t(`${asked}Title`)}
      body={voice ? `${t(`${asked}Body`)} ${t('callsStay')}` : t(`${asked}Body`)}
      confirmLabel={t(asked)}
      destructive
      onConfirm={async () => {
        if (await sendChatDelete(conversationId, asked)) toast.success(t(`${asked}Started`));
        else toast.error(t('failed'));
      }}
    />
  );
}
