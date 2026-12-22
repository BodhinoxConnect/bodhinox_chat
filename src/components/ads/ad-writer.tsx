'use client';

// "Ready-made ads" on the Ads tab (admins who can add ads): fill in the blanks and Khaga writes
// three versions of the ad (POST /api/meta-ads/ai, one AI message per press). Nothing is made at
// Meta here: "Use this" opens Add ad with the text filled in. The website is not read by the AI,
// it only becomes the ad's link. Messenger ads are not offered: the AI route does not write them.

import { useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { KhagaIcon } from '@/components/agents/khaga-icon';
import { AiSparkles } from '@/components/ui/ai-sparkles';
import { Button } from '@/components/ui/button';
import { OptionSelect } from '@/components/ui/option-select';
import { authFetch } from '@/lib/auth/client';

const KINDS = ['whatsapp', 'instagram_direct', 'lead_form', 'website'] as const;
type WriterKind = (typeof KINDS)[number];
type Blank = 'business' | 'offer' | 'people' | 'website';
/** Together with the labels these stay under the route's 1,000 characters. */
const MAX: Record<Blank, number> = { business: 300, offer: 300, people: 200, website: 2000 };

/** What Add ad starts from. */
export interface AdStart { kind: WriterKind; about: string; primaryText: string; headline: string; description: string; linkUrl: string }
interface Version { primaryText: string; headline: string; description: string | null }

export function AdWriter({ onUse }: { onUse: (start: AdStart) => void }) {
  const t = useTranslations('Ads.writer');
  const tc = useTranslations('Ads.create');
  const [kind, setKind] = useState<WriterKind>('whatsapp');
  const [values, setValues] = useState<Record<Blank, string>>({ business: '', offer: '', people: '', website: '' });
  const [busy, setBusy] = useState(false);
  /** The versions, with the ad type and subject they were written for. */
  const [result, setResult] = useState<{ kind: WriterKind; about: string; versions: Version[] } | null>(null);

  const blank = (key: Blank) => function BlankField() {
    return (
      <input
        type={key === 'website' ? 'url' : 'text'}
        aria-label={t(`labels.${key}`)}
        placeholder={t(`hints.${key}`)}
        value={values[key]}
        maxLength={MAX[key]}
        onChange={(e) => setValues({ ...values, [key]: e.target.value })}
        className="field-sizing-content mx-0.5 h-8 max-w-full min-w-24 rounded-lg bg-primary/10 px-2.5 text-base font-medium text-foreground outline-none transition-shadow duration-150 placeholder:font-normal placeholder:text-muted-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
      />
    );
  };

  // Typed without https://, it still becomes a link.
  const site = values.website.trim();
  const linkUrl = !site || /^https?:\/\//i.test(site) ? site : `https://${site}`;

  const write = async (event: FormEvent) => {
    event.preventDefault();
    const about = values.business.trim();
    if (!about || busy) return;
    const brief = [about, ...(['offer', 'people'] as const).filter((k) => values[k].trim()).map((k) => `${t(`labels.${k}`)}: ${values[k].trim()}`)].join('\n');
    setBusy(true);
    try {
      const res = await authFetch('/api/meta-ads/ai', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'copy', kind, brief }),
      });
      const body = (await res.json().catch(() => ({}))) as { variants?: Version[]; error?: string };
      if (!res.ok || !body.variants) throw new Error(body.error ?? 'generic');
      setResult({ kind, about, versions: body.variants });
    } catch (error) {
      const code = error instanceof Error ? error.message : 'generic';
      toast.error(tc(`ai.errors.${tc.has(`ai.errors.${code}`) ? code : 'generic'}`));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section data-support-area="ads.writer" data-testid="ad-writer" data-ai={busy ? 'busy' : ''} aria-labelledby="ad-writer-title" className="rounded-group p-5 sm:p-6">
      <div className="flex items-center gap-3">
        <KhagaIcon className="size-11 shrink-0" activity={busy ? 'thinking' : 'idle'} />
        <div className="min-w-0">
          <h2 id="ad-writer-title" className="text-xl font-semibold tracking-tight text-foreground">{t('title')}</h2>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
      </div>
      {/* The type picker and the button share the sentence's last line where there is room. */}
      <form noValidate onSubmit={(e) => void write(e)} className="mt-3 flex flex-col gap-3 xl:flex-row xl:items-end xl:gap-6">
        <p className="min-w-0 flex-1 text-base leading-10 text-foreground">
          {t.rich('sentence', { business: blank('business'), offer: blank('offer'), people: blank('people') })}
          {kind === 'website' && <> {t.rich('sentenceWebsite', { website: blank('website') })}</>}
        </p>
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 xl:pb-1">
          <OptionSelect fit aria-label={tc('goal')} value={kind} onValueChange={(v) => setKind(v as WriterKind)}
            options={KINDS.map((k) => ({ value: k, label: tc(`kinds.${k}.title`) }))} />
          <Button type="submit" disabled={!values.business.trim() || busy}>
            <AiSparkles className="size-4" />
            {result ? tc('ai.again') : t('write')}
          </Button>
        </div>
      </form>
      <div aria-live="polite">
        {result && (
          <div className="mt-5 space-y-3">
            <ul className="grid gap-3 lg:grid-cols-3">
              {result.versions.map((v, i) => (
                <li key={i} className="flex flex-col rounded-xl border border-separator bg-card p-4 text-sm">
                  <p id={`ad-version-${i}`} className="font-semibold text-foreground">{v.headline}</p>
                  <p className="mt-1 mb-3 flex-1 whitespace-pre-line text-muted-foreground">{v.primaryText}</p>
                  <Button type="button" variant="outline" className="self-start" aria-describedby={`ad-version-${i}`}
                    onClick={() => onUse({ kind: result.kind, about: result.about, primaryText: v.primaryText, headline: v.headline, description: v.description ?? '', linkUrl })}>
                    {tc('ai.use')}
                  </Button>
                </li>
              ))}
            </ul>
            <p className="text-xs text-muted-foreground">{tc('ai.copyHelp')}</p>
          </div>
        )}
      </div>
    </section>
  );
}
