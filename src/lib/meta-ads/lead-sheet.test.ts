import { describe, expect, it } from 'vitest';
import en from '../../../messages/en.json';
import { LeadSheetRuleBody, leadRow, questionColumns, type SheetLead } from './lead-sheet';

const questions = [
  { key: 'full_name', label: 'Full name', type: 'FULL_NAME' }, { key: 'question_1', label: 'What do you\nneed?', type: 'CUSTOM' },
  { key: 'form', label: 'Form', type: 'CUSTOM' }, { key: 'city', label: null, type: 'CITY' },
];
const lead = (patch: Partial<SheetLead> = {}): SheetLead => ({
  leadgenId: '900000000000000001', createdAt: '2027-01-01T10:00:00+05:30', formName: 'Spring', adName: null, campaignName: 'Festive', questions,
  answers: [{ name: 'FULL_NAME', values: ['=HYPERLINK("x")'] }, { name: 'question_1', values: ['-2', '@home'] }, { name: 'form', values: ['+91 98'] }], ...patch,
});
const header = ['Lead ID', 'Lead created at', 'Form', 'Ad', 'Campaign', 'Full name', 'What do you need?', 'Form (form)', 'city', 'Other answers'];

describe('columns of a form', () => {
  it('uses the question people see, and its key when that name is taken or missing', () => {
    expect([...questionColumns(questions)]).toEqual([['full_name', 'Full name'], ['question_1', 'What do you need?'], ['form', 'Form (form)'], ['city', 'city']]);
    for (const none of [null, undefined, {}, [null, { label: 'x' }]]) expect(questionColumns(none).size).toBe(0);
  });
});

describe('the row of a lead', () => {
  it('puts each value under its column, as typed', () => {
    expect(leadRow(header, lead())).toEqual(['900000000000000001', '2027-01-01T10:00:00+05:30', 'Spring', '', 'Festive', '=HYPERLINK("x")', '-2; @home', '+91 98', '', '']);
  });
  it('follows columns that were moved, whatever their case', () => {
    expect(leadRow(['Notes', 'OTHER ANSWERS', ' lead id ', 'Full name'], lead({ answers: [{ name: 'full_name', values: ['Asha'] }], campaignName: null })))
      .toEqual(['', 'Lead created at: 2027-01-01T10:00:00+05:30\nForm: Spring', '900000000000000001', 'Asha']);
  });
  it('keeps an answer without a column in Other answers', () => {
    const row = leadRow(['Lead ID', 'Lead created at', 'Form', 'Campaign', 'Other answers'], lead({ answers: [{ name: 'full_name', values: ['Asha'] }, { name: 'unknown_key', values: ['y'] }] }));
    expect(row).toEqual(['900000000000000001', '2027-01-01T10:00:00+05:30', 'Spring', 'Festive', 'Full name: Asha\nunknown_key: y']);
  });
  it('is refused without the two columns it needs, or when row 1 does not start in column A', () => {
    for (const bad of [[], ['Name'], header.slice(1), header.slice(0, -1), ['', ...header]]) expect(leadRow(bad, lead())).toBeNull();
  });
});

it('takes only a real spreadsheet id and tab name', () => {
  const rule = { formId: '1', enabled: true, spreadsheetId: 'a'.repeat(30), sheet: 'Leads' };
  expect(LeadSheetRuleBody.safeParse(rule).success).toBe(true);
  for (const bad of [{ spreadsheetId: 'https://docs.google.com/x' }, { spreadsheetId: '../' }, { sheet: '' }, { sheet: "a'!A1:B2" + ':' }, { formId: 'x' }])
    expect(LeadSheetRuleBody.safeParse({ ...rule, ...bad }).success, JSON.stringify(bad)).toBe(false);
});

it('the window says that rows in the sheet stay when a lead or a contact is deleted here', () => {
  expect(en.Ads.forms.sheet.erasureHint).toMatch(/a lead or a contact here, delete the row there too/);
});

it('has a text for every reason', () => {
  expect(Object.keys(en.Ads.leads.sheet.reason).sort()).toEqual(['columns_changed', 'disabled', 'error', 'google_refused', 'google_unavailable', 'lead_erased', 'no_access', 'no_room',
    'no_rule', 'not_connected', 'outcome_unknown', 'plan_locked', 'rule_disabled', 'sheet_not_found', 'tab_not_found', 'workspace_suspended']);
});
