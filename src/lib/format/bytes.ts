const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const;

/** 1536 -> { value: 1.5, unit: 'KB' } (binary units, as plans define storage). */
export function splitBytes(bytes: number): { value: number; unit: (typeof UNITS)[number] } {
  let value = Math.max(0, bytes);
  let i = 0;
  while (value >= 1024 && i < UNITS.length - 1) {
    value /= 1024;
    i += 1;
  }
  return { value: i === 0 ? value : Math.round(value * 10) / 10, unit: UNITS[i] };
}
