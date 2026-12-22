import type { VizData, VizUnit } from '@/lib/analytics/viz';

/** What every chart type of a custom dashboard takes, so one can replace another in place. */
export interface VizProps {
  /** The card's title, read out as the chart's name. */
  label: string;
  data: VizData;
  /** `compact` for the few pixels of an axis: ₹1.2L. */
  format: (value: number | null, unit: VizUnit, compact?: boolean) => string;
  /** Height of the plot in pixels. */
  height?: number;
  /** Write values on the marks where there is room. */
  values?: boolean;
  /** Name the colours beside or under the chart. */
  legend?: boolean;
  /** A goal: a level on time charts, the end of the arc on a gauge, "of 500" on a number. */
  target?: number | null;
  /** Opens a row (click, tap or Enter). */
  onPick?: (rowKey: string) => void;
}
