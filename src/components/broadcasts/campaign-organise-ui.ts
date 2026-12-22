import { LABEL_COLORS, type LabelColor } from '@/types';

/** Before any campaign: `archived_at` later than this reads as "is archived" through the data contract. */
export const ARCHIVE_EPOCH = '1970-01-01T00:00:00.000Z';

/** A label has no stored colour: the same name always gets the same one, whatever its case. */
export function labelColor(name: string): LabelColor {
  let hash = 0;
  for (const char of name.toLowerCase()) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return LABEL_COLORS[hash % LABEL_COLORS.length];
}
