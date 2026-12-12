/**
 * Shared display config for message_templates.status.
 *
 * The DB stores Meta's raw enum (DRAFT / APPROVED / PENDING / REJECTED /
 * PAUSED / DISABLED / IN_APPEAL / PENDING_DELETION) — the UI maps it to
 * a human label + dark-theme badge classes here so the template manager,
 * inbox picker, and broadcast picker stay aligned.
 * Labels are getters: in the browser this module can load before the catalogue
 * arrives, and a label read then would stay the raw key ("TemplateStatus.APPROVED").
 */

import type { MessageTemplateStatus } from '@/types';
import { getT } from '@/lib/i18n/translate';

export interface TemplateStatusDisplay {
  label: string;
  classes: string;
}

const t = getT('TemplateStatus');

export const templateStatusConfig: Record<
  MessageTemplateStatus,
  TemplateStatusDisplay
> = {
  DRAFT: {
    get label() { return t('DRAFT'); },
    classes: 'bg-slate-600/15 text-slate-700 border-slate-600/30 dark:bg-slate-600/20 dark:text-muted-foreground',
  },
  PENDING: {
    get label() { return t('PENDING'); },
    classes: 'bg-yellow-600/20 text-yellow-800 border-yellow-600/30 dark:text-yellow-400',
  },
  APPROVED: {
    get label() { return t('APPROVED'); },
    classes: 'bg-primary/15 text-blue-800 border-primary/30 dark:bg-primary/20 dark:text-primary',
  },
  REJECTED: {
    get label() { return t('REJECTED'); },
    classes: 'bg-red-600/15 text-red-700 border-red-600/30 dark:bg-red-600/20 dark:text-red-400',
  },
  PAUSED: {
    get label() { return t('PAUSED'); },
    classes: 'bg-orange-600/15 text-orange-800 border-orange-600/30 dark:bg-orange-600/20 dark:text-orange-400',
  },
  DISABLED: {
    get label() { return t('DISABLED'); },
    classes: 'bg-red-900/15 text-red-800 border-red-900/30 dark:bg-red-900/30 dark:text-red-500 dark:border-red-900/40',
  },
  IN_APPEAL: {
    get label() { return t('IN_APPEAL'); },
    classes: 'bg-blue-600/15 text-blue-800 border-blue-600/30 dark:bg-blue-600/20 dark:text-blue-400',
  },
  PENDING_DELETION: {
    get label() { return t('PENDING_DELETION'); },
    classes: 'bg-slate-700/15 text-slate-700 border-slate-700/30 dark:bg-slate-700/30 dark:text-muted-foreground dark:border-slate-700/40',
  },
};
