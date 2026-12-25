'use client';

// P4 UI preview (System B): Instagram › Link in bio. A link page that needs no shop: unlimited links,
// an email sign-up block and click counts, with a phone preview. Local state and sample counts only.
// System A wires: a workspace-level link page (not the Commerce link page, which needs a shop and
// caps links at 12), a public route for it, signed click redirects that count clicks per link, and
// the sign-up block saving contacts (email + consent) inside withTenant.

import { useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { Copy, Link2, Mail, MousePointerClick, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';

import { AndroidPhone } from '@/components/instagram/android-phone';
import { PreviewCard, ToggleRow } from '@/components/preview/preview-kit';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';

interface PageLink { id: number; title: string; url: string; clicks: number }

// P4 UI preview: sample page, links and click counts.
const SAMPLE_HANDLE = 'yourbrand';
const SAMPLE_LINKS: PageLink[] = [
  { id: 1, title: 'Shop the Diwali sale', url: 'https://example.com/sale', clicks: 1284 },
  { id: 2, title: 'Book a free styling call', url: 'https://example.com/book', clicks: 412 },
  { id: 3, title: 'Watch our latest reel', url: 'https://instagram.com/yourbrand', clicks: 236 },
  { id: 4, title: 'Chat on WhatsApp', url: 'https://wa.me/919876543210', clicks: 198 },
];

export function LinkPagePreview() {
  const t = useTranslations('P4Preview.instagram');
  const format = useFormatter();
  // P4 UI preview: sample bio and sign-up heading; the view and sign-up counts in the stats card are samples too.
  const [bio, setBio] = useState('Handmade linen clothing • Ships across India');
  const [links, setLinks] = useState<PageLink[]>(SAMPLE_LINKS);
  const [signup, setSignup] = useState(true);
  const [signupTitle, setSignupTitle] = useState('Get early access to new drops');
  const totalClicks = links.reduce((sum, l) => sum + l.clicks, 0);
  const pageUrl = `https://bodhinox.link/${SAMPLE_HANDLE}`;

  const update = (id: number, patch: Partial<PageLink>) => setLinks((prev) => prev.map((l) => (l.id === id ? { ...l, ...patch } : l)));
  const add = () => setLinks((prev) => [...prev, { id: Date.now(), title: '', url: '', clicks: 0 }]);
  const copy = async () => {
    await navigator.clipboard.writeText(pageUrl).catch(() => undefined);
    toast.success(t('linkPage.copied'));
  };

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_auto]">
      <div className="min-w-0 space-y-4">
        <PreviewCard icon={Link2} title={t('linkPage.pageTitle')} hint={t('linkPage.pageHint')}>
          <div className="flex items-center gap-2 rounded-xl bg-muted px-3 py-2">
            <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{pageUrl}</span>
            <Button size="sm" variant="outline" className="rounded-full" onClick={copy}>
              <Copy className="size-3.5" aria-hidden />{t('linkPage.copy')}
            </Button>
          </div>
          <label className="block space-y-1.5">
            <span className="text-sm font-medium text-foreground">{t('linkPage.bio')}</span>
            <Textarea value={bio} onChange={(e) => setBio(e.target.value)} rows={2} className="rounded-xl bg-muted" />
          </label>
        </PreviewCard>

        <PreviewCard icon={Link2} title={t('linkPage.linksTitle')} hint={t('linkPage.linksHint')}>
          <ul className="space-y-2">
            {links.map((link, i) => (
              <li key={link.id} className="flex items-start gap-2 rounded-xl border p-3 max-sm:flex-wrap max-sm:justify-between">
                <div className="grid min-w-0 flex-1 max-sm:basis-full gap-2 sm:grid-cols-2">
                  <Input value={link.title} onChange={(e) => update(link.id, { title: e.target.value })}
                    placeholder={t('linkPage.linkTitle')} aria-label={t('linkPage.linkTitleN', { n: i + 1 })} className="rounded-xl bg-muted" />
                  <Input value={link.url} onChange={(e) => update(link.id, { url: e.target.value })} inputMode="url"
                    placeholder="https://" aria-label={t('linkPage.linkUrlN', { n: i + 1 })} className="rounded-xl bg-muted" />
                </div>
                <span className="mt-1.5 inline-flex shrink-0 items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] tabular-nums text-muted-foreground">
                  <MousePointerClick className="size-3" aria-hidden />{link.clicks}
                </span>
                <Button size="icon-sm" variant="ghost" className="rounded-full" aria-label={t('linkPage.removeN', { n: i + 1 })}
                  onClick={() => setLinks((prev) => prev.filter((l) => l.id !== link.id))}>
                  <Trash2 aria-hidden />
                </Button>
              </li>
            ))}
          </ul>
          <Button variant="outline" className="rounded-full" onClick={add}><Plus className="size-3.5" aria-hidden />{t('linkPage.add')}</Button>
        </PreviewCard>

        <PreviewCard icon={Mail} title={t('linkPage.signupTitle')} hint={t('linkPage.signupHint')}>
          <ToggleRow title={t('linkPage.signupToggle')} checked={signup} onChange={setSignup} />
          {signup && (
            <label className="block space-y-1.5">
              <span className="text-sm font-medium text-foreground">{t('linkPage.signupHeading')}</span>
              <Input value={signupTitle} onChange={(e) => setSignupTitle(e.target.value)} className="rounded-xl bg-muted" />
            </label>
          )}
        </PreviewCard>

        <PreviewCard icon={MousePointerClick} title={t('linkPage.statsTitle')}>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            {([[t('linkPage.views'), format.number(5912)], [t('linkPage.clicks'), format.number(totalClicks)], [t('linkPage.signups'), format.number(143)]] as const).map(([label, value]) => (
              <div key={label} className="rounded-xl bg-muted p-3">
                <p className="text-xs text-muted-foreground">{label}</p>
                <p className="mt-1 text-lg font-semibold tabular-nums text-foreground">{value}</p>
              </div>
            ))}
          </div>
        </PreviewCard>
      </div>

      <div className="flex justify-center lg:sticky lg:-top-7 lg:self-start">
        <AndroidPhone label={t('linkPage.phoneLabel')}>
          <div className="space-y-3 px-4 py-6 text-center">
            <div className="mx-auto size-16 rounded-full bg-gradient-to-br from-pink-500 via-orange-400 to-yellow-400" aria-hidden />
            <p className="text-sm font-semibold">@{SAMPLE_HANDLE}</p>
            <p className="text-xs opacity-70">{bio}</p>
            <div className="space-y-2 pt-1">
              {links.filter((l) => l.title.trim()).map((l) => (
                <div key={l.id} className="rounded-full border border-current/20 px-3 py-2 text-xs font-medium">{l.title}</div>
              ))}
            </div>
            {signup && (
              <div className="space-y-2 rounded-2xl bg-black/5 p-3 text-left dark:bg-white/10">
                <p className="text-xs font-semibold">{signupTitle}</p>
                <div className="rounded-full bg-black/5 px-3 py-1.5 text-[11px] opacity-60 dark:bg-white/10">{t('linkPage.emailPlaceholder')}</div>
                <div className="rounded-full bg-foreground px-3 py-1.5 text-center text-[11px] font-medium text-background">{t('linkPage.signupButton')}</div>
              </div>
            )}
          </div>
        </AndroidPhone>
      </div>
    </div>
  );
}
