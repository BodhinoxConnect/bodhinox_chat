'use client';

// "Ask the knowledge base" (AI page, Knowledge tab): what the AI would find
// for a question, before a customer asks (POST /api/ai/knowledge/ask). Shows
// the best-matching text, its source, a match percentage and a "team only"
// warning, or offers to write an answer when nothing matches.

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Plus, Search } from 'lucide-react';
import { authFetch } from '@/lib/auth/client';
import { AiSparkles } from '@/components/ui/ai-sparkles';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { GROUP_SURFACE } from '../kit/page-kit';

interface AskMatch {
  text: string;
  question: string | null;
  match: number;
  document_title: string | null;
  source: { id: string; title: string; kind: string; qa: boolean; customer_facing: boolean } | null;
}

type Result = { kind: 'empty' } | { kind: 'none'; q: string } | { kind: 'hit'; q: string; match: AskMatch } | { kind: 'error' };

export function AskBox({ onWriteAnswer, canWrite }: { onWriteAnswer: (question: string) => void; canWrite: boolean }) {
  const t = useTranslations('AiStudio.knowledge');
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);

  const ask = async () => {
    const question = q.replace(/\s+/g, ' ').trim();
    if (!question) { setResult({ kind: 'empty' }); return; }
    setBusy(true);
    try {
      const res = await authFetch('/api/ai/knowledge/ask', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setResult({ kind: 'error' }); return; }
      setResult(data.match ? { kind: 'hit', q: question, match: data.match } : { kind: 'none', q: question });
    } catch {
      setResult({ kind: 'error' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="knowledge-ask" className="space-y-1.5">
      <h3 id="knowledge-ask" className="px-4 text-footnote font-medium text-muted-foreground">{t('askTitle')}</h3>
      <form className={cn(GROUP_SURFACE, 'transition-shadow duration-150 has-[input:focus-visible]:ring-2 has-[input:focus-visible]:ring-ring')}
        onSubmit={(e) => { e.preventDefault(); void ask(); }}>
        <label className="flex items-center gap-3 ps-4 pe-2">
          <Search className="pointer-events-none size-[18px] shrink-0 text-muted-foreground" aria-hidden />
          <input value={q} maxLength={200} onChange={(e) => setQ(e.target.value)} placeholder={t('askPlaceholder')} aria-label={t('askLabel')}
            className="h-[52px] min-w-0 flex-1 bg-transparent text-body outline-none placeholder:text-muted-foreground" />
          <Button type="submit" variant="outline" data-ai={busy ? 'busy' : ''} className="min-h-11 shrink-0 px-4 sm:min-h-9" disabled={busy}>
            <AiSparkles className="size-4" />{t('ask')}
          </Button>
        </label>
        <div aria-live="polite" className="[&>*]:border-t [&>*]:border-separator [&>*]:px-4 [&>*]:py-3">
          {result?.kind === 'empty' && <p className="text-subhead font-medium text-destructive">{t('askEmpty')}</p>}
          {result?.kind === 'error' && <p className="text-subhead font-medium text-destructive">{t('askFailed')}</p>}
          {result?.kind === 'none' && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-body">
              <p><strong className="font-semibold">{t('noMatch', { q: result.q })}</strong> {t('noMatchBody')}</p>
              {canWrite && <Button type="button" variant="outline" onClick={() => onWriteAnswer(result.q)}><Plus aria-hidden />{t('writeAnswer')}</Button>}
            </div>
          )}
          {result?.kind === 'hit' && (
            <div className="space-y-1.5">
              {result.match.question && <p className="text-headline break-words">{result.match.question}</p>}
              <p className="max-w-prose text-body leading-relaxed break-words whitespace-pre-wrap">{result.match.text}</p>
              <p className="flex flex-wrap gap-x-3 gap-y-0.5 text-footnote text-muted-foreground">
                <span className="max-w-full truncate">{result.match.source?.title ?? result.match.document_title ?? t('untitled')}</span>
                <span className="tabular-nums">{t('matchPct', { n: result.match.match })}</span>
                {result.match.source && !result.match.source.customer_facing && (
                  <span className="font-medium text-amber-700 dark:text-amber-300">{t('teamOnly')}</span>
                )}
              </p>
            </div>
          )}
        </div>
      </form>
      <p className="px-4 text-footnote text-muted-foreground">{t('askBody')}</p>
    </section>
  );
}
