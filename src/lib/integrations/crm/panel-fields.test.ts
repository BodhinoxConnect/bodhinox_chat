import { describe, expect, it } from 'vitest';
import { cleanDate, cleanValue, coreFieldNames, readCore, safeRecordUrl } from './panel-fields';

describe('CRM values shown beside the chat (v2.1-h)', () => {
  it('turns what a CRM answers into one line of plain text', () => {
    expect(cleanValue('  Asha  ')).toBe('Asha');
    expect(cleanValue(42)).toBe('42');
    expect(cleanValue(false)).toBe('false');
    expect(cleanValue({ name: 'Ravi Owner', id: '1' })).toBe('Ravi Owner');
    for (const value of [null, undefined, ['a'], { id: '1' }, Number.NaN, '   ']) expect(cleanValue(value)).toBeNull();
    expect(cleanValue('a\u0000b\nc\u202Ed\u2066e')).toBe('a b cde');
    expect(cleanValue(`x${'\uD800'}y`)).toBe('x y');
    const long = cleanValue('👩‍💻'.repeat(300))!;
    expect([...long].length).toBeLessThanOrEqual(200);
    expect(cleanValue('é'.repeat(500))).toHaveLength(200);
  });

  it('reads the four date forms and nothing else', () => {
    expect(cleanDate('2026-12-18T05:00:00.000Z')).toBe('2026-12-18T05:00:00.000Z');
    expect(cleanDate('2026-12-18T05:00:00+0530')).toBe('2026-12-17T23:30:00.000Z');
    expect(cleanDate('2026-12-18')).toBe('2026-12-18T00:00:00.000Z');
    expect(cleanDate('2026-12-18 05:06:07')).toBe('2026-12-18T05:06:07.000Z');
    expect(cleanDate('1766034000000')).toBe('2025-12-18T05:00:00.000Z');
    for (const bad of ['yesterday', '2026-13-45', '18/12/2026', '', null, 12]) expect(cleanDate(bad)).toBeNull();
  });

  it('knows each CRM and object; plural and capitals are the same object', () => {
    expect(coreFieldNames('hubspot', 'contacts')).toEqual(coreFieldNames('hubspot', 'contact'));
    expect(coreFieldNames('hubspot', 'contact')).toEqual(['firstname', 'lastname', 'hubspot_owner_id', 'lifecyclestage', 'company', 'notes_last_updated']);
    expect(coreFieldNames('zoho', 'Leads')).toContain('Lead_Status');
    expect(coreFieldNames('zoho', 'contact')).not.toContain('Lead_Status');
    expect(coreFieldNames('salesforce', 'contact')).toEqual(['Name', 'OwnerId', 'LastActivityDate']);
    expect(coreFieldNames('leadsquared', 'lead')).toContain('ProspectStage');
    expect(coreFieldNames('hubspot', 'deal')).toEqual([]);
    expect(coreFieldNames('hubspot', 'constructor')).toEqual([]);
  });

  it('fills the five rows, hides ids without a name and an unknown object', () => {
    const values = { firstname: 'Asha', lastname: null, hubspot_owner_id: '123', lifecyclestage: 'lead', company: 'Shop', notes_last_updated: '2026-12-01T00:00:00Z' };
    expect(readCore('hubspot', 'contact', values)).toEqual({ name: 'Asha', owner: null, stage: 'lead', company: 'Shop', last_activity: '2026-12-01T00:00:00.000Z' });
    expect(readCore('hubspot', 'contact', values, { owner: 'Ravi', stage: 'Lead' })).toMatchObject({ owner: 'Ravi', stage: 'Lead' });
    expect(readCore('hubspot', 'contact', { lifecyclestage: '1234567' }).stage).toBeNull();
    expect(readCore('salesforce', 'lead', { Name: 'A B', OwnerId: '005xx' }).owner).toBeNull();
    expect(readCore('zoho', 'lead', { Owner: { name: 'Zed', id: '9' } }).owner).toBe('Zed');
    expect(readCore('hubspot', 'deal', values)).toEqual({ name: null, owner: null, stage: null, company: null, last_activity: null });
  });

  it('links only to https pages of the CRM itself', () => {
    expect(safeRecordUrl('hubspot', 'https://app.hubspot.com/contacts/1/record/0-1/2')).toBe('https://app.hubspot.com/contacts/1/record/0-1/2');
    expect(safeRecordUrl('hubspot', 'https://app-eu1.hubspot.com/contacts/1/record/0-1/2')).not.toBeNull();
    expect(safeRecordUrl('zoho', 'https://crm.zoho.in/crm/org1/tab/Leads/2')).not.toBeNull();
    expect(safeRecordUrl('salesforce', 'https://acme.my.salesforce.com/lightning/r/Lead/00Q/view')).not.toBeNull();
    expect(safeRecordUrl('leadsquared', 'https://in21.leadsquared.com/LeadManagement/LeadDetails?LeadID=x')).not.toBeNull();
    for (const bad of ['http://app.hubspot.com/x', 'https://app.hubspot.com.evil.example/x', 'javascript:alert(1)', 'https://u:p@app.hubspot.com/',
      'https://app.hubspot.com:8443/', 'https://crm.zoho.in/x', null])
      expect(safeRecordUrl('hubspot', bad), String(bad)).toBeNull();
  });
});
