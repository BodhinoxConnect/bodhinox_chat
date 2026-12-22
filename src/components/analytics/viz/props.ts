import type { LineKind } from '@/lib/analytics/explore/calc';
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
  /** Lines over the first figure of a line, area or column chart. */
  lines?: readonly LineKind[];
  /** Stacked types: every bar is a whole of 100%. */
  share?: boolean;
  /** Table: a bar or a shade behind each value, by its size within its column (within the whole table when the columns are parts). */
  cells?: 'plain' | 'bars' | 'heat';
  /** The columns are the parts of one figure, so a row has a total of its own. */
  split?: boolean;
  /** Opens a row (click, tap or Enter). A mark that stands for several rows names the others too. */
  onPick?: (rowKey: string, also?: string[]) => void;
}
