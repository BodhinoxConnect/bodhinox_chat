// Clicks per button of one campaign (backlog 313 b): who opened the link button, who tapped each answer button, and the kinds of
// device and countries of the link's clicks. Numbers and button names only, never a person. The taps are read from the stored
// messages, so old campaigns have them too.
import { Prisma } from '@prisma/client';

import { campaignUsableSql } from '@/lib/analytics/usable-channels';
import { BUTTON_LABEL_MAX } from '@/lib/audience/outcomes';
import { requireFeature } from '@/lib/billing/entitlements';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import type { MessageTemplate } from '@/types';
import { placeLines, type PlaceLine } from './click-places';
import { paymentGroupsJitOff } from './payment-groups';
import { trackedButtonIndex } from './tracking';

/** Tapped texts that are no longer in the template, at most this many per version, most tapped first. */
const MAX_OTHER_TAPS = 20;

export interface VersionButtons {
  /** The A/B version (A, B), or null for a campaign without a test. */
  label: string | null;
  /** The tracked link button; null when there is none. `name` is null when the template no longer has it. */
  link: { name: string | null; people: number; opens: number } | null;
  /** People who tapped each answer button: the template's in its order, then tapped texts it no longer has. */
  answers: { name: string; people: number }[];
}
export interface ButtonClicks {
  versions: VersionButtons[];
  /** Of the link's clicks, for the whole campaign; empty when nothing can be named. */
  devices: PlaceLine[];
  countries: PlaceLine[];
}

interface Version { id: string | null; template_name: string; template_language: string; tracked: boolean }

/** Null when the campaign is not in this workspace, or on a number the member may not use. Throws PlanLimitError without click_tracking. */
export async function buttonClicks(ctx: TenantContext, broadcastId: string): Promise<ButtonClicks | null> {
  const acc = Prisma.sql`${ctx.accountId}::uuid`, campaign = Prisma.sql`${broadcastId}::uuid`;
  const found = await withTenant(ctx, async (tx) => {
    const [whole] = await tx.$queryRaw<Version[]>(Prisma.sql`SELECT NULL::text AS id, template_name, template_language, tracked_url IS NOT NULL AS tracked
      FROM broadcasts WHERE account_id=${acc} AND id=${campaign} AND ${campaignUsableSql(ctx.accountId)}`);
    if (!whole) return null;
    await requireFeature(tx, ctx.accountId, 'click_tracking');
    // The per-recipient lookups cost less than compiling them.
    await paymentGroupsJitOff(tx);
    const tested = await tx.$queryRaw<Version[]>(Prisma.sql`SELECT id::text, template_name, template_language, click_tracked AS tracked
      FROM broadcast_variants WHERE account_id=${acc} AND broadcast_id=${campaign} ORDER BY position`);
    const versions = tested.length ? tested : [whole];
    const templates = await tx.$queryRaw<Pick<MessageTemplate, 'name' | 'language' | 'buttons'>[]>(Prisma.sql`SELECT name, language, buttons
      FROM message_templates WHERE account_id=${acc} AND jsonb_typeof(buttons)='array' AND name IN (${Prisma.join(versions.map((v) => v.template_name))})`);
    const people = await tx.$queryRaw<{ variant_id: string | null; n: number }[]>(Prisma.sql`SELECT variant_id::text, count(*)::int AS n
      FROM broadcast_recipients WHERE account_id=${acc} AND broadcast_id=${campaign} AND clicked_at IS NOT NULL GROUP BY variant_id`);
    const opens = await tx.$queryRaw<{ variant_id: string | null; n: number }[]>(Prisma.sql`SELECT r.variant_id::text, count(*)::int AS n
      FROM broadcast_clicks k JOIN broadcast_recipients r ON r.account_id=k.account_id AND r.id=k.recipient_id
      WHERE k.account_id=${acc} AND k.broadcast_id=${campaign} GROUP BY r.variant_id`);
    // The same join as the campaign_button condition (audience/filter.ts). Without a reply id the text is the customer's own, not a button.
    const taps = await tx.$queryRaw<{ variant_id: string | null; name: string; n: number }[]>(Prisma.sql`
      SELECT r.variant_id::text, btrim(m.content_text) AS name, count(DISTINCT r.id)::int AS n
      FROM broadcast_recipients r
      JOIN messages p ON p.account_id=r.account_id AND p.message_id=r.whatsapp_message_id
      JOIN messages m ON m.account_id=p.account_id AND m.reply_to_message_id=p.id
      WHERE r.account_id=${acc} AND r.broadcast_id=${campaign} AND r.whatsapp_message_id IS NOT NULL
        AND m.reply_to_message_id IS NOT NULL AND m.sender_type='customer' AND m.content_type='interactive'
        AND m.interactive_reply_id IS NOT NULL AND length(btrim(m.content_text)) BETWEEN 1 AND ${BUTTON_LABEL_MAX}
      GROUP BY 1, 2 ORDER BY n DESC, name`);
    return { versions, templates, people, opens, taps };
  });
  if (!found) return null;

  const { versions, templates, people, opens, taps } = found;
  // Without a test every recipient counts for the one version there is.
  const of = <T extends { variant_id: string | null }>(rows: T[], v: Version) => rows.filter((row) => v.id === null || row.variant_id === v.id);
  const sum = (rows: { n: number }[]) => rows.reduce((total, row) => total + row.n, 0);
  const clicked = sum(people);
  // No member can read the table of places: only the lines made here leave the server.
  const places = clicked ? await withTenant({ accountId: ctx.accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ device: string; country: string | null; people: number }[]>(
    Prisma.sql`SELECT device, country, people FROM broadcast_click_places WHERE account_id=${acc} AND broadcast_id=${campaign}`), getWorkerPrisma()) : [];

  return {
    versions: versions.map((v, i) => {
      const buttons = templates.filter((t) => t.name === v.template_name && t.language === v.template_language).flatMap((t) => t.buttons ?? []);
      const tapped = new Map(of(taps, v).map((tap) => [tap.name, tap.n]));
      const own = [...new Set(buttons.filter((b) => b.type === 'QUICK_REPLY').map((b) => b.text.trim()).filter(Boolean))];
      return {
        label: v.id === null ? null : String.fromCharCode(65 + i),
        link: v.tracked ? { name: buttons[trackedButtonIndex({ buttons })]?.text ?? null, people: sum(of(people, v)), opens: sum(of(opens, v)) } : null,
        answers: [
          ...own.map((name) => ({ name, people: tapped.get(name) ?? 0 })),
          ...[...tapped].filter(([name]) => !own.includes(name)).slice(0, MAX_OTHER_TAPS).map(([name, n]) => ({ name, people: n })),
        ],
      };
    }),
    devices: placeLines(places.map((p) => ({ key: p.device, people: p.people })), clicked),
    countries: placeLines(places.map((p) => ({ key: p.country, people: p.people })), clicked),
  };
}
