// Fills a picked saved reply for the composer. Custom fields are read only
// when the text uses `{{custom.*}}`, so ordinary replies cost no request.
// Values are never logged.
import { loadContactCustomValues, loadWorkspaceLists } from './contact-details';
import {
  fillQuickReplyVariables,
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
    const [lists, customValues] = await Promise.all([
      load.lists(accountId),
      load.values(contactId),
    ]);
    return {
      text: fillQuickReplyVariables(text, {
        ...base,
        customFields: lists.customFields,
        customValues,
      }),
      customFailed: false,
    };
  } catch {
    return { text: fillQuickReplyVariables(text, base), customFailed: true };
  }
}
