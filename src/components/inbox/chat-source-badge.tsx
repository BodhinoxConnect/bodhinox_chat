'use client';

// "Came from: ..." badge in the contact panel: the tracked chat link or QR code that brought this chat (v1.3-j).
// Shows nothing when there is none or when the lookup fails. Rendered only while the v1.3-j build switch is on.
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { QrCode } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { authFetch } from '@/lib/auth/client';

interface ChatSource { name: string; created_at: string }

export function ChatSourceBadgeView({ name }: { name: string }) {
  const label = useTranslations('Inbox.chatSource')('cameFrom', { name });
  return (
    <Badge variant="outline" className="border-border text-muted-foreground max-w-[16rem] gap-1 text-[10px]" title={label}>
      <QrCode className="h-3 w-3 shrink-0" aria-hidden />
      <span className="truncate">{label}</span>
    </Badge>
  );
}

export function ChatSourceBadge({ conversationId }: { conversationId: string }) {
  const [state, setState] = useState<{ id: string; source: ChatSource | null } | null>(null);

  useEffect(() => {
    let current = true;
    authFetch(`/api/conversations/${encodeURIComponent(conversationId)}/chat-link`)
      .then(async (res) => {
        const body = res.ok ? ((await res.json().catch(() => null)) as { source?: ChatSource | null } | null) : null;
        if (current) setState({ id: conversationId, source: body?.source ?? null });
      })
      .catch(() => {
        if (current) setState({ id: conversationId, source: null });
      });
    return () => {
      current = false;
    };
  }, [conversationId]);

  // A stale answer for the previous conversation is never shown.
  if (!state || state.id !== conversationId || !state.source) return null;
  return <ChatSourceBadgeView name={state.source.name} />;
}
