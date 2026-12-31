'use client';

import { useEffect, useMemo, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';
import { Loader2, Plus, Upload, X } from 'lucide-react';
import { authFetch } from '@/lib/auth/client';
import { useFeature } from '@/hooks/use-feature';
import {
  uploadAccountMedia,
  MEDIA_MAX_BYTES_BY_KIND,
} from '@/lib/storage/upload-media';
import {
  MEDIA_HEADER_SPECS,
  isMediaHeaderKind,
  type MediaHeaderKind,
} from '@/lib/whatsapp/media-header-types';
import {
  extractVariableIndices,
  TEMPLATE_KINDS,
  TEMPLATE_LIMITS,
} from '@/lib/whatsapp/template-validators';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { cn } from '@/lib/utils';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { isProductTemplateKind, PRODUCT_TEMPLATE_LIMITS } from '@/lib/whatsapp/product-templates';
import type { MessageTemplate, TemplateButton, TemplateKind } from '@/types';
import { callHoursPublicEnabled } from '@/lib/whatsapp/calling/flag';
import { TEMPLATE_TTL_PRESETS, templateTtlUiEnabled } from '@/lib/whatsapp/template-ttl';
import { formatTtl } from './template-ttl-note';
import { checkTemplateStructure, type TemplateToolAction } from '@/lib/whatsapp/template-ai';
import {
  TemplateCategoryHint,
  TemplateRewriteBar,
  TemplateStructureList,
  useTemplateAiTools,
} from './template-ai-tools';
import { TemplateLanguageSelect } from './template-language-select';
import { TemplatePhonePreview } from './template-phone-preview';
import { loadFailed, stillLoading, usePublishedForms } from '@/components/flows/forms/use-pickers';
import { metaScreenId } from '@/lib/whatsapp/forms/definition';
import {
  BUTTON_TYPES_BY_KIND,
  buttonTypesFor,
  CARD_BUTTON_TYPES,
  CATEGORIES_BY_KIND,
  HEADER_FORMATS_BY_KIND,
  addCard,
  addCardButton,
  canRemoveCard,
  emptyButton,
  hasLibraryPlaceholder,
  maxButtonsFor,
  patchButton,
  previewFromForm,
  removeCard,
  templateFormChanged,
  removeCardButton,
  resizeSamples,
  setCardButtonType,
  templatePayloadFromForm,
  withTemplateKind,
  type ButtonPatch,
  type CardForm,
  type HeaderFormat,
  type TemplateFormData,
} from './template-manager-helpers';

const inputCls =
  'bg-foreground/[0.04] border-transparent text-foreground placeholder:text-muted-foreground dark:bg-foreground/[0.06]';
/** A row's control: no box of its own, its value at the row's end, as in iOS Settings. */
const rowInput = 'border-transparent bg-transparent text-end shadow-none placeholder:text-muted-foreground dark:bg-transparent';
const rowSelect = 'ms-auto w-auto max-w-full border-transparent bg-transparent text-foreground shadow-none hover:bg-foreground/[0.04] dark:bg-transparent';

export interface TemplateEditorDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Starting values; the parent remounts the dialog (via `key`) per open. */
  initial: TemplateFormData;
  /** A submitted template changed through PATCH; null otherwise. */
  editingId: string | null;
  /** A local draft row that Save draft updates and Submit submits by id. */
  draftId: string | null;
  /** The edited template's status: an approved one is asked about before it goes back to review. */
  editingStatus?: MessageTemplate['status'];
  /** Refetch the list; resolves to the fresh rows. */
  onRefresh: () => Promise<MessageTemplate[]>;
  /** The number (and so the WABA) a new template is submitted to; absent or null is the default number. */
  whatsappConfigId?: string | null;
  /** Offer the one-tap autofill code (v3.1-d); a stored one-tap template shows its settings either way. */
  oneTapEnabled?: boolean;
  /** Offer the product templates (backlog 75); a stored one shows its kind either way. */
  productsEnabled?: boolean;
  /** The AI writer filled this in: a saved draft is marked as made by the AI. */
  fromAi?: boolean;
}

/**
 * Create / edit dialog for every template kind, with a live preview.
 * Save draft stores the template locally (POST /draft); Submit sends it
 * to Meta (POST /submit, by id for a saved draft) or, for an already
 * submitted template, edits it (PATCH /[id]). Nothing is submitted
 * without the user pressing Submit.
 */
