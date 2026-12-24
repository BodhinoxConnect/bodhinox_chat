'use client';

// P4 UI preview (System B): Instagram › Growth tools, and the Home card that links to the preview pages.
// Sample data and local state only; nothing is saved, sent or connected. System A wires:
// - Web forms sent from a DM: a form builder (fields stored per workspace), a signed public form page the
//   DM links to, answers saved on the contact inside withTenant (the WhatsApp send_form step stays as is).
// - Digital product delivery: after a confirmed payment, one Instagram DM with a signed, expiring
//   download link (reusing Commerce digital delivery's link and its outbound intent, never re-sent blindly).
// - Webinars and events: an event record, registrations from a DM, and queued reminder DMs (inside the
//   24-hour window or with the human-agent tag rules).
// - Email tools (Mailchimp, Brevo): OAuth/API-key connections stored server-side (never shown in the
//   browser), and a queued job that pushes new Instagram leads to the chosen list.

import { useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { ArrowRight, CalendarDays, ClipboardList, Download, Link2, Mail, Plus, Rocket } from 'lucide-react';
import { toast } from 'sonner';

import { PreviewCard, PreviewPill, ToggleRow } from '@/components/preview/preview-kit';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

/** Paths of the preview pages (not in the Instagram nav yet; System A adds them to routes and sections). */
export const LINK_PAGE_PREVIEW_PATH = '/instagram/link-page';
export const GROWTH_TOOLS_PREVIEW_PATH = '/instagram/growth-tools';

// P4 UI preview: sample forms.
const SAMPLE_FORMS = [
  { id: 'f1', name: 'Get a quote', fields: ['Name', 'Phone', 'What do you need?', 'Budget'], answers: 64 },
  { id: 'f2', name: 'Bulk order enquiry', fields: ['Name', 'Company', 'Quantity'], answers: 18 },
];

/** Feature 13: web forms sent from a DM. */
function FormsCard() {
  const t = useTranslations('P4Preview.instagram');
  const [open, setOpen] = useState<string>(SAMPLE_FORMS[0].id);
  return (
    <PreviewCard icon={ClipboardList} title={t('forms.title')} hint={t('forms.hint')}>
      <div className="flex justify-end">
        <Button variant="outline" className="rounded-full" onClick={() => toast.info(t('previewToast'))}><Plus className="size-3.5" aria-hidden />{t('forms.new')}</Button>
      </div>
      <ul className="divide-y divide-border rounded-xl border">
        {SAMPLE_FORMS.map((form) => (
          <li key={form.id}>
            <button type="button" onClick={() => setOpen(form.id)} aria-expanded={open === form.id}
              className="flex w-full flex-wrap items-center gap-2 px-3 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring">
              <span className="min-w-[9rem] flex-1 text-sm font-medium text-foreground">{form.name}</span>
              <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">{t('forms.fields', { count: form.fields.length })}</span>
              <span className="rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">{t('forms.answers', { count: form.answers })}</span>
            </button>
            {open === form.id && (
              <div className="space-y-2 px-3 pb-3">
                <div className="flex flex-wrap gap-1.5">
                  {form.fields.map((field) => <span key={field} className="rounded-full bg-muted px-2.5 py-1 text-xs text-foreground">{field}</span>)}
                </div>
                <p className="rounded-xl bg-muted px-3 py-2 text-xs text-muted-foreground">{t('forms.dmSample', { name: form.name })}</p>
              </div>
            )}
          </li>
        ))}
      </ul>
    </PreviewCard>
  );
}

// P4 UI preview: sample digital products.
const SAMPLE_PRODUCTS = [
  { id: 'd1', name: 'Saree draping guide (PDF)', price: '₹199', kind: 'file', sent: 312 },
  { id: 'd2', name: 'Instagram growth masterclass', price: '₹999', kind: 'link', sent: 87 },
  { id: 'd3', name: 'Lightroom presets pack', price: '₹449', kind: 'file', sent: 145 },
] as const;

/** Feature 14: send a file or link after purchase. */
function DigitalProductsCard() {
  const t = useTranslations('P4Preview.instagram');
  const [autoSend, setAutoSend] = useState(true);
  return (
    <PreviewCard icon={Download} title={t('digital.title')} hint={t('digital.hint')}>
      <ToggleRow title={t('digital.autoSend')} hint={t('digital.autoSendHint')} checked={autoSend} onChange={setAutoSend} />
      <ul className="divide-y divide-border rounded-xl border">
        {SAMPLE_PRODUCTS.map((p) => (
          <li key={p.id} className="flex flex-wrap items-center gap-2 px-3 py-2.5">
            <span className="min-w-[9rem] flex-1 text-sm font-medium text-foreground">{p.name}</span>
            <span className="text-xs tabular-nums text-muted-foreground">{p.price}</span>
            <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">{p.kind === 'file' ? t('digital.file') : t('digital.link')}</span>
            <span className="rounded-full bg-sky-500/10 px-2 py-0.5 text-[11px] font-medium text-sky-700 dark:text-sky-300">{t('digital.sent', { count: p.sent })}</span>
          </li>
        ))}
      </ul>
    </PreviewCard>
  );
}

/** Feature 15: webinars and events with registrations and reminder DMs. */
function EventsCard() {
  const t = useTranslations('P4Preview.instagram');
  const [reminders, setReminders] = useState({ day: true, hour: true, live: false });
  const flip = (key: keyof typeof reminders) => setReminders((prev) => ({ ...prev, [key]: !prev[key] }));
  // P4 UI preview: a sample event.
  const registered = 248;
  const seats = 300;
  return (
    <PreviewCard icon={CalendarDays} title={t('events.title')} hint={t('events.hint')}>
      <div className="space-y-3 rounded-xl bg-muted p-3">
        <div className="flex flex-wrap items-center gap-2">
          <p className="min-w-[9rem] flex-1 text-sm font-semibold text-foreground">{t('events.sampleName')}</p>
          <span className="rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">{t('events.open')}</span>
        </div>
        <p className="text-xs text-muted-foreground">{t('events.sampleWhen')}</p>
        <div className="space-y-1">
          <div className="flex justify-between text-xs"><span className="text-muted-foreground">{t('events.registrations')}</span>
            <span className="tabular-nums text-foreground">{registered} / {seats}</span></div>
          <div className="h-2 overflow-hidden rounded-full bg-card">
            <div className="h-full rounded-full bg-primary" style={{ width: `${(registered / seats) * 100}%` }} />
          </div>
        </div>
        <p className="text-xs text-muted-foreground">{t('events.keyword')}</p>
      </div>
      <div className="space-y-1.5">
        <p className="text-sm font-medium text-foreground">{t('events.reminders')}</p>
        <div className="flex flex-wrap gap-1.5">
          {(['day', 'hour', 'live'] as const).map((key) => (
            <button key={key} type="button" aria-pressed={reminders[key]} onClick={() => flip(key)}
              className={cn('rounded-full px-3 py-1.5 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring',
                reminders[key] ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground hover:text-foreground')}>
              {key === 'day' ? t('events.reminderDay') : key === 'hour' ? t('events.reminderHour') : t('events.reminderLive')}
            </button>
          ))}
        </div>
      </div>
    </PreviewCard>
  );
}

const EMAIL_TOOLS = [
  { id: 'mailchimp', name: 'Mailchimp', tint: 'bg-yellow-400/20 text-yellow-800 dark:text-yellow-200' },
  { id: 'brevo', name: 'Brevo', tint: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' },
] as const;

/** Feature 16: send Instagram leads to email tools. */
function EmailToolsCard() {
  const t = useTranslations('P4Preview.instagram');
  // P4 UI preview: a sample list name.
  const [list, setList] = useState('Instagram leads');
  return (
    <PreviewCard icon={Mail} title={t('email.title')} hint={t('email.hint')}>
      <div className="grid gap-2 sm:grid-cols-2">
        {EMAIL_TOOLS.map((tool) => (
          <div key={tool.id} className="flex flex-wrap items-center gap-3 rounded-xl border p-3">
            <span className={cn('flex size-9 shrink-0 items-center justify-center rounded-lg text-sm font-bold', tool.tint)} aria-hidden>{tool.name[0]}</span>
            <div className="min-w-[9rem] flex-1">
              <p className="text-sm font-medium text-foreground">{tool.name}</p>
              <p className="text-xs text-muted-foreground">{t('email.notConnected')}</p>
            </div>
            <Button variant="outline" className="rounded-full" onClick={() => toast.info(t('email.toast'))}>{t('email.connect')}</Button>
          </div>
        ))}
      </div>
      <label className="block space-y-1.5">
        <span className="text-sm font-medium text-foreground">{t('email.list')}</span>
        <Input value={list} onChange={(e) => setList(e.target.value)} className="rounded-xl bg-muted" />
      </label>
    </PreviewCard>
  );
}

export function GrowthToolsPreview() {
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      <FormsCard />
      <DigitalProductsCard />
      <EventsCard />
      <EmailToolsCard />
    </div>
  );
}

/** Instagram › Home: links to the preview pages that are not in the nav yet. */
export function InstagramPreviewLinks() {
  const t = useTranslations('P4Preview.instagram');
  const items = [
    { href: LINK_PAGE_PREVIEW_PATH, icon: Link2, title: t('home.linkPage'), body: t('home.linkPageBody') },
    { href: GROWTH_TOOLS_PREVIEW_PATH, icon: Rocket, title: t('home.growth'), body: t('home.growthBody') },
  ];
  return (
    <section className="space-y-3" aria-labelledby="ig-home-preview">
      <h2 id="ig-home-preview" className="flex items-center gap-2 text-sm font-semibold text-foreground">{t('home.title')}<PreviewPill /></h2>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {items.map(({ href, icon: Icon, title, body }) => (
          <Link key={href} href={href}
            className="group flex flex-col gap-2 rounded-xl border border-border bg-card p-4 transition-colors duration-150 hover:border-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <Icon className="h-5 w-5 text-primary" aria-hidden />
            <span className="text-sm font-semibold text-foreground">{title}</span>
            <span className="text-xs leading-relaxed text-muted-foreground">{body}</span>
            <span className="mt-auto inline-flex items-center gap-1 text-xs font-medium text-primary">
              {t('home.open')}<ArrowRight className="h-3 w-3 transition-transform group-hover:translate-x-0.5" aria-hidden />
            </span>
          </Link>
        ))}
      </div>
    </section>
  );
}
