'use client';

// v1.1-f (INBOX_COLLISION_ENABLED): the quiet line under the thread header saying which teammates
// have this chat open or are typing in it, and the inline warning shown once on Send while a
// teammate is typing. Rendered only when the inbox passes the collision prop (switch on).
import { Eye } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { presenceLine, type PresenceOther } from '@/lib/inbox/conversation-presence-shared';

export function CollisionBanner({ others }: { others: readonly PresenceOther[] }) {
  const t = useTranslations('Inbox.collision');
  const line = presenceLine(others);
  if (!line) return null;
  const name = (value: string) => value || t('someone');
  let text: string;
  if (line.kind === 'typing') {
    if (line.extra > 0) text = t('typingMany', { count: line.extra + line.names.length });
    else if (line.names.length === 2) text = t('typingTwo', { first: name(line.names[0]), second: name(line.names[1]) });
    else text = t('typing', { name: name(line.names[0]) });
  } else if (line.extra > 0) {
    text = t('alsoHereMany', { first: name(line.names[0]), count: line.extra });
  } else if (line.names.length === 2) {
    text = t('alsoHereTwo', { first: name(line.names[0]), second: name(line.names[1]) });
  } else {
    text = t('alsoHere', { name: name(line.names[0]) });
  }
  return (
    <div
      role="status"
      aria-live="polite"
      data-collision-banner
      className="text-muted-foreground flex items-center gap-1.5 px-4 py-1 text-xs"
    >
      <Eye className="h-3.5 w-3.5 shrink-0" aria-hidden />
      <span className="truncate">{text}</span>
    </div>
  );
}

export function CollisionSendWarning({
  names,
  count,
  onSendAnyway,
  onCancel,
}: {
  names: readonly string[];
  count: number;
  onSendAnyway: () => void;
  onCancel: () => void;
}) {
  const t = useTranslations('Inbox.collision');
  const text = count > 1 ? t('sendWarningMany', { count }) : t('sendWarning', { name: names[0] || t('someone') });
  return (
    <div
      role="alert"
      data-collision-warning
      className="bg-muted text-foreground mb-2 flex items-center gap-2 rounded-xl px-3.5 py-2 text-[13px]"
    >
      <Eye className="text-muted-foreground h-3.5 w-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1">{text}</span>
      <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
        {t('wait')}
      </Button>
      <Button type="button" size="sm" onClick={onSendAnyway}>
        {t('sendAnyway')}
      </Button>
    </div>
  );
}
