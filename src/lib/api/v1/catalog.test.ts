// v1.2-e: what the dropdown lists may show. A row carrying more than its columns never leaks through a serializer.
import { describe, expect, it } from 'vitest';
import {
  catalogCursor, CUSTOM_FIELD_COLUMNS, FLOW_COLUMNS, NUMBER_COLUMNS, parseTemplateStatus, serializeCustomField, serializeFlow, serializeNumber,
  serializeTag, serializeTemplate, TAG_COLUMNS, TEMPLATE_COLUMNS,
} from './catalog';

const everything = new Proxy({}, { get: (_row, key) => `value of ${String(key)}` }) as Record<string, unknown>;

describe('catalog serializers', () => {
  it.each([
    ['tag', serializeTag, ['id', 'name', 'color', 'category', 'created_at']],
    ['custom field', serializeCustomField, ['id', 'name', 'type', 'options', 'created_at']],
    ['flow', serializeFlow, ['id', 'name', 'status', 'channel_scope', 'trigger_type', 'created_at', 'updated_at']],
    ['template', serializeTemplate, ['id', 'name', 'language', 'category', 'status', 'created_at']],
    ['number', serializeNumber, ['id', 'display_phone_number', 'display_name', 'status', 'is_default', 'quality_rating', 'created_at']],
  ] as const)('a %s has exactly its documented fields', (_name, serialize, keys) => {
    expect(Object.keys(serialize(everything))).toEqual(keys);
  });

  it('names every column and no secret, template text or Meta id', () => {
    for (const columns of [TAG_COLUMNS, CUSTOM_FIELD_COLUMNS, FLOW_COLUMNS, TEMPLATE_COLUMNS, NUMBER_COLUMNS])
      expect(columns).not.toMatch(/\*|token|key|body|header|buttons|rejection|phone_number_id|waba|trigger_config/);
  });
});

describe('catalogCursor', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  it('keeps the moment to the microsecond', () => {
    expect(catalogCursor({ id, createdAt: '2026-12-16T10:00:00.000002+00:00' })).toEqual({ id, createdAt: '2026-12-16T10:00:00.000002Z' });
    expect(catalogCursor({ id, createdAt: '2026-12-16T15:30:00+05:30' })).toEqual({ id, createdAt: '2026-12-16T10:00:00Z' });
  });
  it('is the first page for a time PostgreSQL would refuse', () => {
    for (const createdAt of ['2020', 'null', 'Dec 16 2026', '0000-01-01T00:00:00Z', '2026-13-01T00:00:00Z'])
      expect(catalogCursor({ id, createdAt }), createdAt).toBeNull();
    expect(catalogCursor(null)).toBeNull();
    expect(catalogCursor({ id, createdAt: '2026-02-30T00:00:00Z' })?.createdAt).not.toContain('02-30');
  });
});

describe('parseTemplateStatus', () => {
  it('takes a status in any case and nothing else', () => {
    expect(parseTemplateStatus('approved')).toBe('APPROVED');
    expect(parseTemplateStatus('PENDING_DELETION')).toBe('PENDING_DELETION');
    for (const bad of ['', 'a b', 'x'.repeat(40), "A'B"]) expect(parseTemplateStatus(bad)).toBeNull();
  });
});
