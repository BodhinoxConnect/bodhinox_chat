'use client';

// "New list": names a static contact list (POST /api/lists). Shared by the People table's
// More menu and the Lists tab; the caller decides what happens with the new list.
import { useState } from 'react';
import { toast } from 'sonner';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { authFetch } from '@/lib/auth/client';
import type { ListSummary } from '@/lib/audience/client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

export function NewListDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Runs after the list is created and the dialog has closed. */
  onCreated: (list: ListSummary) => void | Promise<void>;
}) {
  const t = useTranslations('Contacts.page');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);

  async function create() {
    setBusy(true);
    try {
      const res = await authFetch('/api/lists', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name.trim() }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(payload.error || t('lists.createFailed'));
        return;
      }
      toast.success(t('lists.created'));
      onOpenChange(false);
      setName('');
      await onCreated((payload as { list: ListSummary }).list);
    } catch {
      toast.error(t('lists.createFailed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="bg-popover border-border text-popover-foreground sm:max-w-sm" data-support-area="contacts.lists.new-list">
        <DialogHeader>
          <DialogTitle className="text-popover-foreground">{t('lists.newTitle')}</DialogTitle>
          <DialogDescription className="text-muted-foreground">{t('lists.newDesc')}</DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5">
          <Label htmlFor="list-name" className="text-muted-foreground">{t('lists.nameLabel')}</Label>
          <Input
            id="list-name"
            value={name}
            maxLength={100}
            placeholder={t('lists.namePlaceholder')}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && name.trim() && !busy) void create();
            }}
          />
        </div>
        <DialogFooter className="bg-popover border-border">
          <Button variant="outline" onClick={() => onOpenChange(false)} className="border-border text-muted-foreground hover:bg-muted">
            {t('cancel')}
          </Button>
          <Button onClick={() => void create()} disabled={busy || !name.trim()}>
            {busy && <Loader2 className="size-4 animate-spin" />}
            {t('lists.create')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
