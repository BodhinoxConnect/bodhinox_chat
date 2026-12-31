'use client';

// Settings → Team: a member's channels (per-channel team access). "All channels"
// is the default; "Selected" limits the chats an agent or viewer can see and
// answer to the ticked WhatsApp numbers, Instagram accounts and Facebook Pages. Admins and
// owners only; the server (PUT /api/account/members/:id/channels) re-checks the
// role, keeps only this workspace's ids and audit-logs the change.

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { authFetch } from '@/lib/auth/client';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { UpgradeBadge } from '@/components/ui/upgrade-badge';
import { planAllows, usePlan } from '@/lib/billing/client';
import { ChannelBadge } from '@/components/inbox/channel-badge';
import { numberOptionLabel } from '@/components/settings/numbers/number-select';
import type { WhatsAppNumberDto } from '@/components/settings/numbers/use-whatsapp-numbers';
import { accountOptionLabel } from '@/components/instagram/conversation-account';
import type { InstagramAccountOption } from '@/components/instagram/use-instagram-accounts';
import type { MessengerPageOption } from '@/components/messenger/use-messenger-pages';

/**
 * `webchat` (v1.2-w3): present only while website chat is switched on; true = every website chat.
 * `messenger` (v2.3-f): the Facebook Pages (messenger_pages.id), present only while Messenger is switched on.
 */
export type MemberChannelList = { whatsapp: string[]; instagram: string[]; messenger?: string[]; webchat?: boolean } | null;

/** How many of the workspace's channels a list still covers (removed channels drop out). */
export function channelCount(list: MemberChannelList, numbers: { id: string }[], accounts: { id: string }[], pages: { id: string }[] = []): number | null {
  if (!list) return null;
  const known = new Set([...numbers, ...accounts, ...pages].map((c) => c.id.toLowerCase()));
  return [...list.whatsapp, ...list.instagram, ...(list.messenger ?? [])].filter((id) => known.has(id.toLowerCase())).length;
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  member: { user_id: string; name: string; channels: MemberChannelList };
  numbers: WhatsAppNumberDto[];
  accounts: InstagramAccountOption[];
  /** The workspace's Facebook Pages while Messenger is in use, else empty (v2.3-f). */
  pages?: MessengerPageOption[];
  onSaved: (channels: MemberChannelList) => void;
}

export function MemberChannelsDialog({ open, onOpenChange, member, numbers, accounts, pages = [], onSaved }: Props) {
  const t = useTranslations('Settings.members.channels');
  const tn = useTranslations('whatsappNumbers');
  const ti = useTranslations('Instagram.accountPicker');
  const [mode, setMode] = useState<'all' | 'selected'>(member.channels ? 'selected' : 'all');
  const [picked, setPicked] = useState<Set<string>>(
    () => new Set([...(member.channels?.whatsapp ?? []), ...(member.channels?.instagram ?? []), ...(member.channels?.messenger ?? [])].map((id) => id.toLowerCase())),
  );
  const [saving, setSaving] = useState(false);
  // Website chat (v1.2-w3): one box for every widget's chats, shown while the switch is on.
  const { data: workspaceChannels } = useWorkspaceChannels();
  const webchatShown = !!workspaceChannels?.webchat;
  const [webchat, setWebchat] = useState(member.channels?.webchat === true);
  // Without the feature a member can only be opened up to every channel; a stored restriction stays enforced.
  const allowed = planAllows(usePlan(), 'member_channel_access');

  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const isPicked = (id: string) => picked.has(id.toLowerCase());
  const chosenNumbers = numbers.filter((n) => isPicked(n.id)).map((n) => n.id);
  const chosenAccounts = accounts.filter((a) => isPicked(a.id)).map((a) => a.id);
  const chosenPages = pages.filter((p) => isPicked(p.id)).map((p) => p.id);
  const none = mode === 'selected' && chosenNumbers.length + chosenAccounts.length + chosenPages.length === 0 && !(webchatShown && webchat);

  async function save() {
    setSaving(true);
    try {
      const body = mode === 'all' ? { mode }
        // Without a list of Pages (not in use, or not loaded) the key is left out, and the server keeps the stored ones.
        : { mode, whatsapp: chosenNumbers, instagram: chosenAccounts, ...(pages.length ? { messenger: chosenPages } : {}), ...(webchatShown ? { webchat } : {}) };
      const res = await authFetch(`/api/account/members/${member.user_id}/channels`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        toast.error(t('saveFailed'));
        return;
      }
      const data = (await res.json()) as { channels: MemberChannelList };
      onSaved(data.channels);
      toast.success(t('savedToast', { name: member.name }));
      onOpenChange(false);
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  }

  const row = (id: string, label: string, channel: 'whatsapp' | 'instagram' | 'messenger') => (
    <li key={id}>
      <label className="flex min-h-11 cursor-pointer items-center gap-3 px-1 text-sm">
        <Checkbox checked={isPicked(id)} onCheckedChange={() => toggle(id.toLowerCase())} />
        <ChannelBadge channel={channel} showWhatsApp compact />
        <span className="min-w-0 flex-1 truncate">{label}</span>
      </label>
    </li>
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('title', { name: member.name })}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>
        <SegmentedControl
          aria-label={t('modeLabel')}
          value={mode}
          onValueChange={setMode}
          options={[
            { value: 'all', label: t('all') },
            { value: 'selected', label: t('selected') },
          ]}
        />
        {!allowed && <p className="flex items-center gap-2 text-xs text-muted-foreground"><UpgradeBadge />{t('planLocked')}</p>}
        {mode === 'selected' && (
          <div className="max-h-72 space-y-3 overflow-y-auto">
            {numbers.length > 0 && (
              <section>
                <h3 className="text-xs font-medium text-muted-foreground">{t('whatsapp')}</h3>
                <ul>{numbers.map((n) => row(n.id, numberOptionLabel(n, tn), 'whatsapp'))}</ul>
              </section>
            )}
            {accounts.length > 0 && (
              <section>
                <h3 className="text-xs font-medium text-muted-foreground">{t('instagram')}</h3>
                <ul>{accounts.map((a) => row(a.id, accountOptionLabel(a, ti), 'instagram'))}</ul>
              </section>
            )}
            {pages.length > 0 && (
              <section data-member-pages>
                <h3 className="text-xs font-medium text-muted-foreground">{t('messenger')}</h3>
                <ul>{pages.map((p) => row(p.id, accountOptionLabel(p, ti), 'messenger'))}</ul>
              </section>
            )}
            {webchatShown && (
              <section>
                <h3 className="text-xs font-medium text-muted-foreground">{t('webchat')}</h3>
                <ul>
                  <li>
                    <label className="flex min-h-11 cursor-pointer items-center gap-3 px-1 text-sm">
                      <Checkbox checked={webchat} onCheckedChange={(value) => setWebchat(value === true)} data-member-webchat />
                      <ChannelBadge channel="webchat" compact />
                      <span className="min-w-0 flex-1 truncate">{t('webchatAll')}</span>
                    </label>
                  </li>
                </ul>
              </section>
            )}
            {none && <p role="status" className="text-xs font-medium text-destructive">{t('noneWarning')}</p>}
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>{t('cancel')}</Button>
          <Button onClick={() => void save()} disabled={saving || (!allowed && mode === 'selected')}>{t('save')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
