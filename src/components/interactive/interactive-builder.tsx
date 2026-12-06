'use client';

import { useEffect, useState } from 'react';
import { ChevronRight, Minus, Plus } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { OptionSelect } from '@/components/ui/option-select';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import { slugify } from '@/components/flows/shared';
import { getT } from '@/lib/i18n/translate';
import { INTERACTIVE_LIMITS } from '@/lib/whatsapp/interactive-limits';
import {
  validateInteractivePayload,
  type InteractiveButtonsPayload,
  type InteractiveListPayload,
  type InteractiveMessagePayload,
} from '@/lib/whatsapp/interactive';
import { InteractiveListSheet, InteractivePreview } from './interactive-preview';
import { PhoneFrame } from '@/components/flows/phone-frame';
import { InteractiveMediaEditor } from './interactive-media-editor';
import { authFetch } from '@/lib/auth/client';

// The Apple look: grouped inset lists (one rounded card, rows split by hairlines),
// bare inputs inside the rows, a red minus to remove and a blue plus to add.
const GROUP = 'bg-muted ring-1 ring-black/[0.05] dark:bg-muted/60 dark:ring-white/[0.06] divide-border/70 divide-y overflow-hidden rounded-2xl';
const ROW = 'flex min-h-10 items-center gap-2.5 px-3 transition-colors focus-within:bg-black/[0.03] dark:focus-within:bg-white/[0.04]';
const BARE = 'h-10 min-w-0 flex-1 rounded-none border-0 !bg-transparent px-0 text-[13px] !shadow-none placeholder:text-muted-foreground focus-visible:ring-0 focus-visible:outline-none';
const COUNT = 'text-muted-foreground/70 shrink-0 text-[11px] tabular-nums';
const ADD_ROW = 'text-primary hover:bg-black/[0.04] dark:hover:bg-white/[0.05] focus-visible:bg-black/[0.04] dark:focus-visible:bg-white/[0.05] flex h-10 w-full items-center gap-2.5 px-3 text-[13px] font-medium outline-none transition-colors';

function RemoveDot({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} aria-label={label} title={label}
      className="grid size-[18px] shrink-0 place-items-center rounded-full bg-red-500 text-white transition-opacity outline-none hover:opacity-85 focus-visible:ring-2 focus-visible:ring-red-500/50">
      <Minus className="size-3" strokeWidth={3} aria-hidden />
    </button>
  );
}

function AddDot() {
  return (
    <span aria-hidden className="bg-primary text-primary-foreground grid size-[18px] shrink-0 place-items-center rounded-full">
      <Plus className="size-3" strokeWidth={3} />
    </span>
  );
}

interface ActionOptions {
  automations: { id: string; name: string; is_active: boolean }[];
  flows: { id: string; name: string; status: string }[];
}

// ------------------------------------------------------------
// Blank payload factories — used to seed a fresh builder and to
// switch kind without losing the shared body/header/footer.
// ------------------------------------------------------------

/**
 * Generate an id that doesn't collide with any already in use. A plain
 * count-based id (`btn_${length+1}`) regenerates an existing id after a
 * middle item is removed, which then trips the duplicate-id validator and
 * silently blocks sending. Increment past any taken id instead.
 */
function nextId(existing: string[], prefix: string): string {
  const taken = new Set(existing);
  let n = existing.length + 1;
  while (taken.has(`${prefix}${n}`)) n++;
  return `${prefix}${n}`;
}

export function blankButtonsPayload(): InteractiveButtonsPayload {
  return {
    kind: 'buttons',
    body: '',
    buttons: [{ id: 'btn_1', title: '' }],
  };
}

export function blankListPayload(): InteractiveListPayload {
  return {
    kind: 'list',
    body: '',
    button_label: getT('Interactive')('defaultListButton'),
    sections: [{ title: '', rows: [{ id: 'row_1', title: '' }] }],
  };
}

interface InteractiveBuilderProps {
  value: InteractiveMessagePayload;
  onChange: (payload: InteractiveMessagePayload) => void;
  /** Show the live WhatsApp-style preview beside the form. Default true. */
  showPreview?: boolean;
  /**
   * The simple layout (the inbox): the preview inside a phone beside the form, and the
   * header, footer and media folded under "More options" until opened or in use.
   */
  phone?: { title: string; subtitle: string };
}