export function TemplateEditorDialog({
  open,
  onOpenChange,
  initial,
  editingId,
  draftId: initialDraftId,
  editingStatus,
  onRefresh,
  whatsappConfigId = null,
  oneTapEnabled = false,
  productsEnabled = false,
  fromAi = false,
}: TemplateEditorDialogProps) {
  const t = useTranslations('Settings.templates');
  const categoryLabel = (category: string) =>
    t.has(`categoryLabels.${category}`) ? t(`categoryLabels.${category}`) : category;

  const [form, setForm] = useState<TemplateFormData>(initial);
  // What was last saved (or opened); closing with anything else asks first.
  const [savedForm, setSavedForm] = useState<TemplateFormData>(initial);
  const [confirmClose, setConfirmClose] = useState(false);
  const [confirmApproved, setConfirmApproved] = useState(false);
  const dirty = templateFormChanged(savedForm, form);
  const [draftId, setDraftId] = useState<string | null>(initialDraftId);
  const [busy, setBusy] = useState<'submit' | 'draft' | null>(null);
  const canSubmit = useFeature('templates.submit');
  // Which media slot is uploading: 'header' or a card index.
  const [uploading, setUploading] = useState<'header' | number | null>(null);
  const headerFileRef = useRef<HTMLInputElement>(null);

  const kind = form.template_kind;
  const isEdit = editingId !== null;

  // Sample rows follow the {{n}} variables actually typed.
  const bodyVarCount = useMemo(
    () => extractVariableIndices(form.body_text).length,
    [form.body_text],
  );
  const headerVarCount =
    form.header_format === 'text' ? extractVariableIndices(form.header_content).length : 0;
  const bodySamples = resizeSamples(form.body_samples, bodyVarCount);

  const preview = useMemo(() => previewFromForm(form), [form]);

  // AI help (v3.1-e): nothing below shows or runs while the deployment switch is off.
  const aiTools = useTemplateAiTools(open);
  const [rewriting, setRewriting] = useState<TemplateToolAction | null>(null);
  const [undoBody, setUndoBody] = useState<string | null>(null);
  const [confirmStructure, setConfirmStructure] = useState(false);
  // The form (as JSON) whose issues the user chose to submit anyway; any edit asks again.
  const [structureAckFor, setStructureAckFor] = useState<string | null>(null);
  const structureIssues = useMemo(() => {
    if (!aiTools) return [];
    const samples = (text: string, values: string[]) => resizeSamples(values, extractVariableIndices(text).length);
    return checkTemplateStructure({
      kind: form.template_kind,
      body_text: form.body_text,
      body_samples: samples(form.body_text, form.body_samples),
      ...(form.header_format === 'text'
        ? { header_text: form.header_content, header_sample: form.header_sample }
        : {}),
      cards: form.cards.map((c) => ({ body_text: c.body_text, body_samples: samples(c.body_text, c.body_samples) })),
    });
  }, [aiTools, form]);

  // Leaving the page (reload, closing the tab) with unsaved changes asks the browser's own question.
  useEffect(() => {
    if (!open || !dirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [open, dirty]);

  /** Close, or ask first when something would be lost. */
  function requestClose() {
    // Nothing unsaved (including just after Save draft, while the list still refreshes): close at once.
    if (dirty && busy === null) setConfirmClose(true);
    else onOpenChange(false);
  }

  function patch(p: Partial<TemplateFormData>) {
    setForm((prev) => ({ ...prev, ...p }));
  }

  function patchCard(index: number, p: Partial<CardForm>) {
    setForm((prev) => ({
      ...prev,
      cards: prev.cards.map((c, i) => (i === index ? { ...c, ...p } : c)),
    }));
  }

  // Per-kind copy for the file picker, as explicit key maps so the
  // catalogue scanner can see every key.
  const uploadLabelKey = {
    image: 'uploadImage',
    video: 'uploadVideo',
    document: 'uploadDocument',
  } as const;
  const uploadHintKey = {
    image: 'uploadHint',
    video: 'uploadHintVideo',
    document: 'uploadHintDocument',
  } as const;
  const invalidTypeKey = {
    image: 'toastInvalidImage',
    video: 'toastInvalidVideo',
    document: 'toastInvalidDocument',
  } as const;

  /**
   * Upload a header (or carousel card) file to the account-scoped
   * chat-media bucket and return its public URL. The submit route turns
   * that URL into a Meta Resumable-Upload handle.
   */
  async function uploadMedia(
    file: File,
    mediaKind: MediaHeaderKind,
    slot: 'header' | number,
  ): Promise<string | null> {
    if (!MEDIA_HEADER_SPECS[mediaKind].mimeTypes.includes(file.type)) {
      toast.error(t(invalidTypeKey[mediaKind]));
      return null;
    }
    // The chat-media bucket's ceiling, which is below Meta's document cap.
    const maxBytes = MEDIA_MAX_BYTES_BY_KIND[mediaKind];
    if (file.size > maxBytes) {
      toast.error(
        t('toastMediaTooLarge', {
          size: (file.size / 1024 / 1024).toFixed(1),
          max: Math.round(maxBytes / 1024 / 1024),
        }),
      );
      return null;
    }
    setUploading(slot);
    try {
      const { publicUrl } = await uploadAccountMedia('chat-media', file);
      toast.success(t('toastUploadSuccess'));
      return publicUrl;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('toastUploadFailed'));
      return null;
    } finally {
      setUploading(null);
    }
  }

  async function saveDraft() {
    setBusy('draft');
    try {
      const res = await authFetch('/api/whatsapp/templates/draft', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...templatePayloadFromForm(form),
          ...(draftId ? { id: draftId } : {}),
          ...(fromAi ? { from_ai: true } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || t('draftSaveFailedHttp', { status: res.status }));
      }
      if (data?.template?.id) setDraftId(data.template.id);
      setSavedForm(form);
      toast.success(t('toastDraftSaved'));
      await onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('toastSubmitFailed'));
    } finally {
      setBusy(null);
    }
  }

  async function submit() {
    setBusy('submit');
    const payload = templatePayloadFromForm(form);
    try {
      const url = isEdit
        ? `/api/whatsapp/templates/${editingId}`
        : '/api/whatsapp/templates/submit';
      const res = await authFetch(url, {
        method: isEdit ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...payload,
          ...(!isEdit && draftId ? { id: draftId } : {}),
          ...(!isEdit && whatsappConfigId ? { whatsapp_config_id: whatsappConfigId } : {}),
          ...(!isEdit && fromAi ? { from_ai: true } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        // A failed Meta submit is kept as a draft row; pick it up so the
        // next Save draft / Submit updates that row instead of clashing.
        if (!isEdit && !draftId) {
          const rows = await onRefresh().catch(() => []);
          const kept = rows.find(
            (r) =>
              r.name === payload.name &&
              r.language === payload.language &&
              !r.meta_template_id,
          );
          if (kept) setDraftId(kept.id);
        }
        throw new Error(
          data?.error ||
            t(isEdit ? 'editFailedHttp' : 'submitFailedHttp', { status: res.status }),
        );
      }
      // Refresh first, then close, so reopening never shows a stale list.
      await onRefresh();
      toast.success(
        data.dry_run
          ? isEdit
            ? t('toastSaveEditDry')
            : t('toastSaveNewDry')
          : isEdit
            ? t('toastSubmitEditSuccess')
            : t('toastSubmitNewSuccess'),
      );
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('toastSubmitFailed'));
    } finally {
      setBusy(null);
    }
  }

  /** Submit, or first the question about an approved template. */
  async function submitOrAsk() {
    if (isEdit && editingStatus === 'APPROVED' && templateTtlUiEnabled()) setConfirmApproved(true);
    else await submit();
  }

  const headerMediaKind: MediaHeaderKind | null = isMediaHeaderKind(form.header_format)
    ? form.header_format
    : null;
  const headerFormats = HEADER_FORMATS_BY_KIND[kind];
  const categories = CATEGORIES_BY_KIND[kind].includes(form.category)
    ? CATEGORIES_BY_KIND[kind]
    : [...CATEGORIES_BY_KIND[kind], form.category];
  const maxButtons = maxButtonsFor(kind);
  const maxBody = kind === 'limited_time_offer' ? TEMPLATE_LIMITS.ltoBodyMaxLength
    : kind === 'product' ? PRODUCT_TEMPLATE_LIMITS.productBody : TEMPLATE_LIMITS.bodyMaxLength;
  const headerLabel: Record<HeaderFormat, string> = {
    none: t('headerNone'),
    text: t('headerText'),
    image: t('headerImage'),
    video: t('headerVideo'),
    document: t('headerDocument'),
    location: t('headerLocation'),
  };
  const kindLabel: Record<TemplateKind, string> = {
    standard: t('kinds.standard'),
    carousel: t('kinds.carousel'),
    authentication: t('kinds.authentication'),
    limited_time_offer: t('kinds.limited_time_offer'),
    product: t('kinds.product'),
    product_list: t('kinds.product_list'),
    catalog: t('kinds.catalog'),
  };
  const kindHint: Record<TemplateKind, string> = {
    standard: t('kindHints.standard'),
    carousel: t('kindHints.carousel'),
    authentication: t('kindHints.authentication'),
    limited_time_offer: t('kindHints.limited_time_offer'),
    product: t('kindHints.product'),
    product_list: t('kindHints.product_list'),
    catalog: t('kindHints.catalog'),
  };

  return (
    <>
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : requestClose())}>
      <DialogContent data-support-area="campaigns.templates.editor" className="bg-popover border-border flex h-[94dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-5xl">
        <DialogHeader className="border-separator shrink-0 border-b px-5 py-3.5">
          <DialogTitle className="text-[17px] font-semibold text-popover-foreground">
            {isEdit ? t('dialogEditTitle') : draftId ? t('dialogDraftTitle') : t('dialogNewTitle')}
          </DialogTitle>
          <DialogDescription className="sr-only">
            {isEdit ? t('dialogEditDesc') : t('dialogNewDesc')}
          </DialogDescription>
        </DialogHeader>

        <div className="slim-scroll flex min-h-0 flex-1 flex-col overflow-y-auto lg:flex-row lg:overflow-hidden">
          <div data-support-area="campaigns.templates.editor.form" className="slim-scroll min-w-0 flex-1 space-y-6 p-5 lg:overflow-y-auto">
            <div className="space-y-2">
              <SegmentedControl
                aria-label={t('templateKind')}
                value={kind}
                onValueChange={(k) => {
                  setForm((prev) => withTemplateKind(prev, k));
                  setUndoBody(null);
                }}
                options={TEMPLATE_KINDS.filter((k) => k === kind || productsEnabled || !isProductTemplateKind(k)).map((k) => ({ value: k, label: kindLabel[k], disabled: (isEdit && kind !== k) || rewriting !== null }))}
              />
              <p className="px-1 text-xs text-muted-foreground">{isEdit ? t('kindFixed') : kindHint[kind]}</p>
            </div>

            <Group>
              <Row label={t('templateName')} htmlFor="template-name" hint={isEdit ? t('nameFixed') : t('nameHint')}>
                <Input
                  id="template-name"
                  placeholder={t('namePlaceholder')}
                  value={form.name}
                  onChange={(e) => patch({ name: e.target.value })}
                  disabled={isEdit}
                  className={rowInput}
                />
              </Row>
              <Row label={t('category')}>
                <Select
                  value={form.category}
                  onValueChange={(val) => {
                    if (val) patch({ category: val as MessageTemplate['category'], ttl_seconds: null });
                  }}
                  disabled={categories.length < 2}
                >
                  <SelectTrigger aria-label={t('category')} className={rowSelect}>
                    <SelectValue>{categoryLabel(form.category)}</SelectValue>
                  </SelectTrigger>
                  <SelectContent className="bg-popover border-border">
                    {categories.map((cat) => (
                      <SelectItem key={cat} value={cat}>
                        {categoryLabel(cat)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Row>
              {aiTools && kind === 'standard' && (
                <div className="px-4 py-2 empty:hidden">
                  <TemplateCategoryHint
                    body={{
                      body_text: form.body_text,
                      ...(form.header_format === 'text' ? { header_text: form.header_content } : {}),
                      footer_text: form.footer_text,
                      buttons: form.buttons.map((b) => b.text),
                    }}
                    category={form.category}
                    categories={categories}
                    categoryLabel={categoryLabel}
                    disabled={busy !== null || rewriting !== null}
                    onUse={(category) => patch({ category, ttl_seconds: null })}
                  />
                </div>
              )}
              <Row label={t('language')} htmlFor="template-language" hint={isEdit ? t('langFixed') : undefined}>
                {isEdit ? (
                  <Input id="template-language" value={form.language} disabled className={rowInput} />
                ) : (
                  <TemplateLanguageSelect
                    id="template-language"
                    value={form.language}
                    disabled={rewriting !== null}
                    onChange={(code) => patch({ language: code })}
                    className={rowSelect}
                  />
                )}
              </Row>
              {templateTtlUiEnabled() && (
                <TtlField
                  // An edit does not move a marketing template to another category at Meta.
                  category={isEdit && initial.category === 'Marketing' ? 'Marketing' : form.category}
                  value={form.ttl_seconds}
                  onChange={(ttl_seconds) => patch({ ttl_seconds })}
                />
              )}
            </Group>

            {kind === 'authentication' ? (
              <AuthFields form={form} patch={patch} oneTapEnabled={oneTapEnabled || initial.auth_otp_type === 'ONE_TAP'} />
            ) : (
              <>
                {kind === 'limited_time_offer' && <LtoFields form={form} patch={patch} />}

                <Group>
                {headerFormats.length > 1 && (
                  <div>
                    <Row label={t('header')}>
                    <Select
                      value={form.header_format}
                      onValueChange={(val) =>
                        // Header values survive format switches; the payload
                        // builder only reads the active format's field.
                        patch({ header_format: (val || 'none') as HeaderFormat })
                      }
                    >
                      <SelectTrigger aria-label={t('header')} className={rowSelect}>
                        <SelectValue>{headerLabel[form.header_format]}</SelectValue>
                      </SelectTrigger>
                      <SelectContent className="bg-popover border-border">
                        {headerFormats.map((type) => (
                          <SelectItem key={type} value={type}>
                            {headerLabel[type]}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    </Row>

                    {form.header_format === 'text' && (
                      <div className="space-y-2 px-4 pb-3.5">
                        <Input
                          id="template-header-text"
                          aria-label={t('headerTextLabel')}
                          placeholder={t.raw('headerTextPlaceholder')}
                          value={form.header_content}
                          onChange={(e) => patch({ header_content: e.target.value })}
                          maxLength={TEMPLATE_LIMITS.headerTextMaxLength}
                          className={inputCls}
                        />
                        {headerVarCount > 0 && (
                          <Input
                            id="template-header-sample"
                            aria-label={t('headerSampleAria')}
                            placeholder={t.raw('headerSamplePlaceholder')}
                            value={form.header_sample}
                            onChange={(e) => patch({ header_sample: e.target.value })}
                            className={inputCls}
                          />
                        )}
                      </div>
                    )}

                    {form.header_format === 'location' && (
                      <p className="px-4 pb-3.5 text-xs text-muted-foreground">{t('locationHint')}</p>
                    )}

                    {headerMediaKind && (
                      <div className="space-y-2 px-4 pb-3.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <input
                            ref={headerFileRef}
                            type="file"
                            accept={MEDIA_HEADER_SPECS[headerMediaKind].mimeTypes.join(',')}
                            className="hidden"
                            onChange={(e) => {
                              const f = e.target.files?.[0];
                              e.target.value = '';
                              if (!f) return;
                              void uploadMedia(f, headerMediaKind, 'header').then((url) => {
                                if (url) patch({ header_media_url: url });
                              });
                            }}
                          />
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={uploading !== null}
                            onClick={() => headerFileRef.current?.click()}
                          >
                            {uploading === 'header' ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Upload className="h-3.5 w-3.5" />
                            )}
                            {t(uploadLabelKey[headerMediaKind])}
                          </Button>
                          <span className="text-xs text-muted-foreground">
                            {t(uploadHintKey[headerMediaKind])}
                          </span>
                        </div>
                        <Input
                          placeholder={t('mediaUrlPlaceholder', { format: form.header_format })}
                          value={form.header_media_url}
                          onChange={(e) => patch({ header_media_url: e.target.value })}
                          className={inputCls}
                        />
                        {form.header_format === 'image' && form.header_media_url && (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            src={form.header_media_url}
                            alt={t('headerSampleAlt')}
                            className="max-h-28 rounded-md border border-border object-contain"
                          />
                        )}
                        <p className="text-xs text-muted-foreground leading-relaxed">
                          {form.header_format === 'image' ? t('imageHint') : t('mediaHint')}
                          {form.header_format === 'video' && t('videoHint')}
                          {form.header_format === 'document' && t('documentHint')}
                        </p>
                      </div>
                    )}
                  </div>
                )}

                {/* A list of products always has a text header, and it holds no variable. */}
                {kind === 'product_list' && (
                  <div className="space-y-2 px-4 py-3">
                    <div className="flex items-center justify-between gap-3">
                      <Label htmlFor="template-list-header" className="text-[15px] font-normal">{t('headerTextLabel')}</Label>
                      <span aria-hidden className="text-xs tabular-nums text-muted-foreground">
                        {form.header_content.length} / {TEMPLATE_LIMITS.headerTextMaxLength}
                      </span>
                    </div>
                    <Input
                      id="template-list-header"
                      value={form.header_content}
                      onChange={(e) => patch({ header_content: e.target.value })}
                      maxLength={TEMPLATE_LIMITS.headerTextMaxLength}
                      className={inputCls}
                    />
                  </div>
                )}

                <div className="space-y-2 px-4 py-3">
                  <div className="flex items-center justify-between gap-3">
                    <Label htmlFor="template-body" className="text-[15px] font-normal">{t('bodyText')}</Label>
                    <span aria-hidden className="text-xs tabular-nums text-muted-foreground">
                      {form.body_text.length} / {maxBody}
                    </span>
                  </div>
                  <Textarea
                    id="template-body"
                    placeholder={t.raw('bodyPlaceholder')}
                    value={form.body_text}
                    onChange={(e) => {
                      patch({ body_text: e.target.value });
                      setUndoBody(null);
                    }}
                    readOnly={rewriting !== null}
                    rows={5}
                    maxLength={maxBody}
                    className={`${inputCls} resize-none`}
                  />
                  {aiTools && (kind === 'standard' || kind === 'limited_time_offer') && (
                    <TemplateRewriteBar
                      text={form.body_text}
                      language={form.language}
                      kind={kind}
                      disabled={busy !== null}
                      busy={rewriting}
                      onBusy={setRewriting}
                      onRewritten={(text) => {
                        setUndoBody(form.body_text);
                        patch({ body_text: text });
                      }}
                      onUndo={
                        undoBody === null
                          ? undefined
                          : () => {
                              patch({ body_text: undoBody });
                              setUndoBody(null);
                            }
                      }
                    />
                  )}
                  <p className="text-xs text-muted-foreground">{t.raw('bodyHint')}</p>
                  <SampleInputs
                    idPrefix="template-body-sample"
                    samples={bodySamples}
                    onChange={(next) => patch({ body_samples: next })}
                  />
                  <TemplateStructureList issues={structureIssues} />
                </div>

                {(kind === 'standard' || isProductTemplateKind(kind)) && (
                  <Row label={t('footer')} htmlFor="template-footer">
                    <Input
                      id="template-footer"
                      placeholder={t('footerPlaceholder')}
                      value={form.footer_text}
                      onChange={(e) => patch({ footer_text: e.target.value })}
                      maxLength={TEMPLATE_LIMITS.footerMaxLength}
                      className={rowInput}
                    />
                  </Row>
                )}
                </Group>

                {maxButtons > 0 && (
                  <Group title={t('buttons')} footer={t('buttonsLimit', { max: maxButtons })}>
                        {form.buttons.map((btn, i) => (
                          <ButtonFields
                            key={i}
                            button={btn}
                            types={buttonTypesFor(kind, callHoursPublicEnabled())}
                            onType={(type) =>
                              setForm((prev) => ({
                                ...prev,
                                buttons: prev.buttons.map((b, j) =>
                                  j === i ? emptyButton(type) : b,
                                ),
                              }))
                            }
                            onPatch={(p) =>
                              setForm((prev) => ({
                                ...prev,
                                buttons: prev.buttons.map((b, j) =>
                                  j === i ? patchButton(b, p) : b,
                                ),
                              }))
                            }
                            onRemove={() =>
                              setForm((prev) => ({
                                ...prev,
                                buttons: prev.buttons.filter((_, j) => j !== i),
                              }))
                            }
                          />
                        ))}
                    {/* The last row adds one, as in iOS lists. */}
                    <Button
                      type="button"
                      variant="ghost"
                                              onClick={() =>
                        setForm((prev) => ({
                          ...prev,
                          buttons: [
                            ...prev.buttons,
                            emptyButton(BUTTON_TYPES_BY_KIND[prev.template_kind][0]),
                          ],
                        }))
                      }
                      disabled={form.buttons.length >= maxButtons}
                      className="h-11 w-full justify-start gap-2 rounded-none px-4 text-[15px] font-normal text-primary hover:text-primary focus-visible:ring-inset"
                    >
                      <Plus className="size-4" />
                      {t('addButton')}
                    </Button>
                  </Group>
                )}

                {kind === 'carousel' && (
                  <CarouselFields
                    form={form}
                    setForm={setForm}
                    patchCard={patchCard}
                    uploading={uploading}
                    uploadMedia={uploadMedia}
                  />
                )}
              </>
            )}
          </div>

          {/* The shared phone preview, in view while the form scrolls. */}
          <aside data-support-area="campaigns.templates.editor.preview" aria-label={t('preview')} className="slim-scroll border-separator flex shrink-0 justify-center border-t bg-foreground/[0.03] p-6 lg:w-[328px] lg:overflow-y-auto lg:border-s lg:border-t-0">
            {/* The whole phone fits the window: it gets narrower with a short one, and its height follows. */}
            <TemplatePhonePreview template={preview} className="my-auto lg:max-w-[clamp(228px,calc(45dvh-84px),280px)]" />
          </aside>
        </div>

        <DialogFooter className="mx-0 mb-0 shrink-0 flex-row justify-end border-border bg-popover px-5 py-3 max-sm:[&>button]:flex-1">
          <Button
            variant="outline"
            onClick={requestClose}
            // On a phone the cross at the top closes it; two buttons fit one row.
            className={cn('border-border text-muted-foreground hover:bg-muted', !isEdit && 'max-sm:hidden')}
          >
            {t('cancel')}
          </Button>
          {!isEdit && (
            <Button
              variant="outline"
              onClick={saveDraft}
              disabled={busy !== null || uploading !== null || rewriting !== null}
            >
              {busy === 'draft' && <Loader2 className="size-4 animate-spin" />}
              {busy === 'draft' ? t('savingDraft') : t('saveDraft')}
            </Button>
          )}
          {canSubmit && <Button
            onClick={() =>
              structureIssues.length > 0 && structureAckFor !== JSON.stringify(form)
                ? setConfirmStructure(true)
                : submitOrAsk()
            }
            disabled={busy !== null || uploading !== null || rewriting !== null}
            className="bg-primary hover:bg-primary/90 text-primary-foreground"
          >
            {busy === 'submit' ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                {isEdit ? t('saving') : t('submitting')}
              </>
            ) : isEdit ? (
              t('saveResubmit')
            ) : (
              t('submitApproval')
            )}
          </Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>

    {aiTools && (
      <ConfirmDialog
        open={confirmStructure}
        onOpenChange={setConfirmStructure}
        title={t('aiTools.confirm.title')}
        body={<TemplateStructureList issues={structureIssues} plain />}
        cancelLabel={t('aiTools.confirm.cancel')}
        confirmLabel={t('aiTools.confirm.submit')}
        destructive
        onConfirm={() => {
          setStructureAckFor(JSON.stringify(form));
          return submitOrAsk();
        }}
      />
    )}

    <ConfirmDialog
      open={confirmApproved}
      onOpenChange={setConfirmApproved}
      title={t('editApproved.title')}
      body={t('editApproved.body')}
      confirmLabel={t('editApproved.confirm')}
      onConfirm={submit}
    />

    {/* Closing with unsaved changes: the risky choice is red; Keep editing is the default. */}
    <ConfirmDialog
      open={confirmClose}
      onOpenChange={setConfirmClose}
      title={t('discardTitle')}
      body={t('discardBody')}
      cancelLabel={t('keepEditing')}
      confirmLabel={t('discardChanges')}
      destructive
      onConfirm={() => onOpenChange(false)}
    />
    </>
  );
}

/** A titled group of rows with a line of help under it, as iOS Settings lays out a form. */
function Group({ title, footer, children }: { title?: string; footer?: string; children: ReactNode }) {
  return (
    <section className="space-y-1.5">
      {title && <h3 className="px-4 text-[13px] font-medium text-muted-foreground">{title}</h3>}
      <div className="divide-separator border-separator divide-y overflow-hidden rounded-group border bg-grouped-surface">{children}</div>
      {footer && <p className="px-4 text-xs text-muted-foreground">{footer}</p>}
    </section>
  );
}

/** One row: its name at the start, its control at the end. */
function Row({ label, htmlFor, hint, children }: { label: string; htmlFor?: string; hint?: string; children: ReactNode }) {
  return (
    <div className="px-4 py-1.5">
      <div className="flex min-h-8 items-center gap-x-3 max-sm:flex-wrap">
        <Label htmlFor={htmlFor} className="shrink-0 text-[15px] font-normal">{label}</Label>
        <div className="flex min-w-0 flex-1 justify-end max-sm:basis-36">{children}</div>
      </div>
      {hint && <p className="pb-1 text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

function SampleInputs({
  idPrefix,
  samples,
  onChange,
}: {
  idPrefix: string;
  samples: string[];
  onChange: (next: string[]) => void;
}) {
  const t = useTranslations('Settings.templates');
  if (samples.length === 0) return null;
  return (
    <div className="space-y-1.5 pt-1">
      <Label className="text-xs text-muted-foreground">{t('sampleValues')}</Label>
      {samples.map((val, i) => (
        <Input
          key={i}
          id={`${idPrefix}-${i}`}
          aria-label={t('sampleAria', { var: `{{${i + 1}}}` })}
          placeholder={t('samplePlaceholder', { var: `{{${i + 1}}}` })}
          value={val}
          onChange={(e) => {
            const next = [...samples];
            next[i] = e.target.value;
            onChange(next);
          }}
          className={inputCls}
        />
      ))}
    </div>
  );
}

/** One button: type, label and the type's own value fields. */
function ButtonFields({
  button,
  types,
  onType,
  onPatch,
  onRemove,
  typeLocked = false,
}: {
  button: TemplateButton;
  types: readonly TemplateButton['type'][];
  onType: (type: TemplateButton['type']) => void;
  onPatch: (patch: ButtonPatch) => void;
  onRemove?: () => void;
  typeLocked?: boolean;
}) {
  const t = useTranslations('Settings.templates');
  const typeLabel: Record<TemplateButton['type'], string> = {
    QUICK_REPLY: t('btnQuickReply'),
    URL: t('btnUrl'),
    PHONE_NUMBER: t('btnPhone'),
    COPY_CODE: t('btnCopyCode'),
    FLOW: t('btnFlow'),
    VOICE_CALL: t('btnVoiceCall'),
  };
  const small = `${inputCls} h-8 text-xs`;
  return (
    <div className="space-y-2 px-4 py-3">
      <div className="flex items-center gap-2">
        <Select
          value={button.type}
          disabled={typeLocked}
          onValueChange={(val) => {
            // @base-ui Select fires onValueChange(null) on deselect.
            if (val) onType(val as TemplateButton['type']);
          }}
        >
          <SelectTrigger className="w-40 border-transparent bg-foreground/[0.04] text-foreground dark:bg-foreground/[0.06] h-8 text-xs">
            <SelectValue>{typeLabel[button.type]}</SelectValue>
          </SelectTrigger>
          <SelectContent className="bg-popover border-border">
            {types.map((type) => (
              <SelectItem key={type} value={type}>
                {typeLabel[type]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Input
          aria-label={t('btnLabelPlaceholder')}
          placeholder={t('btnLabelPlaceholder')}
          value={button.text}
          maxLength={button.type === 'VOICE_CALL' ? TEMPLATE_LIMITS.voiceCallTextMaxLength : TEMPLATE_LIMITS.buttonTextMaxLength}
          onChange={(e) => onPatch({ text: e.target.value })}
          className={`flex-1 ${small}`}
        />
        {onRemove && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={onRemove}
            aria-label={t('removeButton')}
            className="text-muted-foreground hover:text-red-600 hover:bg-red-500/10 dark:hover:text-red-400 size-7"
          >
            <X className="size-3.5" />
          </Button>
        )}
      </div>
      {button.type === 'URL' && (
        <div className="space-y-1 pl-1">
          <Input
            placeholder={t.raw('urlPlaceholder')}
            value={button.url}
            onChange={(e) => onPatch({ url: e.target.value })}
            className={small}
          />
          {extractVariableIndices(button.url).length > 0 && (
            <Input
              placeholder={t.raw('urlSamplePlaceholder')}
              value={button.example ?? ''}
              onChange={(e) => onPatch({ example: e.target.value })}
              className={small}
            />
          )}
        </div>
      )}
      {button.type === 'PHONE_NUMBER' && (
        <Input
          placeholder={t('phonePlaceholder')}
          value={button.phone_number}
          onChange={(e) => onPatch({ phone_number: e.target.value })}
          className={small}
        />
      )}
      {hasLibraryPlaceholder(button) && (
        <p role="alert" className="pl-1 text-xs text-amber-600 dark:text-amber-400">
          {button.type === 'URL' ? t('placeholderUrlWarning') : t('placeholderPhoneWarning')}
        </p>
      )}
      {button.type === 'COPY_CODE' && (
        <Input
          placeholder={t('codePlaceholder')}
          value={button.example}
          onChange={(e) => onPatch({ example: e.target.value })}
          className={small}
        />
      )}
      {button.type === 'FLOW' && <FlowButtonForm flowId={button.flow_id} onPatch={onPatch} />}
    </div>
  );
}

/**
 * FLOW button: pick a published form. The button stores the form's Meta
 * flow id and first screen, read from the form when it is picked.
 */
function FlowButtonForm({ flowId, onPatch }: { flowId: string; onPatch: (patch: ButtonPatch) => void }) {
  const t = useTranslations('Settings.templates');
  const tForms = useTranslations('Forms.list');
  const forms = usePublishedForms();
  const [picked, setPicked] = useState('');
  const [loading, setLoading] = useState(false);
  const pick = async (id: string) => {
    setPicked(id);
    setLoading(true);
    try {
      const res = await authFetch(`/api/whatsapp/forms/${id}`, { cache: 'no-store' });
      const form = res.ok ? ((await res.json()) as { form?: { meta_flow_id?: string | null; definition?: { screens?: Array<{ id?: string }> } } }).form : undefined;
      if (!form?.meta_flow_id) {
        toast.error(t('flowFormUnavailable'));
        return;
      }
      onPatch({ flow_id: form.meta_flow_id, navigate_screen: form.definition?.screens?.[0]?.id ? metaScreenId(form.definition.screens[0].id) : '' });
    } catch {
      toast.error(t('flowFormUnavailable'));
    } finally {
      setLoading(false);
    }
  };
  return (
    <div className="space-y-1 pl-1">
      <Select value={picked} onValueChange={(v) => { if (v) void pick(v); }}>
        <SelectTrigger aria-label={t('flowFormLabel')} className="min-h-11 border-border bg-muted text-xs text-foreground sm:min-h-8">
          <SelectValue>{(v: string) => forms.find((f) => f.id === v)?.name ?? (flowId ? t('flowFormPicked') : t('flowFormPick'))}</SelectValue>
        </SelectTrigger>
        <SelectContent className="bg-popover border-border">
          {forms.map((f) => (
            <SelectItem key={f.id} value={f.id}>{f.name}</SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p className="text-xs text-muted-foreground">
        {loading || stillLoading(forms) ? t('flowFormLoading') : loadFailed(forms) ? tForms('loadError') : forms.length ? t('flowFormHelp') : t('flowFormNone')}
      </p>
    </div>
  );
}

function AuthFields({
  form,
  patch,
  oneTapEnabled,
}: {
  form: TemplateFormData;
  patch: (p: Partial<TemplateFormData>) => void;
  oneTapEnabled: boolean;
}) {
  const t = useTranslations('Settings.templates');
  return (
    <div className="space-y-4 rounded-group border border-separator bg-grouped-surface p-4">
      <p className="text-xs text-muted-foreground">{t('auth.bodyNote')}</p>
      {oneTapEnabled && (
        <SegmentedControl<TemplateFormData['auth_otp_type']>
          aria-label={t('auth.typeLabel')}
          value={form.auth_otp_type}
          onValueChange={(auth_otp_type) =>
            patch({
              auth_otp_type,
              ...(auth_otp_type === 'ONE_TAP' && form.auth_apps.length === 0 ? { auth_apps: [{ package_name: '', signature_hash: '' }] } : {}),
            })
          }
          options={[
            { value: 'COPY_CODE', label: t('auth.typeCopyCode') },
            { value: 'ONE_TAP', label: t('auth.typeOneTap') },
          ]}
        />
      )}
      {oneTapEnabled && form.auth_otp_type === 'ONE_TAP' && <OneTapFields form={form} patch={patch} />}
      <div className="flex items-center justify-between gap-3">
        <Label htmlFor="template-auth-security" className="text-muted-foreground">
          {t('auth.security')}
        </Label>
        <Switch
          id="template-auth-security"
          checked={form.auth_security}
          onCheckedChange={(v) => patch({ auth_security: Boolean(v) })}
        />
      </div>
      <div className="space-y-2">
        <Label htmlFor="template-auth-expiry" className="text-muted-foreground">
          {t('auth.expiry')}
        </Label>
        <Input
          id="template-auth-expiry"
          type="number"
          inputMode="numeric"
          min={TEMPLATE_LIMITS.authMinExpiryMinutes}
          max={TEMPLATE_LIMITS.authMaxExpiryMinutes}
          value={form.auth_expiry}
          onChange={(e) => patch({ auth_expiry: e.target.value })}
          className={inputCls}
        />
        <p className="text-xs text-muted-foreground">
          {t('auth.expiryHint', {
            min: TEMPLATE_LIMITS.authMinExpiryMinutes,
            max: TEMPLATE_LIMITS.authMaxExpiryMinutes,
          })}
        </p>
      </div>
      <div className="space-y-2">
        <Label htmlFor="template-auth-button" className="text-muted-foreground">
          {t('auth.buttonText')}
        </Label>
        <Input
          id="template-auth-button"
          placeholder={t('auth.buttonTextPlaceholder')}
          value={form.auth_button_text}
          maxLength={TEMPLATE_LIMITS.buttonTextMaxLength}
          onChange={(e) => patch({ auth_button_text: e.target.value })}
          className={inputCls}
        />
      </div>
    </div>
  );
}

/** The autofill button's text and the Android apps that may read the code (Meta: one to five). */
function OneTapFields({
  form,
  patch,
}: {
  form: TemplateFormData;
  patch: (p: Partial<TemplateFormData>) => void;
}) {
  const t = useTranslations('Settings.templates');
  const setApp = (index: number, change: Partial<TemplateFormData['auth_apps'][number]>) =>
    patch({ auth_apps: form.auth_apps.map((app, i) => (i === index ? { ...app, ...change } : app)) });
  return (
    <div className="space-y-3">
      <p className="text-[11px] text-muted-foreground">{t('auth.oneTapNote')}</p>
      <div className="space-y-2">
        <Label htmlFor="template-auth-autofill" className="text-muted-foreground">
          {t('auth.autofillText')}
        </Label>
        <Input
          id="template-auth-autofill"
          placeholder={t('auth.autofillPlaceholder')}
          value={form.auth_autofill_text}
          maxLength={TEMPLATE_LIMITS.authAutofillTextMaxLength}
          onChange={(e) => patch({ auth_autofill_text: e.target.value })}
          className={inputCls}
        />
      </div>
      {form.auth_apps.map((app, i) => (
        <div key={i} className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <Input
            aria-label={t('auth.packageName', { n: i + 1 })}
            placeholder="com.example.app"
            value={app.package_name}
            maxLength={TEMPLATE_LIMITS.authPackageNameMaxLength}
            onChange={(e) => setApp(i, { package_name: e.target.value })}
            className={inputCls}
            dir="ltr"
          />
          <Input
            aria-label={t('auth.signatureHash', { n: i + 1 })}
            placeholder={t('auth.signatureHashPlaceholder')}
            value={app.signature_hash}
            maxLength={TEMPLATE_LIMITS.authSignatureHashLength}
            onChange={(e) => setApp(i, { signature_hash: e.target.value })}
            className={`${inputCls} sm:w-44`}
            dir="ltr"
          />
          {form.auth_apps.length > 1 && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={t('auth.removeApp', { n: i + 1 })}
              onClick={() => patch({ auth_apps: form.auth_apps.filter((_, j) => j !== i) })}
            >
              <X className="size-4" />
            </Button>
          )}
        </div>
      ))}
      {form.auth_apps.length < TEMPLATE_LIMITS.authMaxSupportedApps && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => patch({ auth_apps: [...form.auth_apps, { package_name: '', signature_hash: '' }] })}
        >
          <Plus className="size-3.5" />
          {t('auth.addApp')}
        </Button>
      )}
    </div>
  );
}

function LtoFields({
  form,
  patch,
}: {
  form: TemplateFormData;
  patch: (p: Partial<TemplateFormData>) => void;
}) {
  const t = useTranslations('Settings.templates');
  return (
    <div className="space-y-3 rounded-group border border-separator bg-grouped-surface p-4">
      <div className="space-y-2">
        <Label htmlFor="template-lto-text" className="text-muted-foreground">
          {t('lto.text')}
        </Label>
        <Input
          id="template-lto-text"
          placeholder={t('lto.textPlaceholder')}
          value={form.lto_text}
          maxLength={TEMPLATE_LIMITS.ltoTextMaxLength}
          onChange={(e) => patch({ lto_text: e.target.value })}
          className={inputCls}
        />
      </div>
      <div className="flex items-center justify-between gap-3">
        <Label htmlFor="template-lto-expiry" className="text-muted-foreground">
          {t('lto.hasExpiration')}
        </Label>
        <Switch
          id="template-lto-expiry"
          checked={form.lto_has_expiration}
          onCheckedChange={(v) => patch({ lto_has_expiration: Boolean(v) })}
        />
      </div>
      <p className="text-xs text-muted-foreground">{t('lto.hint')}</p>
    </div>
  );
}

function CarouselFields({
  form,
  setForm,
  patchCard,
  uploading,
  uploadMedia,
}: {
  form: TemplateFormData;
  setForm: Dispatch<SetStateAction<TemplateFormData>>;
  patchCard: (index: number, p: Partial<CardForm>) => void;
  uploading: 'header' | number | null;
  uploadMedia: (file: File, kind: MediaHeaderKind, slot: number) => Promise<string | null>;
}) {
  const t = useTranslations('Settings.templates');
  const cardFileRef = useRef<HTMLInputElement>(null);
  const [uploadTarget, setUploadTarget] = useState<number | null>(null);
  const slots = form.cards[0]?.buttons ?? [];
  const format = form.card_format;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Label className="text-muted-foreground">
          {t('cards.title', { count: form.cards.length, max: TEMPLATE_LIMITS.carouselMaxCards })}
        </Label>
        <div className="flex items-center gap-2">
          <Select
            value={format}
            onValueChange={(val) => {
              if (val === 'image' || val === 'video') {
                setForm((prev) => ({ ...prev, card_format: val }));
              }
            }}
          >
            <SelectTrigger
              aria-label={t('cards.mediaType')}
              className="w-32 border-transparent bg-foreground/[0.04] text-foreground dark:bg-foreground/[0.06] h-8 text-xs"
            >
              <SelectValue>{format === 'image' ? t('headerImage') : t('headerVideo')}</SelectValue>
            </SelectTrigger>
            <SelectContent className="bg-popover border-border">
              <SelectItem value="image">
                {t('headerImage')}
              </SelectItem>
              <SelectItem value="video">
                {t('headerVideo')}
              </SelectItem>
            </SelectContent>
          </Select>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 text-xs"
            disabled={form.cards.length >= TEMPLATE_LIMITS.carouselMaxCards}
            onClick={() => setForm((prev) => ({ ...prev, cards: addCard(prev.cards) }))}
          >
            <Plus className="size-3" />
            {t('cards.add')}
          </Button>
        </div>
      </div>
      <p className="text-xs text-muted-foreground">{t('cards.hint')}</p>

      <input
        ref={cardFileRef}
        type="file"
        accept={MEDIA_HEADER_SPECS[format].mimeTypes.join(',')}
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          const target = uploadTarget;
          e.target.value = '';
          if (!f || target === null) return;
          void uploadMedia(f, format, target).then((url) => {
            if (url) patchCard(target, { header_media_url: url, header_handle: undefined });
          });
        }}
      />

      {/* Button slots are shared: adding, removing or retyping one changes
          every card so the carousel's buttons line up as Meta requires. */}
      <div className="space-y-2 rounded-group border border-separator bg-grouped-surface p-4">
        <div className="flex items-center justify-between">
          <span className="text-xs text-muted-foreground">{t('cards.buttonSlots')}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 text-xs"
            disabled={slots.length >= TEMPLATE_LIMITS.cardMaxButtons}
            onClick={() => setForm((prev) => ({ ...prev, cards: addCardButton(prev.cards) }))}
          >
            <Plus className="size-3" />
            {t('addButton')}
          </Button>
        </div>
        {slots.map((b, slot) => (
          <div key={slot} className="flex items-center gap-2">
            <Select
              value={b.type}
              onValueChange={(val) => {
                if (val) {
                  setForm((prev) => ({
                    ...prev,
                    cards: setCardButtonType(prev.cards, slot, val as TemplateButton['type']),
                  }));
                }
              }}
            >
              <SelectTrigger
                aria-label={t('cards.slotType', { n: slot + 1 })}
                className="w-40 border-transparent bg-foreground/[0.04] text-foreground dark:bg-foreground/[0.06] min-h-11 text-xs sm:min-h-8"
              >
                <SelectValue>
                  {(v: string) => (v === 'QUICK_REPLY' ? t('btnQuickReply') : v === 'URL' ? t('btnUrl') : t('btnPhone'))}
                </SelectValue>
              </SelectTrigger>
              <SelectContent className="bg-popover border-border">
                {CARD_BUTTON_TYPES.map((type) => (
                  <SelectItem key={type} value={type}>
                    {type === 'QUICK_REPLY'
                      ? t('btnQuickReply')
                      : type === 'URL'
                        ? t('btnUrl')
                        : t('btnPhone')}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <span className="flex-1 text-xs text-muted-foreground">
              {t('cards.slotN', { n: slot + 1 })}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={t('removeButton')}
              disabled={slots.length <= TEMPLATE_LIMITS.cardMinButtons}
              onClick={() =>
                setForm((prev) => ({ ...prev, cards: removeCardButton(prev.cards, slot) }))
              }
              className="text-muted-foreground hover:text-red-600 hover:bg-red-500/10 dark:hover:text-red-400 size-7"
            >
              <X className="size-3.5" />
            </Button>
          </div>
        ))}
      </div>

      {form.cards.map((card, i) => {
        const samples = resizeSamples(
          card.body_samples,
          extractVariableIndices(card.body_text).length,
        );
        return (
          <div key={i} className="space-y-2 rounded-group border border-separator bg-grouped-surface p-4">
            <div className="flex items-center justify-between">
              <span className="text-sm font-medium">{t('cards.cardN', { n: i + 1 })}</span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t('cards.remove', { n: i + 1 })}
                disabled={!canRemoveCard(form.cards.length, uploading)}
                onClick={() => setForm((prev) => ({ ...prev, cards: removeCard(prev.cards, i) }))}
                className="text-muted-foreground hover:text-red-600 hover:bg-red-500/10 dark:hover:text-red-400 size-7"
              >
                <X className="size-3.5" />
              </Button>
            </div>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={uploading !== null}
                onClick={() => {
                  setUploadTarget(i);
                  cardFileRef.current?.click();
                }}
              >
                {uploading === i ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Upload className="h-3.5 w-3.5" />
                )}
                {format === 'image' ? t('uploadImage') : t('uploadVideo')}
              </Button>
              <Input
                aria-label={t('cards.mediaUrl', { n: i + 1 })}
                placeholder={t('mediaUrlPlaceholder', { format })}
                value={card.header_media_url}
                onChange={(e) =>
                  patchCard(i, { header_media_url: e.target.value, header_handle: undefined })
                }
                className={`flex-1 ${inputCls} h-8 text-xs`}
              />
            </div>
            <Textarea
              aria-label={t('cards.body', { n: i + 1 })}
              placeholder={t.raw('bodyPlaceholder')}
              value={card.body_text}
              maxLength={TEMPLATE_LIMITS.cardBodyMaxLength}
              rows={2}
              onChange={(e) => patchCard(i, { body_text: e.target.value })}
              className={`${inputCls} resize-none`}
            />
            <SampleInputs
              idPrefix={`template-card-${i}-sample`}
              samples={samples}
              onChange={(next) => patchCard(i, { body_samples: next })}
            />
            {card.buttons.map((b, slot) => (
              <ButtonFields
                key={slot}
                button={b}
                types={CARD_BUTTON_TYPES}
                typeLocked
                onType={() => undefined}
                onPatch={(p) =>
                  patchCard(i, {
                    buttons: card.buttons.map((x, j) => (j === slot ? patchButton(x, p) : x)),
                  })
                }
              />
            ))}
          </div>
        );
      })}
    </div>
  );
}

/** "Stop trying to deliver after": Meta's default or a preset; marketing templates always keep the default. */
export function TtlField({
  category,
  value,
  onChange,
}: {
  category: MessageTemplate['category'];
  value: number | null;
  onChange: (value: number | null) => void;
}) {
  const t = useTranslations('Settings.templates');
  const presets = TEMPLATE_TTL_PRESETS[category];
  // A limit set elsewhere (WhatsApp Manager) that is not a preset stays selectable.
  const options = value !== null && !presets.includes(value) ? [value, ...presets] : presets;
  const label = (seconds: number | null) =>
    seconds !== null
      ? formatTtl(seconds, t)
      : t(category === 'Authentication' ? 'ttl.defaultAuth' : 'ttl.defaultOther');
  return (
    <Row label={t('ttl.label')} htmlFor="template-ttl" hint={category === 'Marketing' ? t('ttl.marketingNote') : t(category === 'Authentication' ? 'ttl.helpAuth' : 'ttl.helpUtility')}>
      <Select
        value={value === null ? 'default' : String(value)}
        onValueChange={(val) => onChange(!val || val === 'default' ? null : Number(val))}
        disabled={category === 'Marketing'}
      >
        <SelectTrigger id="template-ttl" className={rowSelect}>
          <SelectValue>{label(value)}</SelectValue>
        </SelectTrigger>
        <SelectContent className="bg-popover border-border">
          <SelectItem value="default">
            {label(null)}
          </SelectItem>
          {options.map((seconds) => (
            <SelectItem key={seconds} value={String(seconds)}>
              {label(seconds)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Row>
  );
}
