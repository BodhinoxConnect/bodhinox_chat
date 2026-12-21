'use client';

// P4 UI preview (System B): Instagram › Comments › AI replies: "Write my FAQ with AI". The button fills
// sample question-and-answer pairs for review; nothing is saved. System A wires an AI call (same gate and
// credits as the AI replies) that drafts pairs from the account's bio, recent captions and common comment
// questions, and saves the approved pairs as the knowledge the AI replies answer from.

import { AiSparkles } from '@/components/ui/ai-sparkles';
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Check, Loader2, Sparkles, Trash2 } from 'lucide-react';
import { toast } from 'sonner';

import { PreviewCard } from '@/components/preview/preview-kit';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';

// P4 UI preview: a stand-in for the AI's draft.
const SAMPLE_FAQ = [
  { q: 'Do you deliver across India?', a: 'Yes, we deliver to every pin code. Orders ship in 1-2 days.' },
  { q: 'What is your return policy?', a: 'Returns are free within 7 days of delivery. Just DM us your order number.' },
  { q: 'Is cash on delivery available?', a: 'Yes, cash on delivery is available on orders up to ₹5,000.' },
  { q: 'How do I find my size?', a: 'Each product page has a size chart. Send us your height and we will suggest a size.' },
];

export function FaqWriterPreview() {
  const t = useTranslations('P4Preview.instagram');
  const [pairs, setPairs] = useState<{ q: string; a: string }[]>([]);
  const [writing, setWriting] = useState(false);

  const write = () => {
    setWriting(true);
    // P4 UI preview: a short pause in place of the AI call.
    window.setTimeout(() => {
      setPairs(SAMPLE_FAQ);
      setWriting(false);
    }, 700);
  };
  const edit = (i: number, key: 'q' | 'a', value: string) =>
    setPairs((prev) => prev.map((p, n) => (n === i ? { ...p, [key]: value } : p)));

  return (
    <PreviewCard icon={Sparkles} title={t('faq.title')} hint={t('faq.hint')}>
      <div className="flex flex-wrap items-center gap-3">
        {pairs.length === 0 && <p className="min-w-[9rem] flex-1 text-xs text-muted-foreground">{t('faq.empty')}</p>}
        <Button className="rounded-full" data-ai={writing ? 'busy' : ''} onClick={write} disabled={writing}>
          {writing ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <AiSparkles className="size-4" aria-hidden />}
          {pairs.length ? t('faq.rewrite') : t('faq.write')}
        </Button>
      </div>
      {pairs.length > 0 && (
        <>
          <ul className="space-y-2">
            {pairs.map((pair, i) => (
              <li key={i} className="flex items-start gap-2 rounded-xl border p-3">
                <div className="min-w-0 flex-1 space-y-1.5">
                  <Input value={pair.q} onChange={(e) => edit(i, 'q', e.target.value)} aria-label={t('faq.question', { n: i + 1 })}
                    className="rounded-xl bg-muted font-medium" />
                  <Textarea value={pair.a} onChange={(e) => edit(i, 'a', e.target.value)} rows={2} aria-label={t('faq.answer', { n: i + 1 })}
                    className="rounded-xl bg-muted" />
                </div>
                <Button size="icon-sm" variant="ghost" className="rounded-full" aria-label={t('faq.remove', { n: i + 1 })}
                  onClick={() => setPairs((prev) => prev.filter((_, n) => n !== i))}>
                  <Trash2 aria-hidden />
                </Button>
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <span className="mr-auto text-xs text-muted-foreground">{t('faq.review')}</span>
            <Button className="rounded-full" onClick={() => toast.info(t('previewToast'))}>
              <Check className="size-4" aria-hidden />{t('faq.save', { count: pairs.length })}
            </Button>
          </div>
        </>
      )}
    </PreviewCard>
  );
}
