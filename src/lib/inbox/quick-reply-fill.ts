// Fills a picked saved reply for the composer. Custom fields are read only
// when the text uses `{{custom.*}}`, so ordinary replies cost no request.
// The field list is cached for the session, so a field named in the text but
// missing from it is re-read once (it may be new or renamed); a field still
// unknown is reported so the agent checks the draft before sending.
// Values are never logged.
import { loadContactCustomValues, loadWorkspaceLists } from './contact-details';
import {
  fillQuickReplyVariables,
  hasUnknownCustomField,
  usesCustomVariables,
  type QuickReplyVariableContext,
} from './quick-reply-variables';

export async function fillPickedQuickReply(
  text: string,
  base: Omit<QuickReplyVariableContext, 'customFields' | 'customValues'>,
  contactId: string | null,
  accountId: string | null,
  load = { lists: loadWorkspaceLists, values: loadContactCustomValues }
): Promise<{ text: string; customFailed: boolean }> {
  if (!usesCustomVariables(text)) {
    return { text: fillQuickReplyVariables(text, base), customFailed: false };
  }
  if (!contactId || !accountId) {
    return { text: fillQuickReplyVariables(text, base), customFailed: true };
  }
  try {
    const [cached, customValues] = await Promise.all([
      load.lists(accountId),
      load.values(contactId),
    ]);
    let lists = cached;
    if (hasUnknownCustomField(text, lists.customFields)) {
      lists = await load.lists(accountId, { fresh: true });
    }
    return {
      text: fillQuickReplyVariables(text, {
        ...base,
        customFields: lists.customFields,
        customValues,
      }),
      customFailed: hasUnknownCustomField(text, lists.customFields),
    };
  } catch {
    return { text: fillQuickReplyVariables(text, base), customFailed: true };
  }
}
