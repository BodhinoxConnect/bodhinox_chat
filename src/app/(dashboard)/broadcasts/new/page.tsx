'use client';

import { useCallback, Suspense, useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { authFetch } from '@/lib/auth/client';
import { NUMBER_NOT_ALLOWED } from '@/lib/auth/errors';
import { createClient } from '@/lib/data/client';
import { toast } from 'sonner';
import { MessageTemplate } from '@/types';
import { Step0Details, type CampaignChannel } from '@/components/broadcasts/step0-details';
import { Step1ChooseTemplate } from '@/components/broadcasts/step1-choose-template';
import { AiCampaignAssistant } from '@/components/broadcasts/ai-campaign-assistant';
import { Step2SelectAudience } from '@/components/broadcasts/step2-select-audience';
import { Step3Personalize } from '@/components/broadcasts/step3-personalize';
import { Step4ScheduleSend } from '@/components/broadcasts/step4-schedule-send';
import { repliesBody, repliesChoice, type RepliesChoice } from '@/components/broadcasts/campaign-replies-field';
import { InstagramMessageStep, InstagramReviewStep } from '@/components/broadcasts/instagram-steps';
import { defaultCampaignName, otherVersion, prefillFromBroadcast, prefillVersionB } from '@/components/broadcasts/wizard-prefill';
import { useBroadcastSending } from '@/hooks/use-broadcast-sending';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import type { AudienceConfig, CsvAudienceRow } from '@/lib/broadcast-audience';
import { sentMappings, type AbHoldoutChoice, type LinkTags, type VariableMapping } from '@/lib/broadcast-create';
import { audienceLimitsOf } from '@/lib/broadcasts/audience-limits-flag';
import type { SendTime } from '@/lib/broadcasts/local-time-flag';
import type { NumberChoice } from '@/lib/broadcasts/several-numbers-flag';
import type { MissingValueMode } from '@/lib/broadcasts/personalise-flag';
import { trackedButtonIndex } from '@/lib/broadcasts/tracking';
import { createInstagramCampaign, fetchInstagramContents, deleteCampaignDraft, fetchCampaignFallback, fetchCampaignListTools, fetchCampaignPersonalise, fetchWorkspaceCost, loadCampaignDraft, saveCampaignDraft, type CampaignListTools, type CampaignPersonalise, type InstagramContentChoice, type InstagramContents } from '@/lib/broadcasts/campaign-client';
import { scheduleLocalToUtc } from '@/lib/broadcasts/schedule-time';
import { planAllows, usePlan } from '@/lib/billing/client';
import { costRateCategory, type WorkspaceCost } from '@/lib/broadcasts/cost-cap-flag';
import { campaignAbTestPublicEnabled } from '@/lib/broadcasts/ab-test-flag';
import type { AbResultsView } from '@/components/broadcasts/ab-results-card';
import { usableHoldout, versionBRefusal, whatsappSteps } from '@/components/broadcasts/ab-test-ui';
import { CampaignBackupForm } from '@/components/broadcasts/backup-sms';
import { fallbackBody, fallbackMax, fallbackProblem, fallbackRefusalOf, toFallbackForm, withoutEmail, type FallbackForm, type FallbackRefusal } from '@/components/sms/fallback-rule';
import { sendFallbackEmailUiEnabled, sendFallbackUiEnabled } from '@/lib/fallback/flag';
import { InfoHint } from '@/components/ui/info-hint';
import { Switch } from '@/components/ui/switch';
import { campaignFailureTagPublicEnabled } from '@/lib/broadcasts/failure-tag-flag';
import type { CampaignSendExtras } from '@/lib/whatsapp/template-send-params';
import { isMediaHeaderKind } from '@/lib/whatsapp/media-header-types';
import { isProductTemplateKind } from '@/lib/whatsapp/product-templates';
import { templateKindOf } from '@/lib/whatsapp/template-validators';
import { csvValueColumns } from '@/lib/broadcast-csv';
import { fetchSegments } from '@/lib/audience/client';
import { presetSegmentAudience } from '@/components/broadcasts/preset-segment';
import { InstagramPhonePreview } from '@/components/broadcasts/instagram-phone-preview';
import { useSampleContact } from '@/components/broadcasts/use-sample-contact';
import { previewTemplate } from '@/components/broadcasts/wizard-preview';
import { campaignSelectable } from '@/components/broadcasts/template-selectable';
import { templateApprovalAutosendPublicEnabled } from '@/lib/broadcasts/template-autosend-flag';
import { TemplatePhonePreview } from '@/components/templates/template-phone-preview';
import { Check, Users } from 'lucide-react';
import { PageHeader } from '@/components/ui/page-header';
import { useLocale, useTranslations } from 'next-intl';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';

// With its switch on, a template still in review can be used too: the campaign sends once Meta approves it.
const allowPending = templateApprovalAutosendPublicEnabled();
const USABLE_STATUSES = allowPending ? ['APPROVED', 'PENDING'] : ['APPROVED'];

type StepKey = 'details' | 'template' | 'audience' | 'personalize' | 'templateB' | 'personalizeB' | 'send' | 'message' | 'review';
// Details (the channel) comes first only when the workspace has two channels to choose from.
// WhatsApp keeps its four template steps (whatsappSteps; an A/B test adds two); Instagram writes a text and reviews who is inside
// their 24-hour window. The name is asked once, on the last step, already filled in.
const INSTAGRAM_STEPS: StepKey[] = ['audience', 'message', 'review'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Only a standard template with a picture, video or document header can carry a file per person. */
const ownMediaHeader = (template: MessageTemplate | null) => template?.status === 'APPROVED' && templateKindOf(template) === 'standard' && isMediaHeaderKind(template.header_type);

/** campaignSelectable, asking the server for the product template switch only when the template needs it (backlog 75). */
async function usableTemplate(template: MessageTemplate): Promise<boolean> {
  const products = isProductTemplateKind(template.template_kind) && (await fetchCampaignPersonalise())?.productTemplates === true;
  return campaignSelectable(template, { allowPending, products });
}

// `useSearchParams` requires a Suspense boundary or the production build
// bails out of prerendering this page.
export default function NewBroadcastPage() {
  return (
    <Suspense fallback={null}>
      <NewBroadcastWizard />
    </Suspense>
  );
}

function NewBroadcastWizard() {
  const router = useRouter();
  const params = useSearchParams();
  const presetSegmentId = params.get('segmentId');
  const presetTemplateId = params.get('templateId');
  // ?audience=csv (the New menu's "From a CSV file") opens the audience step on CSV upload.
  const presetCsv = params.get('audience') === 'csv';
  const fromId = params.get('from');
  // ?from=<id>&draft=1 edits that draft (it is removed once the campaign is created); ?from alone duplicates.
  const editingDraft = params.get('draft') === '1';
  const t = useTranslations('Broadcasts.new');
  const tc = useTranslations('Campaigns');
  const locale = useLocale();
  const { timeZone: workspaceZone, loaded: zoneLoaded } = useWorkspaceTime();
  const plan = usePlan();
  const { data: channelState } = useWorkspaceChannels();
  const enabled = channelState?.enabled ?? ['whatsapp'];
  const { createAndSendBroadcast, isProcessing } = useBroadcastSending();
  // One id for this wizard session: a retry or double submit returns the campaign already created.
  const [clientRequestId] = useState(() => crypto.randomUUID());

  const [channel, setChannel] = useState<CampaignChannel>('whatsapp');
  const [stepKey, setStepKey] = useState<StepKey | null>(null);
  const [template, setTemplate] = useState<MessageTemplate | null>(null);
  const [audience, setAudience] = useState<AudienceConfig>(() => ({ type: presetCsv ? 'csv' : 'all' }));
  // The audience step's matching count, shown beside the preview; cleared when the audience changes.
  const [audienceCount, setAudienceCount] = useState<number | null>(null);
  const sample = useSampleContact();
  const [variables, setVariables] = useState<Record<string, VariableMapping>>({});
  const [headerMediaUrl, setHeaderMediaUrl] = useState('');
  const [trackedUrl, setTrackedUrl] = useState('');
  // Check numbers, paste numbers and link tags (ie-b); null while the server has them switched off.
  const [listTools, setListTools] = useState<CampaignListTools | null>(null);
  useEffect(() => { void fetchCampaignListTools().then(setListTools); }, []);
  const [utm, setUtm] = useState<LinkTags>({});
  // Fallback texts and a picture or file per person (v3.1-a); null while the server has both switched off.
  const [personalise, setPersonalise] = useState<CampaignPersonalise | null>(null);
  useEffect(() => { void fetchCampaignPersonalise().then(setPersonalise); }, []);
  const fallbackEnabled = personalise?.fallbackValues === true;
  const [missingValues, setMissingValues] = useState<MissingValueMode>('skip');
  const [headerMediaColumn, setHeaderMediaColumn] = useState('');
  const [sendExtras, setSendExtras] = useState<CampaignSendExtras>({});
  const [name, setName] = useState('');
  // Until the member types a name, it follows the template (or channel) and today's date.
  const [nameEdited, setNameEdited] = useState(false);
  const [text, setText] = useState('');
  const [igSending, setIgSending] = useState(false);
  // Backlog 69: a saved message or a flow instead of the text, and a later time. Nothing of it while the server has it switched off.
  const igExtras = personalise?.instagramContent === true;
  // Its own id: one that a WhatsApp campaign of this wizard may already have would be refused.
  const [igRequestId] = useState(() => crypto.randomUUID());
  const [igContent, setIgContent] = useState<InstagramContentChoice | null>(null);
  const [igOptions, setIgOptions] = useState<InstagramContents | 'failed' | null>(null);
  const loadIgOptions = useCallback(() => { setIgOptions(null); void fetchInstagramContents().then(setIgOptions, () => setIgOptions('failed')); }, []);
  // Product templates (backlog 75): the names seen in the picker, for the choice and the preview.
  const [productNames, setProductNames] = useState<Record<string, string>>({});
  const addProductNames = useCallback((names: Record<string, string>) => setProductNames((known) => ({ ...known, ...names })), []);
  const productTemplate = isProductTemplateKind(template?.template_kind);
  // Step 4's choices live here so a saved draft keeps them: send later and its time (datetime-local,
  // workspace time zone), the number to send from, and quiet hours.
  const [later, setLater] = useState(false);
  const [scheduleAt, setScheduleAt] = useState('');
  const [fromNumberId, setFromNumberId] = useState<string | null>(null);
  const [sendWindow, setSendWindow] = useState<{ start: number; end: number } | null>(null);
  // A time where each person is, instead of the quiet hours above (backlog 92). A reopened draft has it only while the switch is on.
  const [sendTime, setSendTime] = useState<SendTime | null>(null);
  // Several numbers (backlog 74); step 4 says which of them are usable. A reopened draft has them only while the switch is on.
  const [severalNumbers, setSeveralNumbers] = useState<NumberChoice | null>(null);
  // The tag for contacts whose message fails; on with no tag chosen yet is tagId ''.
  const [failedTag, setFailedTag] = useState<{ tagId: string; onlyNotOnWhatsapp?: boolean } | null>(null);
  // Who gets the replies, and whether chats stay down until then (backlog 71). A reopened draft has them only while the switch is on.
  const [replies, setReplies] = useState<RepliesChoice | null>(null);
  const [quietUntilReply, setQuietUntilReply] = useState(false);
  const chosenReplies = repliesBody(replies);
  // The cost cap (ie-e); the workspace's figures are null while the server has it switched off.
  const [workspaceCost, setWorkspaceCost] = useState<WorkspaceCost | null>(null);
  useEffect(() => { void fetchWorkspaceCost().then(setWorkspaceCost); }, []);
  const [costCap, setCostCap] = useState<{ capMinor: number } | null>(null);
  // A reopened draft carries a cap only while the switch is on, so its cap is kept even when the figures could not be
  // read: dropping it would send without the cap the member set.
  const chosenCap = channel === 'whatsapp' && costCap && costCap.capMinor > 0
    && (!workspaceCost || workspaceCost.rate_available[costRateCategory(template?.category)]) ? costCap : null;
  // The backup SMS (v2.3-d), WhatsApp only; null = off. Hidden, never sent and never saved while its build switch is off.
  const backupOffered = sendFallbackUiEnabled() && channel === 'whatsapp';
  const [backup, setBackup] = useState<FallbackForm | null>(null);
  const [backupRefusal, setBackupRefusal] = useState<FallbackRefusal | null>(null);
  const changeBackup = (next: FallbackForm | null) => { setBackup(next); setBackupRefusal(null); };
  const backupBody = backupOffered ? fallbackBody(backup) : undefined;
  /** Before start: false, with the cursor in the field, when something is missing. */
  const checkBackup = () => { const problem = fallbackProblem(backup); setBackupRefusal(problem); return !problem; };
  // Version B of an A/B test (v1.4-l); version A is the campaign's own template. The tracked link is shared.
  const [abOn, setAbOn] = useState(false);
  const [templateB, setTemplateB] = useState<MessageTemplate | null>(null);
  const [variablesB, setVariablesB] = useState<Record<string, VariableMapping>>({});
  const [headerMediaUrlB, setHeaderMediaUrlB] = useState('');
  const [sendExtrasB, setSendExtrasB] = useState<CampaignSendExtras>({});
  // Hold back a share of the people for the better version (v1.4-m); null = off.
  const [holdoutChoice, setHoldout] = useState<AbHoldoutChoice | null>(null);
  const tracksClicks = (t: MessageTemplate | null) => !!t && typeof window !== 'undefined' && trackedButtonIndex(t, window.location.origin) >= 0;
  const clicksTracked = tracksClicks(template) && tracksClicks(templateB);
  const holdout = usableHoldout(holdoutChoice, clicksTracked);
  const abOffered = campaignAbTestPublicEnabled() && channel === 'whatsapp' && !productTemplate;
  // A campaign that waits for its template's approval cannot run a test.
  const abTest = abOffered && abOn && template?.status !== 'PENDING';
  // Not with people held back, or a template still in review (step 4 says so).
  const chosenSendTime = (abTest && templateB && holdout) || template?.status === 'PENDING' ? null : sendTime;
  const csvColumns = audience.type === 'csv' ? csvValueColumns(audience.csvContacts ?? []) : [];
  // The chosen column counts only while the audience is a CSV that has it, the template has a media header and no test runs.
  const personMedia = channel === 'whatsapp' && !abTest && csvColumns.includes(headerMediaColumn) && ownMediaHeader(template) ? headerMediaColumn : '';
  const pickTemplateB = (picked: MessageTemplate | null) => {
    setTemplateB(picked);
    if (picked && picked.id === templateB?.id) return;
    // Values, header and extras belong to one template.
    setVariablesB({});
    setHeaderMediaUrlB('');
    setSendExtrasB({});
  };
  // Version A changed to a template B cannot be compared with: B is picked again.
  const refusalB = template && templateB ? versionBRefusal(template, templateB) : null;
  useEffect(() => {
    if (!refusalB) return;
    setTemplateB(null);
    setVariablesB({});
    setHeaderMediaUrlB('');
    setSendExtrasB({});
  }, [refusalB]);
  useEffect(() => { if (igExtras && channel === 'instagram') loadIgOptions(); }, [igExtras, channel, loadIgOptions]);
  const igChosen = igExtras ? igContent : null;
  const igLoaded = igOptions === 'failed' ? null : igOptions;
  const igSaved = igChosen?.type === 'template' ? igLoaded?.templates.find((item) => item.id === igChosen.id) : undefined;
  const igFlow = igChosen?.type === 'flow' ? igLoaded?.flows.find((item) => item.id === igChosen.id) : undefined;
  const igScheduled = later && scheduleAt && zoneLoaded ? scheduleLocalToUtc(scheduleAt, workspaceZone) : null;
  const draftId = editingDraft && fromId && UUID.test(fromId) ? fromId : null;

  // An Instagram-only workspace starts on Instagram (and a WhatsApp-only one on WhatsApp),
  // so the Details step never leads into a channel the workspace cannot send on.
  const whatsappOn = enabled.includes('whatsapp');
  const instagramOn = enabled.includes('instagram');
  const channelsKnown = !!channelState;
  useEffect(() => {
    if (!channelsKnown) return;
    if (channel === 'whatsapp' && !whatsappOn && instagramOn) setChannel('instagram');
    if (channel === 'instagram' && !instagramOn && whatsappOn) setChannel('whatsapp');
  }, [channelsKnown, channel, whatsappOn, instagramOn]);

  const showDetails = whatsappOn && instagramOn;
  const steps: StepKey[] = [...(showDetails ? ['details' as const] : []), ...(channel === 'instagram' ? INSTAGRAM_STEPS : whatsappSteps(abTest))];
  const step = stepKey && steps.includes(stepKey) ? stepKey : steps[0];
  const currentStep = steps.indexOf(step);
  const go = (key: StepKey) => setStepKey(key);
  // Next sits at the end of a long step: the new one starts at its top.
  useEffect(() => { document.querySelector('.studio-main')?.scrollTo({ top: 0 }); }, [step]);
  /** Back from the first content step: the channel choice when there is one, else the list. */
  const backToStart = () => (showDetails ? go('details') : router.push('/broadcasts'));

  const nameBase = channel === 'instagram' ? tc('wizard.channelInstagram') : template?.name;
  useEffect(() => {
    if (nameEdited || !nameBase) return;
    setName(defaultCampaignName(nameBase, new Date(), locale, workspaceZone));
  }, [nameEdited, nameBase, locale, workspaceZone]);
  const changeName = (next: string) => { setName(next); setNameEdited(true); };

  // ?segmentId= (from "Broadcast to these leads") preselects that segment, but
  // only once the workspace's own segment list confirms it, and only while the
  // user has not picked another audience yet.
  useEffect(() => {
    if (!presetSegmentId) return;
    let cancelled = false;
    fetchSegments()
      .then((segments) => {
        if (!cancelled) setAudience((current) => presetSegmentAudience(current, presetSegmentId, segments));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [presetSegmentId]);

  // ?templateId= (a template's "Use" button) preselects that approved template of this workspace.
  useEffect(() => {
    if (!presetTemplateId || !UUID.test(presetTemplateId)) return;
    let cancelled = false;
    createClient().from('message_templates').select('*').eq('id', presetTemplateId).maybeSingle()
      .then(async ({ data }: { data: MessageTemplate | null }) => {
        if (!data) return;
        const usable = await usableTemplate(data);
        if (cancelled) return;
        if (!usable) { toast.error(tc('wizard.templateNotApproved')); return; }
        setChannel('whatsapp');
        setTemplate(data);
      }, () => undefined);
    return () => { cancelled = true; };
  }, [presetTemplateId, tc]);

  // ?from=<id>&draft=1 reopens a saved draft with every field it holds (lib/broadcasts/drafts).
  useEffect(() => {
    if (!draftId) return;
    let cancelled = false;
    (async () => {
      const draft = await loadCampaignDraft(draftId);
      if (cancelled) return;
      setName(draft.name);
      setNameEdited(true);
      setChannel(draft.channel);
      setText(draft.text ?? '');
      setAudience(draft.audience);
      setVariables((draft.variables ?? {}) as Record<string, VariableMapping>);
      setHeaderMediaUrl(draft.headerMediaUrl ?? '');
      setTrackedUrl(draft.trackedUrl ?? '');
      setUtm(draft.utm ?? {});
      setSendExtras((draft.sendExtras ?? {}) as CampaignSendExtras);
      setLater(!!draft.scheduledAt);
      setScheduleAt(draft.scheduledAt ?? '');
      setFromNumberId(draft.whatsappConfigId ?? null);
      setSendWindow(draft.sendWindow ?? null);
      setSendTime(draft.sendTime ?? null);
      setSeveralNumbers(draft.numbers ?? null);
      setFailedTag(draft.failedTag ?? null);
      setCostCap(draft.costCap ?? null);
      setReplies(repliesChoice(draft.replies));
      setQuietUntilReply(draft.quietUntilReply === true);
      setMissingValues(draft.missingValues ?? 'skip');
      setHeaderMediaColumn(draft.headerMediaColumn ?? '');
      setBackup(toFallbackForm(draft.fallback));
      if (draft.channel === 'whatsapp' && draft.templateId) {
        const { data } = await createClient().from('message_templates').select('*').eq('id', draft.templateId).in('status', USABLE_STATUSES).maybeSingle();
        const usable = !!data && await usableTemplate(data as MessageTemplate);
        if (cancelled) return;
        if (usable) setTemplate(data as MessageTemplate);
        else toast.error(tc('wizard.templateGone'));
      }
      if (campaignAbTestPublicEnabled() && draft.abTest) {
        setAbOn(true);
        setHoldout(draft.abTest.holdout ?? null);
        if (!draft.abTest.templateId) return;
        const { data } = await createClient().from('message_templates').select('*').eq('id', draft.abTest.templateId).eq('status', 'APPROVED').maybeSingle();
        if (cancelled) return;
        if (!data || !campaignSelectable(data as MessageTemplate)) { toast.error(tc('wizard.templateGone')); return; }
        setTemplateB(data as MessageTemplate);
        setVariablesB(draft.abTest.variables as Record<string, VariableMapping>);
        setHeaderMediaUrlB(draft.abTest.headerMediaUrl ?? '');
        setSendExtrasB((draft.abTest.sendExtras ?? {}) as CampaignSendExtras);
      }
    })().catch(() => toast.error(tc('wizard.loadFailed')));
    return () => { cancelled = true; };
  }, [draftId, tc]);

  // ?from= alone (Duplicate) starts from that campaign of this workspace.
  useEffect(() => {
    if (!fromId || !UUID.test(fromId) || editingDraft) return;
    let cancelled = false;
    (async () => {
      const db = createClient();
      const { data: row } = await db.from('broadcasts').select('*').eq('id', fromId).maybeSingle();
      if (cancelled || !row) return;
      if (row.channel === 'sms') { router.replace(`/broadcasts/new/sms?from=${fromId}`); return; }
      const prefill = prefillFromBroadcast(row, (n) => tc('wizard.copyName', { name: n }));
      setName(prefill.name);
      setNameEdited(true);
      setChannel(prefill.channel);
      setText(prefill.text);
      setIgContent(prefill.content);
      setAudience(prefill.audience);
      setVariables(prefill.variables);
      setSendExtras(prefill.sendExtras);
      if (prefill.channel === 'whatsapp' && sendFallbackUiEnabled()) {
        // Not kept in the campaign row. When it cannot be read the member hears it, and the rest of the copy goes on.
        const saved = await fetchCampaignFallback(fromId).catch(() => { toast.error(tc('wizard.loadFailed')); return null; });
        if (cancelled) return;
        setBackup(toFallbackForm(sendFallbackEmailUiEnabled() ? saved?.fallback : withoutEmail(saved?.fallback)));
      }
      if (prefill.templateName) {
        const { data: rows } = await db.from('message_templates').select('*')
          .eq('name', prefill.templateName).eq('language', prefill.templateLanguage ?? 'en_US').in('status', USABLE_STATUSES).limit(1);
        const found = (rows as MessageTemplate[] | null)?.[0];
        const usable = !!found && (!isProductTemplateKind(found.template_kind) || await usableTemplate(found));
        if (cancelled) return;
        // The products belong to the number that campaign was sent from.
        if (usable && prefill.sendExtras.products) setFromNumberId((row as { whatsapp_config_id?: string | null }).whatsapp_config_id ?? null);
        if (usable) setTemplate(found);
        else toast.error(tc('wizard.templateGone'));
      }
      if (!campaignAbTestPublicEnabled() || prefill.channel !== 'whatsapp') return;
      // An A/B campaign keeps its test: version B and the hold-out. 404 = no test.
      const res = await authFetch(`/api/broadcasts/${encodeURIComponent(fromId)}/ab-results`);
      if (cancelled || res.status === 404) return;
      if (!res.ok) throw new Error('ab-results');
      const results = await res.json() as AbResultsView;
      const version = otherVersion(row, results.versions);
      if (cancelled || !version) return;
      const b = prefillVersionB(row, version, results.holdout ?? null);
      setAbOn(true);
      setHoldout(b.holdout);
      const { data: rowsB } = await db.from('message_templates').select('*')
        .eq('name', b.templateName).eq('language', b.templateLanguage ?? 'en_US').eq('status', 'APPROVED').limit(1);
      if (cancelled) return;
      const foundB = (rowsB as MessageTemplate[] | null)?.[0];
      if (!foundB || !campaignSelectable(foundB)) { toast.error(tc('wizard.templateGone')); return; }
      setTemplateB(foundB);
      setVariablesB(b.variables);
      setSendExtrasB(b.sendExtras);
    })().catch(() => toast.error(tc('wizard.loadFailed')));
    return () => { cancelled = true; };
  }, [fromId, editingDraft, tc, router]);

  /** The draft this wizard was opened to finish is replaced by the campaign just created. */
  async function retireDraft() {
    if (draftId) await deleteCampaignDraft(draftId);
  }

  // A change to what the count depends on (the same fields step 2 counts by) clears it until step 2 recounts.
  useEffect(() => setAudienceCount(null), [
    channel, audience.type, audience.tagIds, audience.customField, audience.csvContacts, audience.excludeTagIds,
    audience.segmentId, audience.listId, audience.allowDuplicates, audience.skipRecentDays, audience.onlyOptedIn, audience.countries,
  ]);
  // Instagram campaigns cannot use a CSV (?audience=csv in an Instagram-only workspace).
  useEffect(() => {
    if (channel === 'instagram' && audience.type === 'csv') setAudience({ type: 'all' });
  }, [channel, audience.type]);

  const csvSample = audience.type === 'csv' ? audience.csvContacts?.[0]?.values : undefined;
  // The phone shows version B on version B's steps.
  const onVersionB = step === 'templateB' || step === 'personalizeB';
  const previewedTemplate = onVersionB ? templateB : template;
  const previewedVariables = onVersionB ? variablesB : variables;
  const firstProduct = onVersionB ? undefined : sendExtras.products?.sections.flatMap((s) => s.productRetailerIds)[0];
  const preview = useMemo(
    () => (previewedTemplate ? previewTemplate(previewedTemplate, previewedVariables, { contact: sample.contact, customValues: sample.customValues, csv: csvSample }, firstProduct && (productNames[firstProduct] ?? firstProduct)) : null),
    [previewedTemplate, previewedVariables, sample.contact, sample.customValues, csvSample, firstProduct, productNames],
  );

  const audienceLabel = useMemo(() => {
    const key = audience.type === 'custom_field' ? 'customField' : audience.type;
    return tc(`wizard.audience.${key}`);
  }, [audience.type, tc]);

  async function handleSend(scheduledAt?: string, options?: { whatsappConfigId: string | null; numbers?: NumberChoice }) {
    if (!template || (abTest && !templateB)) return;
    // Only the CSV columns a variable uses travel to the server, so unused columns cannot block the campaign.
    const used = new Set([...Object.values(variables), ...(abTest ? Object.values(variablesB) : [])].flatMap((v) => (v.type === 'csv_column' ? [v.value] : [])));
    if (personMedia) used.add(personMedia);
    const csvContacts = audience.csvContacts?.map(({ values, ...row }): CsvAudienceRow => {
      const kept = Object.fromEntries(Object.entries(values ?? {}).filter(([column]) => used.has(column)));
      return Object.keys(kept).length ? { ...row, values: kept } : row;
    });
    if (csvContacts?.some((row) => Object.values(row.values ?? {}).some((value) => value.length > 1024))) {
      toast.error(t('csvValueTooLong'));
      return;
    }

    const tags = Object.fromEntries(Object.entries(utm).map(([key, value]) => [key, value?.trim()]).filter(([, value]) => value)) as LinkTags;
    try {
      const broadcastId = await createAndSendBroadcast({
        name,
        template,
        audience: {
          type: audience.type,
          tagIds: audience.tagIds,
          customField: audience.customField,
          csvContacts,
          excludeTagIds: audience.excludeTagIds,
          segmentId: audience.segmentId,
          listId: audience.listId,
          ...(audience.type === 'csv' && audience.allowDuplicates ? { allowDuplicates: true } : {}),
          ...(audience.skipRecentDays ? { skipRecentDays: audience.skipRecentDays } : {}),
          ...audienceLimitsOf(audience),
          // The CSV consent tick (Step 2 requires it; the server refuses a CSV audience without it).
          ...(audience.type === 'csv' ? { consentConfirmed: audience.consentConfirmed === true } : {}),
        },
        variables: sentMappings(variables, fallbackEnabled),
        // One per person: no shared link travels, so nobody can get it instead of theirs.
        ...(personMedia ? { headerMediaColumn: personMedia } : { headerMediaUrl }),
        // "Send empty" from a reopened draft travels even when the switch could not be read; it is what happens while it is off.
        ...(!abTest && (fallbackEnabled || missingValues === 'send_empty') ? { missingValues } : {}),
        scheduledAt,
        trackedUrl: trackedUrl.trim() || undefined,
        // Not gated on listTools: a failed read of it must not drop a draft's tags. The server refuses them while switched off.
        ...(trackedUrl.trim() && Object.keys(tags).length ? { utm: tags } : {}),
        sendExtras,
        whatsappConfigId: options?.whatsappConfigId ?? null,
        ...(options?.numbers ? { numbers: options.numbers } : {}),
        clientRequestId,
        ...(chosenSendTime ? { sendTime: chosenSendTime } : { sendWindow }),
        ...(campaignFailureTagPublicEnabled() && failedTag?.tagId ? { failedTag } : {}),
        ...(chosenCap ? { costCap: chosenCap } : {}),
        ...(chosenReplies ? { replies: chosenReplies } : {}),
        ...(quietUntilReply ? { quietUntilReply: true } : {}),
        ...(backupBody ? { fallback: backupBody } : {}),
        ...(abTest && templateB ? { abTest: {
          templateId: templateB.id, variables: sentMappings(variablesB, fallbackEnabled), headerMediaUrl: headerMediaUrlB,
          ...(Object.keys(sendExtrasB).length ? { sendExtras: sendExtrasB } : {}),
          ...(holdout ? { holdout } : {}),
        } } : {}),
      });
      await retireDraft().catch(() => undefined);
      router.push(`/broadcasts/${broadcastId}`);
    } catch (err) {
      const refused = fallbackRefusalOf(err);
      if (refused) { setBackupRefusal(refused); return; }
      // Previously swallowed with console.error — the wizard would
      // just no-op, leaving the user confused. Surface the reason.
      const message = (err as { code?: unknown } | null)?.code === NUMBER_NOT_ALLOWED ? tc('actions.errors.number_not_allowed') : err instanceof Error ? err.message : t('broadcastFailed');
      console.error('Broadcast failed:', err instanceof Error ? err.name : 'unknown');
      toast.error(message);
    }
  }

  async function handleInstagramSend() {
    setIgSending(true);
    try {
      const { id, duplicate } = await createInstagramCampaign({ name: name.trim(), text: igChosen ? '' : text, audience,
        ...(igExtras ? { clientRequestId: igRequestId, ...(igChosen ? { content: igChosen } : {}), ...(later && igScheduled ? { scheduledAt: igScheduled.toISOString() } : {}) } : {}) });
      await retireDraft().catch(() => undefined);
      // The answer to an earlier try got lost. A new request id would send to everybody twice, so that campaign opens, and what it does not have is said.
      if (duplicate) toast.info(tc('wizard.instagramAlreadyMade'));
      router.push(`/broadcasts/${id}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('broadcastFailed'));
    } finally {
      setIgSending(false);
    }
  }

  /**
   * Saves every wizard field as a draft (lib/broadcasts/drafts): no recipients, no sending.
   * Editing a draft replaces it in place; Edit on the list reopens it exactly as it was.
   */
  async function handleSaveDraft() {
    if (!name.trim()) {
      toast.error(t('toastGiveName'));
      return;
    }
    // A draft may wait for its SMS template, but the server takes no half email (v2.3-e): said at its field, not dropped without a word.
    if (backupOffered && fallbackProblem(backup)?.field?.startsWith('email')) return void checkBackup();
    try {
      await saveCampaignDraft({
        name: name.trim(),
        channel,
        ...(channel === 'instagram' ? { text: text.slice(0, 1000) } : {}),
        templateId: channel === 'whatsapp' ? template?.id ?? null : null,
        variables: sentMappings(variables, true),
        headerMediaUrl,
        ...(personMedia ? { headerMediaColumn: personMedia } : {}),
        ...(fallbackEnabled || missingValues === 'send_empty' ? { missingValues } : {}),
        trackedUrl,
        ...(Object.values(utm).some(Boolean) ? { utm } : {}),
        sendExtras: sendExtras as Record<string, unknown>,
        scheduledAt: later && scheduleAt ? scheduleAt : undefined,
        whatsappConfigId: fromNumberId,
        sendWindow,
        ...(sendTime ? { sendTime } : {}),
        ...(severalNumbers && (severalNumbers.mode === 'own' || severalNumbers.ids.length > 1) ? { numbers: severalNumbers } : {}),
        ...(campaignFailureTagPublicEnabled() && failedTag?.tagId ? { failedTag } : {}),
        ...(chosenCap ? { costCap: chosenCap } : {}),
        ...(chosenReplies ? { replies: chosenReplies } : {}),
        ...(quietUntilReply ? { quietUntilReply: true } : {}),
        ...(backupBody ? { fallback: backupBody } : {}),
        ...(abTest ? { abTest: {
          templateId: templateB?.id ?? null, variables: sentMappings(variablesB, true), headerMediaUrl: headerMediaUrlB, sendExtras: sendExtrasB as Record<string, unknown>,
          // As chosen: version B's template may still be missing here.
          ...(holdoutChoice ? { holdout: holdoutChoice } : {}),
        } } : {}),
        audience,
      }, draftId);
    } catch (err) {
      const refused = fallbackRefusalOf(err);
      if (refused) { setBackupRefusal(refused); return; }
      toast.error(t('toastFailedDraft', { error: err instanceof Error ? err.message : '' }));
      return;
    }
    toast.success(t('toastDraftSaved'));
    router.push('/broadcasts');
  }

  const stepLabel = (key: StepKey) => (key === 'details' || key === 'message' || key === 'review'
    ? tc(`wizard.steps.${key}`)
    : t(`steps.${key}`));

  return (
    <div data-support-area="campaigns.new-broadcast" className="mx-auto max-w-6xl">
      {/* Steps down the left on a wide screen (like AiSensy), the step in the middle, the phone preview on the right;
          on smaller screens the steps are an underlined row above. Finished steps can be revisited.
          The phone starts beside the title, so the whole of it shows on a laptop screen. */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_300px] lg:grid-rows-[auto_auto_1fr] min-[75rem]:grid-cols-[172px_minmax(0,1fr)_300px] min-[75rem]:grid-rows-[auto_1fr]">
      <PageHeader
        className="mb-0 min-[75rem]:col-span-2"
        title={t('title')}
        subtitle={t('subtitle')}
        primaryAction={audienceCount !== null && (
          <p className="flex items-baseline gap-2" aria-live="polite">
            <Users className="size-4 self-center text-primary" aria-hidden />
            <strong className="text-2xl font-bold tracking-tight tabular-nums text-foreground">{audienceCount.toLocaleString()}</strong>
            <span className="text-sm text-muted-foreground">{t('recipients', { count: audienceCount })}</span>
          </p>
        )}
      />
      <ol data-support-area="campaigns.new-broadcast.steps" className="flex gap-1 overflow-x-auto [scrollbar-width:none] min-[75rem]:sticky min-[75rem]:top-4 min-[75rem]:flex-col min-[75rem]:gap-0.5 min-[75rem]:self-start min-[75rem]:overflow-visible">
        {steps.map((key, index) => {
          const isActive = index === currentStep;
          const isCompleted = index < currentStep;

          return (
            <li
              key={key}
              aria-current={isActive ? 'step' : undefined}
              className={`flex min-w-0 border-b-2 text-[13px] font-medium whitespace-nowrap transition-colors duration-150 min-[75rem]:flex-none min-[75rem]:border-b-0 ${
                isActive ? 'flex-1 border-primary text-foreground' : isCompleted ? 'flex-none border-primary text-muted-foreground sm:flex-1' : 'flex-none border-border text-muted-foreground sm:flex-1'
              }`}
            >
              <button
                type="button"
                disabled={!isCompleted || isProcessing || igSending}
                onClick={() => go(key)}
                className={`flex min-w-0 items-center gap-2 rounded-sm px-1 pt-1.5 pb-2.5 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring enabled:hover:text-foreground disabled:cursor-default min-[75rem]:w-full min-[75rem]:rounded-[10px] min-[75rem]:px-2.5 min-[75rem]:py-2 ${isActive ? 'min-[75rem]:bg-card min-[75rem]:shadow-[var(--depth)]' : 'min-[75rem]:enabled:hover:bg-foreground/[0.04]'}`}
              >
                <span
                  className={`inline-flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold ${
                    isActive
                      ? 'bg-primary text-primary-foreground'
                      : isCompleted
                        ? 'bg-primary/10 text-primary'
                        : 'bg-muted text-muted-foreground'
                  }`}
                >
                  {isCompleted ? <Check className="size-3" /> : index + 1}
                </span>
                <span className={isActive ? 'truncate' : 'truncate max-sm:sr-only'}>
                  {stepLabel(key)}
                </span>
              </button>
            </li>
          );
        })}
      </ol>

      <div data-support-area="campaigns.new-broadcast.step" className="relative min-h-[400px] min-w-0 rounded-2xl bg-card p-4 shadow-[var(--depth)] sm:p-6">
        <div
          className="transition-opacity duration-300"
          style={{
            opacity: isProcessing ? 0.6 : 1,
            pointerEvents: isProcessing ? 'none' : 'auto',
          }}
        >
          {step === 'details' && (
            <Step0Details
              channel={channel}
              onChannelChange={(next) => {
                setChannel(next);
                setStepKey('details');
                // Instagram campaigns cannot use a CSV audience.
                if (next === 'instagram' && audience.type === 'csv') setAudience({ type: 'all' });
              }}
              whatsappAvailable={whatsappOn}
              instagramAvailable={instagramOn}
              onNext={() => go(channel === 'instagram' ? 'audience' : 'template')}
              onBack={() => router.push('/broadcasts')}
            />
          )}
          {step === 'template' && (
            <AiCampaignAssistant
              onApply={(draft) => {
                if (draft.template.id !== template?.id) setSendExtras({});
                setTemplate(draft.template);
                setVariables(draft.variables);
                if (draft.audience) setAudience({ ...audienceLimitsOf(audience), ...draft.audience });
              }}
            />
          )}
          {step === 'template' && abOffered && (
            <div className="mb-6 rounded-xl border border-border p-4">
              <label className="flex min-h-11 cursor-pointer items-center justify-between gap-3 text-sm text-foreground">
                <span className="flex items-center gap-1">
                  {tc('abTest.title')}
                  <InfoHint text={tc('abTest.hint')} />
                </span>
                <Switch checked={abTest} disabled={template?.status === 'PENDING'} onCheckedChange={setAbOn} />
              </label>
              {template?.status === 'PENDING' && <p className="text-xs text-muted-foreground">{tc('abTest.refused.pending')}</p>}
            </div>
          )}
          {step === 'template' && (
            <Step1ChooseTemplate
              selectedTemplate={template}
              onSelect={(picked) => {
                setTemplate(picked);
                // Location, offer end and coupon belong to one template.
                if (picked.id !== template?.id) setSendExtras({});
              }}
              onNext={() => go('audience')}
              onBack={backToStart}
              products={personalise?.productTemplates === true}
            />
          )}
          {step === 'audience' && (
            <Step2SelectAudience
              channel={channel}
              audience={audience}
              onUpdate={setAudience}
              onCountChange={setAudienceCount}
              listTools={listTools}
              limits={personalise?.audienceLimits === true}
              templateWaba={(template as { waba_id?: string | null } | null)?.waba_id ?? null}
              fromNumberId={fromNumberId}
              onNext={() => go(channel === 'instagram' ? 'message' : 'personalize')}
              onBack={() => (channel === 'instagram' ? backToStart() : go('template'))}
            />
          )}
          {step === 'personalize' && template && (
            <Step3Personalize
              template={template}
              variables={variables}
              onUpdate={setVariables}
              headerMediaUrl={headerMediaUrl}
              onHeaderMediaUrlChange={setHeaderMediaUrl}
              csvColumns={csvColumns}
              trackedUrl={trackedUrl}
              onTrackedUrlChange={setTrackedUrl}
              utmEnabled={listTools !== null}
              utm={utm}
              onUtmChange={setUtm}
              sendExtras={sendExtras}
              onSendExtrasChange={setSendExtras}
              fallbackEnabled={fallbackEnabled}
              oneTimeCodesEnabled={personalise?.oneTimeCodes === true}
              productPicksEnabled={personalise?.productPicks === true}
              duplicatesAllowed={audience.type === 'csv' && audience.allowDuplicates === true}
              missingValues={missingValues}
              onMissingValuesChange={setMissingValues}
              hideMissingChoice={abTest}
              // A reopened draft names a column only while the switch is on, so it is shown even when the read failed.
              mediaPerPersonEnabled={!abTest && (personalise?.mediaPerPerson === true || !!personMedia)}
              headerMediaColumn={personMedia}
              onHeaderMediaColumnChange={setHeaderMediaColumn}
              productChoice={{
                names: productNames,
                onNames: addProductNames,
                fromNumberId,
                // Another number has another catalogue, so its products are chosen again.
                onFromNumberChange: (id) => { setFromNumberId(id); setSendExtras(({ products: _products, ...rest }) => { void _products; return rest; }); },
              }}
              onNext={() => go(abTest ? 'templateB' : 'send')}
              onBack={() => go('audience')}
            />
          )}
          {step === 'templateB' && template && (
            <Step1ChooseTemplate
              selectedTemplate={templateB}
              onSelect={(picked) => {
                const refusal = versionBRefusal(template, picked);
                if (refusal) toast.error(tc(`abTest.refused.${refusal}`));
                else pickTemplateB(picked);
              }}
              onNext={() => go('personalizeB')}
              onBack={() => go('personalize')}
              productEditor={personalise?.productTemplates === true}
            />
          )}
          {step === 'personalizeB' && templateB && (
            <Step3Personalize
              key={templateB.id}
              template={templateB}
              variables={variablesB}
              onUpdate={setVariablesB}
              headerMediaUrl={headerMediaUrlB}
              onHeaderMediaUrlChange={setHeaderMediaUrlB}
              csvColumns={csvColumns}
              trackedUrl={trackedUrl}
              onTrackedUrlChange={setTrackedUrl}
              // Shared tags are typed with version A; here only when version A has no tracked link.
              utmEnabled={listTools !== null && !tracksClicks(template)}
              utm={utm}
              onUtmChange={setUtm}
              sendExtras={sendExtrasB}
              onSendExtrasChange={setSendExtrasB}
              fallbackEnabled={fallbackEnabled}
              oneTimeCodesEnabled={personalise?.oneTimeCodes === true}
              productPicksEnabled={personalise?.productPicks === true}
              duplicatesAllowed={audience.type === 'csv' && audience.allowDuplicates === true}
              hideMissingChoice
              onNext={() => go('send')}
              onBack={() => go('templateB')}
            />
          )}
          {step === 'send' && template && (!abTest || templateB) && (
            <Step4ScheduleSend
              name={name}
              onNameChange={changeName}
              template={template}
              audience={audience}
              onSend={handleSend}
              variables={sentMappings(variables, fallbackEnabled)}
              // For the test send: with one file per person, the first person's.
              headerMediaUrl={personMedia ? audience.csvContacts?.find((row) => row.values?.[personMedia]?.trim())?.values?.[personMedia] : headerMediaUrl}
              sendExtras={sendExtras}
              versionB={abTest && templateB ? { template: templateB, variables: sentMappings(variablesB, fallbackEnabled), headerMediaUrl: headerMediaUrlB, sendExtras: sendExtrasB } : undefined}
              holdout={holdout}
              onHoldoutChange={setHoldout}
              clicksTracked={clicksTracked}
              onSaveDraft={handleSaveDraft}
              later={later}
              onLaterChange={setLater}
              scheduleAt={scheduleAt}
              onScheduleAtChange={setScheduleAt}
              fromNumberId={fromNumberId}
              onFromNumberChange={setFromNumberId}
              sendWindow={sendWindow}
              onSendWindowChange={setSendWindow}
              sendTime={personalise?.localTime || sendTime ? { value: sendTime, onChange: setSendTime } : undefined}
              several={personalise?.multiNumber || severalNumbers ? { value: severalNumbers, onChange: setSeveralNumbers } : undefined}
              failedTag={failedTag}
              onFailedTagChange={setFailedTag}
              replies={personalise?.replyRouting || replies || quietUntilReply
                ? { value: replies, onChange: setReplies, quiet: quietUntilReply, onQuietChange: setQuietUntilReply } : undefined}
              costCapInfo={workspaceCost}
              costCap={costCap}
              onCostCapChange={setCostCap}
              backup={backupOffered ? {
                form: <CampaignBackupForm value={backup} onChange={changeBackup} category={template.category} refusal={backupRefusal} sample={sample} />,
                max: fallbackMax(backup), by: !backup?.email ? 'sms' : backup.smsOff ? 'email' : 'both', check: checkBackup,
              } : undefined}
              onBack={() => go(abTest ? 'personalizeB' : 'personalize')}
              isProcessing={isProcessing}
            />
          )}
          {step === 'message' && (
            <InstagramMessageStep text={text} onTextChange={setText} content={igExtras ? { value: igContent, onChange: setIgContent, options: igOptions, onRetry: loadIgOptions } : undefined} onNext={() => go('review')} onBack={() => go('audience')} />
          )}
          {step === 'review' && (
            <InstagramReviewStep
              name={name}
              onNameChange={changeName}
              sends={igSaved?.name ?? igFlow?.name}
              time={igExtras ? { later, at: scheduleAt, scheduled: igScheduled, timeZone: zoneLoaded ? workspaceZone : null, allowed: planAllows(plan, 'campaign_scheduling'),
                onChange: (time) => { setLater(time.later); setScheduleAt(time.at); } } : undefined}
              audience={audience}
              audienceLabel={audienceLabel}
              sending={igSending}
              onSend={handleInstagramSend}
              onBack={() => go('message')}
            />
          )}
        </div>
      </div>

      <aside data-support-area="campaigns.new-broadcast.preview" aria-label={tc('wizard.preview')} className="lg:sticky lg:-top-5 lg:-mt-5 lg:self-start lg:col-start-2 lg:row-start-1 lg:row-end-4 min-[75rem]:col-start-3 min-[75rem]:row-end-3">
        {channel === 'instagram' ? (
          <InstagramPhonePreview text={igChosen ? '' : text} sampleName={sample.contact?.name || tc('wizard.sampleName')} saved={igSaved?.payload}
            emptyLabel={igFlow ? tc('message.startsFlow', { name: igFlow.name }) : igChosen ? tc(igChosen.type === 'flow' ? 'wizard.flowPick' : 'wizard.savedPick') : tc('wizard.previewEmpty')} />
        ) : (
          <TemplatePhonePreview
            template={preview}
            empty={<p className="m-auto px-4 text-center text-xs text-muted-foreground">{t('previewPick')}</p>}
          />
        )}
      </aside>
      </div>
    </div>
  );
}
