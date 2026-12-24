import { describe, expect, it } from 'vitest';
import { splitQuestion } from './confirm-dialog';

describe('splitQuestion', () => {
  it('puts what follows the question under it', () => {
    expect(splitQuestion('Delete "Offer"? Any active runs end immediately.')).toEqual(['Delete "Offer"?', 'Any active runs end immediately.']);
    expect(splitQuestion('Delete "Need help?"? This cannot be undone.')).toEqual(['Delete "Need help?"?', 'This cannot be undone.']);
    expect(splitQuestion('删除此备注？此操作无法撤销。')).toEqual(['删除此备注？', '此操作无法撤销。']);
    expect(splitQuestion('حذف هذه الملاحظة؟ لا يمكن التراجع عن ذلك.')).toEqual(['حذف هذه الملاحظة؟', 'لا يمكن التراجع عن ذلك.']);
  });

  it('leaves a title that is only a question, or not one, alone', () => {
    for (const title of ['Delete this rule?', 'Delete the rule “Need help?”?', 'Delete "Any news? Ask" from the library?', 'Remove member', '']) {
      expect(splitQuestion(title)).toEqual([title, null]);
    }
  });
});
