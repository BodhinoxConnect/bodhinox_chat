'use client';

// The GB / MB picker beside a storage amount (workspace overrides and the plan editor), so a byte
// limit is never typed in raw bytes.

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import type { ByteUnit } from './console-model';

export function UnitSelect({ value, onChange, label, disabled }: { value: ByteUnit; onChange: (unit: ByteUnit) => void; label: string; disabled?: boolean }) {
  return (
    <Select value={value} disabled={disabled} onValueChange={(v) => { if (v) onChange(v as ByteUnit); }}>
      <SelectTrigger className="min-h-11 w-20 sm:min-h-8" aria-label={label}>
        <SelectValue>{(v: string | null) => v ?? 'GB'}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="GB">GB</SelectItem>
        <SelectItem value="MB">MB</SelectItem>
      </SelectContent>
    </Select>
  );
}