/**
 * Controlled builder for a WhatsApp interactive message (reply buttons
 * or list). Enforces Meta's char limits inline (maxLength + counters)
 * and surfaces a single validation error via `validateInteractivePayload`
 * — the same check the server runs before sending. Shared by the inbox
 * composer, the automation Send node, and the quick-replies manager.
 */
export function InteractiveBuilder({
  value,
  onChange,
  showPreview = true,
  phone,
}: InteractiveBuilderProps) {
  const t = useTranslations('Interactive');
  const [advanced, setAdvanced] = useState(false);
  const [options, setOptions] = useState<ActionOptions>({
    automations: [],
    flows: [],
  });
  const [optionsState, setOptionsState] = useState<
    'idle' | 'loading' | 'ready' | 'error'
  >('loading');
  const [reload, setReload] = useState(0);
  const hasWorkflow =
    value.kind === 'buttons' &&
    value.buttons.some(
      (button) =>
        button.action?.type === 'automation' || button.action?.type === 'flow'
    );
  const needsOptions = advanced || hasWorkflow;
  useEffect(() => {
    if (!needsOptions) return;
    let cancelled = false;
    void authFetch('/api/quick-replies/options', { cache: 'no-store' })
      .then(async (res) => {
        if (!res.ok) throw new Error('Options unavailable');
        const data = (await res.json()) as ActionOptions;
        if (!cancelled) {
          setOptions({
            automations: data.automations.filter((a) => a.is_active),
            flows: data.flows.filter((f) => f.status === 'active'),
          });
          setOptionsState('ready');
        }
      })
      .catch(() => {
        if (!cancelled) setOptionsState('error');
      });
    return () => {
      cancelled = true;
    };
  }, [needsOptions, reload]);
  const targetNames = Object.fromEntries([
    ...options.automations.map((a) => [`automation:${a.id}`, a.name]),
    ...options.flows.map((f) => [`flow:${f.id}`, f.name]),
  ]);
  const validation = validateInteractivePayload(value);

  const setField = (patch: Partial<InteractiveMessagePayload>) =>
    onChange({ ...value, ...patch } as InteractiveMessagePayload);

  const switchKind = (kind: 'buttons' | 'list') => {
    if (kind === value.kind) return;
    const shared = {
      body: value.body,
      header: value.header,
      footer: value.footer,
      media: value.media,
    };
    onChange(
      kind === 'buttons'
        ? { ...blankButtonsPayload(), ...shared }
        : { ...blankListPayload(), ...shared }
    );
  };

  return (
    // Editor and preview sit side by side only when the SPACE WE WERE
    // GIVEN can hold both — a container query, not a viewport one. This
    // builder is embedded in places far narrower than the screen (an
    // automation step card, and a step nested in a condition branch is
    // narrower still); keying the split to `md:` meant a desktop
    // viewport forced a 280px preview column into a ~190px card and the
    // whole editor overflowed (issue #474).
    <div className="@container">
      <div className="flex flex-col gap-4 @2xl:flex-row">
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          {/* Kind toggle: a segmented control. */}
          <div role="tablist" className="bg-muted grid grid-cols-2 gap-0.5 rounded-xl p-1">
            <KindButton
              active={value.kind === 'buttons'}
              label={t('replyButtons')}
              onClick={() => switchKind('buttons')}
            />
            <KindButton
              active={value.kind === 'list'}
              label={t('list')}
              onClick={() => switchKind('list')}
            />
          </div>

          <Field
            label={t('body')}
            counter={`${value.body.length}/${INTERACTIVE_LIMITS.bodyMaxLength}`}
          >
            <Textarea
              value={value.body}
              maxLength={INTERACTIVE_LIMITS.bodyMaxLength}
              onChange={(e) => setField({ body: e.target.value })}
              placeholder={t('bodyPlaceholder')}
              className="text-foreground min-h-20 rounded-2xl border-0 px-3 py-2.5 text-[13px] !bg-muted ring-1 ring-black/[0.05] !shadow-none dark:!bg-muted/60 dark:ring-white/[0.06] placeholder:text-muted-foreground"
            />
          </Field>

          {/* Header, footer and media: shown inline, or (the simple layout) folded until needed. */}
          {phone ? (
            <details open={Boolean(value.header || value.footer || value.media) || undefined}
              className="group/more bg-muted ring-1 ring-black/[0.05] dark:bg-muted/60 dark:ring-white/[0.06] overflow-hidden rounded-2xl [&_summary::-webkit-details-marker]:hidden">
              <summary className="hover:bg-black/[0.04] dark:hover:bg-white/[0.05] focus-visible:bg-black/[0.04] dark:focus-visible:bg-white/[0.05] flex h-10 cursor-pointer list-none items-center gap-2 px-3 text-[13px] font-medium transition-colors outline-none select-none">
                <span className="min-w-0 flex-1 truncate">{t('moreOptions')}</span>
                <ChevronRight className="text-muted-foreground size-4 transition-transform duration-150 group-open/more:rotate-90" aria-hidden />
              </summary>
              <div className="divide-border/60 border-border/60 divide-y border-t">
                <label className={ROW}>
                  <span className="text-muted-foreground w-20 shrink-0 text-[13px]">{t('headerShort')}</span>
                  <Input
                    value={value.header ?? ''}
                    maxLength={INTERACTIVE_LIMITS.headerTextMaxLength}
                    onChange={(e) => setField({ header: e.target.value })}
                    placeholder={t('optional')}
                    className={BARE}
                  />
                  <span className={COUNT}>{(value.header ?? '').length}/{INTERACTIVE_LIMITS.headerTextMaxLength}</span>
                </label>
                <label className={ROW}>
                  <span className="text-muted-foreground w-20 shrink-0 text-[13px]">{t('footerShort')}</span>
                  <Input
                    value={value.footer ?? ''}
                    maxLength={INTERACTIVE_LIMITS.footerMaxLength}
                    onChange={(e) => setField({ footer: e.target.value })}
                    placeholder={t('optional')}
                    className={BARE}
                  />
                  <span className={COUNT}>{(value.footer ?? '').length}/{INTERACTIVE_LIMITS.footerMaxLength}</span>
                </label>
              </div>
              <div className="border-border/60 flex flex-col gap-2 border-t p-2">

              <InteractiveMediaEditor
                value={value.media}
                onChange={(media) => setField({ media })}
              />
              {value.media &&
                (value.media.type === 'location' || value.kind === 'list') && (
                  <p className="text-muted-foreground text-xs">
                    {t('separateMediaHint')}
                  </p>
                )}
              {value.kind === 'buttons' &&
                value.media &&
                value.media.type !== 'location' && (
                  <p className="text-muted-foreground text-xs">
                    {t('mediaHeaderHint')}
                  </p>
                )}

              </div>
            </details>
          ) : (
            <>
          <div className="grid grid-cols-2 gap-2">
            <Field
              label={t('header')}
              counter={`${(value.header ?? '').length}/${INTERACTIVE_LIMITS.headerTextMaxLength}`}
            >
              <Input
                value={value.header ?? ''}
                maxLength={INTERACTIVE_LIMITS.headerTextMaxLength}
                onChange={(e) => setField({ header: e.target.value })}
                className="bg-muted/60 text-foreground h-9 rounded-xl border-transparent text-[13px]"
              />
            </Field>
            <Field
              label={t('footer')}
              counter={`${(value.footer ?? '').length}/${INTERACTIVE_LIMITS.footerMaxLength}`}
            >
              <Input
                value={value.footer ?? ''}
                maxLength={INTERACTIVE_LIMITS.footerMaxLength}
                onChange={(e) => setField({ footer: e.target.value })}
                className="bg-muted/60 text-foreground h-9 rounded-xl border-transparent text-[13px]"
              />
            </Field>
          </div>

          <InteractiveMediaEditor
            value={value.media}
            onChange={(media) => setField({ media })}
          />
          {value.media &&
            (value.media.type === 'location' || value.kind === 'list') && (
              <p className="text-muted-foreground text-xs">
                {t('separateMediaHint')}
              </p>
            )}
          {value.kind === 'buttons' &&
            value.media &&
            value.media.type !== 'location' && (
              <p className="text-muted-foreground text-xs">
                {t('mediaHeaderHint')}
              </p>
            )}

            </>
          )}

          {value.kind === 'buttons' ? (
            <ButtonsEditor
              value={value}
              onChange={onChange}
              advanced={advanced}
              options={options}
              optionsState={optionsState}
              retry={() => {
                setOptionsState('loading');
                setReload((n) => n + 1);
              }}
            />
          ) : (
            <ListEditor value={value} onChange={onChange} advanced={advanced} />
          )}

          <label className={cn(GROUP, ROW, 'cursor-pointer')}>
            <span className="min-w-0 flex-1 text-[13px]">{t('showIds')}</span>
            <Switch
              checked={advanced}
              onCheckedChange={(checked) => {
                if (checked && !needsOptions)
                  setOptionsState('loading');
                setAdvanced(checked);
              }}
            />
          </label>

          {!validation.ok && (
            <p className="text-xs text-red-400">{validation.error}</p>
          )}
        </div>

        {showPreview && phone && (
          // The phone, as in the Instagram tools: the message as the customer will see it.
          <div className="flex shrink-0 justify-center @2xl:sticky @2xl:top-0 @2xl:w-[252px] @2xl:self-start">
            <PhoneFrame channel="whatsapp" title={phone.title} subtitle={phone.subtitle}
              className="h-[min(430px,calc(64vh-4px))] w-[248px] rounded-[34px] border-[8px]"
              footerClassName="flex max-h-[55%] min-h-0 flex-col border-0 p-0"
              footer={value.kind === 'list' ? <InteractiveListSheet payload={value} rowLabel={t('rowTitlePlaceholder')} /> : undefined}>
              <InteractivePreview
                payload={value}
                labels={{
                  body: t('previewBody'),
                  button: t('previewButton'),
                  menu: t('previewMenu'),
                  link: t('openLink'),
                  automation: t('existingAutomation'),
                  flow: t('existingFlow'),
                  location: t('mediaLocation'),
                  file: t('mediaFile'),
                  image: t('mediaImage'),
                  video: t('mediaVideo'),
                }}
                targetNames={targetNames}
              />
            </PhoneFrame>
          </div>
        )}
        {showPreview && !phone && (
          <div className="flex shrink-0 flex-col gap-1.5 @2xl:w-[280px]">
            <span className="text-muted-foreground px-1 text-[11px] font-semibold tracking-wide uppercase">
              {t('preview')}
            </span>
            <div className="bg-muted/60 rounded-2xl p-3">
              <InteractivePreview
                payload={value}
                labels={{
                  body: t('previewBody'),
                  button: t('previewButton'),
                  menu: t('previewMenu'),
                  link: t('openLink'),
                  automation: t('existingAutomation'),
                  flow: t('existingFlow'),
                  location: t('mediaLocation'),
                  file: t('mediaFile'),
                  image: t('mediaImage'),
                  video: t('mediaVideo'),
                }}
                targetNames={targetNames}
              />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------
// Buttons editor
// ------------------------------------------------------------

function ButtonsEditor({
  value,
  onChange,
  advanced,
  options,
  optionsState,
  retry,
}: {
  value: InteractiveButtonsPayload;
  onChange: (p: InteractiveMessagePayload) => void;
  advanced: boolean;
  options: ActionOptions;
  optionsState: 'idle' | 'loading' | 'ready' | 'error';
  retry: () => void;
}) {
  const t = useTranslations('Interactive');
  const buttons = value.buttons;
  const update = (
    idx: number,
    patch: Partial<InteractiveButtonsPayload['buttons'][number]>
  ) =>
    onChange({
      ...value,
      buttons: buttons.map((b, i) => (i === idx ? { ...b, ...patch } : b)),
    });
  const add = () =>
    onChange({
      ...value,
      buttons: [
        ...buttons,
        {
          id: nextId(
            buttons.map((b) => b.id),
            'btn_'
          ),
          title: '',
        },
      ],
    });
  const remove = (idx: number) =>
    onChange({ ...value, buttons: buttons.filter((_, i) => i !== idx) });

  return (
    <div>
      <label className="text-muted-foreground mb-1.5 block px-1 text-[11px] font-semibold tracking-wide uppercase">
        {t('buttonsCount', {
          count: buttons.length,
          max: INTERACTIVE_LIMITS.maxButtons,
        })}
      </label>
      <div className={GROUP}>
        {buttons.map((b, i) => (
          <div key={i} className="flex min-w-0 flex-col">
            <div className={ROW}>
              {buttons.length > 1 && <RemoveDot label={t('removeButton')} onClick={() => remove(i)} />}
              {advanced && (
                <Input
                  value={b.id}
                  onChange={(e) =>
                    update(i, { id: slugify(e.target.value, `btn_${i + 1}`) })
                  }
                  placeholder={t('idPlaceholder')}
                  className="h-7 w-24 shrink-0 rounded-md border-0 !bg-card px-2 font-mono text-[11px] !shadow-none"
                />
              )}
              <Input
                value={b.title}
                maxLength={INTERACTIVE_LIMITS.buttonTitleMaxLength}
                onChange={(e) => update(i, { title: e.target.value })}
                placeholder={t('buttonLabelPlaceholder')}
                className={BARE}
              />
              <span className={COUNT}>
                {b.title.length}/{INTERACTIVE_LIMITS.buttonTitleMaxLength}
              </span>
            </div>
            {advanced && (
              <div className="flex flex-col gap-2 px-3 pb-3">
                <div className="text-muted-foreground flex flex-col gap-1 text-[11px]">
                  <span aria-hidden>{t('buttonAction')}</span>
                  <OptionSelect
                    aria-label={t('buttonAction')}
                    value={b.action?.type ?? 'reply'}
                    onValueChange={(type) => {
                      update(i, {
                        action:
                          type === 'reply'
                            ? undefined
                            : type === 'url'
                              ? { type, url: '' }
                              : {
                                  type: type as 'automation' | 'flow',
                                  targetId: '',
                                },
                      });
                    }}
                    options={[
                      { value: 'reply', label: t('replyOnly') },
                      { value: 'url', label: t('linkAction') },
                      { value: 'automation', label: t('existingAutomation') },
                      { value: 'flow', label: t('existingFlow') },
                    ]}
                  />
                </div>
                {b.action?.type === 'url' && (
                  <Input
                    aria-label={t('buttonUrl')}
                    placeholder="https://example.com"
                    value={b.action.url}
                    onChange={(e) =>
                      update(i, {
                        action: { type: 'url', url: e.target.value },
                      })
                    }
                  />
                )}
                {(b.action?.type === 'automation' ||
                  b.action?.type === 'flow') &&
                  (() => {
                    const action = b.action;
                    const targets =
                      action.type === 'automation'
                        ? options.automations
                        : options.flows;
                    const unavailable =
                      action.targetId &&
                      !targets.some((target) => target.id === action.targetId);
                    return (
                      <>
                        <OptionSelect
                          aria-label={t('selectTarget')}
                          value={action.targetId}
                          disabled={optionsState !== 'ready'}
                          onValueChange={(targetId) =>
                            update(i, {
                              action: {
                                type: action.type,
                                targetId,
                              },
                            })
                          }
                          options={[
                            { value: '', label: t('selectTarget') },
                            ...(unavailable
                              ? [{
                                  value: action.targetId,
                                  label: optionsState === 'loading'
                                    ? t('loadingTargets')
                                    : t('unavailableTarget'),
                                }]
                              : []),
                            ...targets.map((target) => ({ value: target.id, label: target.name })),
                          ]}
                        />
                        {optionsState === 'loading' && (
                          <p
                            role="status"
                            className="text-muted-foreground text-xs"
                          >
                            {t('loadingTargets')}
                          </p>
                        )}
                        {optionsState === 'error' && (
                          <div role="alert" className="text-xs text-red-400">
                            {t('targetsFailed')}{' '}
                            <button
                              type="button"
                              onClick={retry}
                              className="underline"
                            >
                              {t('retryTargets')}
                            </button>
                          </div>
                        )}
                        {optionsState === 'ready' && !targets.length && (
                          <p className="text-muted-foreground text-xs">
                            {t('noTargets')}
                          </p>
                        )}
                        {optionsState === 'ready' && unavailable && (
                          <p role="alert" className="text-xs text-red-400">
                            {t('unavailableTarget')}
                          </p>
                        )}
                      </>
                    );
                  })()}
              </div>
            )}
          </div>
        ))}
        {buttons.length < INTERACTIVE_LIMITS.maxButtons && (
          <button type="button" onClick={add} className={ADD_ROW}>
            <AddDot />
            {t('addButton')}
          </button>
        )}
      </div>
      {buttons.some((button) => button.action?.type === 'url') && (
        <p className="text-muted-foreground mt-1.5 px-1 text-[11px]">
          {t('urlButtonConstraint')}
        </p>
      )}
    </div>
  );
}

// ------------------------------------------------------------
// List editor
// ------------------------------------------------------------

function ListEditor({
  value,
  onChange,
  advanced,
}: {
  value: InteractiveListPayload;
  onChange: (p: InteractiveMessagePayload) => void;
  advanced: boolean;
}) {
  const t = useTranslations('Interactive');
  const sections = value.sections;
  const totalRows = sections.reduce((n, s) => n + s.rows.length, 0);
  const allRowIds = () => sections.flatMap((s) => s.rows.map((r) => r.id));

  const updateSection = (
    sIdx: number,
    patch: Partial<InteractiveListPayload['sections'][number]>
  ) =>
    onChange({
      ...value,
      sections: sections.map((s, i) => (i === sIdx ? { ...s, ...patch } : s)),
    });
  const updateRow = (
    sIdx: number,
    rIdx: number,
    patch: Partial<InteractiveListPayload['sections'][number]['rows'][number]>
  ) =>
    onChange({
      ...value,
      sections: sections.map((s, i) =>
        i === sIdx
          ? {
              ...s,
              rows: s.rows.map((r, j) => (j === rIdx ? { ...r, ...patch } : r)),
            }
          : s
      ),
    });
  const addRow = (sIdx: number) =>
    onChange({
      ...value,
      sections: sections.map((s, i) =>
        i === sIdx
          ? {
              ...s,
              rows: [...s.rows, { id: nextId(allRowIds(), 'row_'), title: '' }],
            }
          : s
      ),
    });
  const removeRow = (sIdx: number, rIdx: number) =>
    onChange({
      ...value,
      sections: sections.map((s, i) =>
        i === sIdx ? { ...s, rows: s.rows.filter((_, j) => j !== rIdx) } : s
      ),
    });
  const addSection = () =>
    onChange({
      ...value,
      sections: [
        ...sections,
        { title: '', rows: [{ id: nextId(allRowIds(), 'row_'), title: '' }] },
      ],
    });
  const removeSection = (sIdx: number) =>
    onChange({ ...value, sections: sections.filter((_, i) => i !== sIdx) });

  return (
    <div className="flex flex-col gap-3">
      <label className={cn(GROUP, ROW)}>
        <span className="text-muted-foreground shrink-0 text-[13px]">{t('listButtonLabel')}</span>
        <Input
          value={value.button_label}
          maxLength={INTERACTIVE_LIMITS.buttonTitleMaxLength}
          onChange={(e) => onChange({ ...value, button_label: e.target.value })}
          className={cn(BARE, 'text-right font-medium')}
        />
        <span className={COUNT}>{value.button_label.length}/{INTERACTIVE_LIMITS.buttonTitleMaxLength}</span>
      </label>

      <p className="text-muted-foreground -mb-1.5 px-1 text-[11px] font-semibold tracking-wide uppercase">
        {t('rowsCount', {
          count: totalRows,
          max: INTERACTIVE_LIMITS.maxListRowsTotal,
        })}
      </p>

      {sections.map((section, sIdx) => (
        <div key={sIdx} className="flex flex-col gap-1">
          {/* The section title sits above its rows, like a grouped-list header. */}
          <div className="flex items-center gap-2 px-1">
            <Input
              value={section.title ?? ''}
              onChange={(e) => updateSection(sIdx, { title: e.target.value })}
              placeholder={t('sectionTitlePlaceholder')}
              aria-label={t('sectionTitlePlaceholder')}
              className="text-muted-foreground placeholder:text-muted-foreground h-7 min-w-0 flex-1 rounded-md border-0 !bg-transparent px-1 text-[11px] font-semibold tracking-wide uppercase !shadow-none focus-visible:!bg-muted/60 focus-visible:ring-0"
            />
            {sections.length > 1 && (
              <button type="button" onClick={() => removeSection(sIdx)}
                className="text-[12px] font-medium text-red-500 outline-none hover:underline focus-visible:underline">
                {t('removeSection')}
              </button>
            )}
          </div>
          <div className={GROUP}>
            {section.rows.map((row, rIdx) => (
              <div key={rIdx} className={cn(ROW, 'items-start py-1')}>
                {totalRows > 1 && <span className="pt-2.5"><RemoveDot label={t('removeRow')} onClick={() => removeRow(sIdx, rIdx)} /></span>}
                <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  {advanced && (
                    <Input
                      value={row.id}
                      onChange={(e) =>
                        updateRow(sIdx, rIdx, {
                          id: slugify(e.target.value, `row_${rIdx + 1}`),
                        })
                      }
                      placeholder={t('idPlaceholder')}
                      className="h-7 w-24 shrink-0 rounded-md border-0 !bg-card px-2 font-mono text-[11px] !shadow-none"
                    />
                  )}
                  <Input
                    value={row.title}
                    maxLength={INTERACTIVE_LIMITS.listRowTitleMaxLength}
                    onChange={(e) =>
                      updateRow(sIdx, rIdx, { title: e.target.value })
                    }
                    placeholder={t('rowTitlePlaceholder')}
                    className={cn(BARE, 'h-8 font-medium')}
                  />
                  <span className={COUNT}>
                    {row.title.length}/{INTERACTIVE_LIMITS.listRowTitleMaxLength}
                  </span>
                </div>
                <Input
                  value={row.description ?? ''}
                  maxLength={INTERACTIVE_LIMITS.listRowDescriptionMaxLength}
                  onChange={(e) =>
                    updateRow(sIdx, rIdx, { description: e.target.value })
                  }
                  placeholder={t('rowDescriptionPlaceholder')}
                  className={cn(BARE, 'text-muted-foreground -mt-1 h-7 text-[12px]')}
                />
                </div>
              </div>
            ))}
            {totalRows < INTERACTIVE_LIMITS.maxListRowsTotal && (
              <button type="button" onClick={() => addRow(sIdx)} className={ADD_ROW}>
                <AddDot />
                {t('addRow')}
              </button>
            )}
          </div>
        </div>
      ))}

      {sections.length < INTERACTIVE_LIMITS.maxListSections &&
        totalRows < INTERACTIVE_LIMITS.maxListRowsTotal && (
          <Button variant="ghost" size="sm" onClick={addSection} className="text-primary hover:bg-primary/10 hover:text-primary self-start rounded-full">
            <Plus className="h-3.5 w-3.5" />
            {t('addSection')}
          </Button>
        )}
    </div>
  );
}

// ------------------------------------------------------------
// Small presentational helpers
// ------------------------------------------------------------

function KindButton({
  active,
  label,
  onClick,
}: {
  active: boolean;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      role="tab"
      aria-selected={active}
      className={cn(
        'h-8 rounded-lg px-3 text-[13px] font-medium transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
        active
          ? 'bg-card text-foreground shadow-sm'
          : 'text-muted-foreground hover:text-foreground'
      )}
    >
      {label}
    </button>
  );
}

function Field({
  label,
  counter,
  children,
}: {
  label: string;
  counter?: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <div className="mb-1 flex items-center justify-between px-1">
        <label className="text-muted-foreground text-[11px] font-semibold tracking-wide uppercase">{label}</label>
        {counter && (
          <span className="text-muted-foreground/70 text-[11px] tabular-nums">{counter}</span>
        )}
      </div>
      {children}
    </div>
  );
}
