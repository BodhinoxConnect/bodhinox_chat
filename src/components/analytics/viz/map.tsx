'use client';

/** One figure on the map of India: the darker a state, the more it has. What has no place on the map is named under it. */

import { useTranslations } from 'next-intl';

import { useWidth, Tooltip, type TipRow } from '@/components/analytics/insights/charts';
import { usePercent } from '@/components/analytics/insights/format';
import { levels } from '@/components/analytics/kit/week-hour-grid';
import { INDIA_SHAPES, INDIA_SIZE } from '@/lib/analytics/india-map';
import { placeRows, STATE_CODES, stateName, type OnMap, type StateCode } from '@/lib/analytics/india-states';
import { cn } from '@/lib/utils';
import { Frame, spoken, useMarks } from './parts';
import { shade } from './plots';
import type { VizProps } from './props';

const SOURCE = 'https://github.com/datameet/maps';
/** Pixels a dot needs to be seen and touched, for places too small to be drawn as a shape. */
const DOT = 4.5;
const LISTED = 4;

export default function IndiaMap(props: VizProps) {
  const t = useTranslations('Analytics.viz.map');
  const placed = placeRows(props.data.rows, props.data.columns[0].additive);
  // The map is a part of its own: its width is only watched from the moment it is there.
  if (placed.states.length) return <Drawn {...props} {...placed} />;
  return (
    <div className="space-y-2 py-6 text-center">
      <p role="status" className="text-sm text-muted-foreground">{t('nothing')}</p>
      <Off off={placed.off} data={props.data} format={props.format} />
    </div>
  );
}

/** What the figures hold besides the states drawn. */
function Off({ off, data, format }: Pick<OnMap, 'off'> & Pick<VizProps, 'data' | 'format'>) {
  const t = useTranslations('Analytics.viz.map');
  return off.length > 0 && (
    <p className="text-xs text-muted-foreground">
      {t('off', { items: off.slice(0, LISTED).map((r) => `${r.label} ${format(r.values[0], data.columns[0].unit)}`).join(', ') })}
      {off.length > LISTED && ` ${t('moreOff', { count: off.length - LISTED })}`}
    </p>
  );
}

function Drawn({ label, data, format, height = 240, values = false, legend = true, onPick, states, off }: VizProps & OnMap) {
  const t = useTranslations('Analytics.viz');
  const percent = usePercent();
  const [ref, width] = useWidth<HTMLDivElement>();
  const column = data.columns[0];
  const byCode = new Map(states.map((s) => [s.code, s]));
  // Places with a figure come first for the arrow keys.
  const places: { code: StateCode; state?: OnMap['states'][number] }[] = [
    ...states.map((state) => ({ code: state.code, state })),
    ...STATE_CODES.filter((code) => !byCode.has(code)).map((code) => ({ code })),
  ];
  const pick = onPick && ((i: number) => { const rows = places[i].state?.rows; if (rows) onPick(rows[0].key, rows.slice(1).map((r) => r.key)); });
  const marks = useMarks(places.length, pick);
  const { at } = marks;

  const beside = legend && width >= 420;
  const size = Math.max(0, Math.min((height * INDIA_SIZE.width) / INDIA_SIZE.height, beside ? width * 0.5 : width));
  // A narrow list has no room for a name and a whole amount.
  const short = beside && width - size < 270;
  const scale = size / INDIA_SIZE.width;
  const [aside, room] = beside ? [0, Math.max(size, 210)] : [(width - size) / 2, width];
  const level = levels([states.map((s) => s.value)]);
  const sum = data.totals[0] ?? data.rows.reduce((all, r) => all + (r.values[0] ?? 0), 0);
  const tip = ({ state }: (typeof places)[number]): TipRow[] => {
    const value = format(state?.value ?? null, column.unit);
    return [column.additive && state?.value != null ? { color: column.color, name: value, value: percent(state.value, sum) } : { color: column.color, name: column.name, value }];
  };
  /** Rows have a colour of their own only while another state filters the page (toViz): they step back. */
  const faded = (state?: OnMap['states'][number]) => !!state?.rows.every((r) => r.color);

  const small = (code: StateCode) => INDIA_SHAPES[code].r * scale < DOT;
  const mark = (i: number) => {
    const { state } = places[i];
    return {
      vectorEffect: 'non-scaling-stroke' as const, strokeWidth: 1,
      className: cn('stroke-grouped-surface transition-opacity duration-150', faded(state) && 'opacity-35', state && onPick && 'cursor-pointer'),
      style: { fill: shade(column.color, state ? level(state.value) : 0) },
      onPointerEnter: () => marks.setActive(i), onPointerDown: () => marks.setActive(i), onClick: state && pick && (() => pick(i)),
    };
  };

  const current = at == null ? null : places[at];
  const shape = current && INDIA_SHAPES[current.code];
  // Under the map the list has a length of its own: the card fits the height of the map to what is around it.
  const most = beside ? Math.max(3, Math.floor(height / 28)) : 5;
  const listed = states.slice(0, states.length <= most ? states.length : most - 1);
  const items = [...states.map((s) => [stateName(s.code), s.value] as const), ...off.map((r) => [r.label, r.values[0]] as const)];

  return (
    <div className="min-w-0 space-y-2">
      <Frame boxRef={ref} marks={marks} summary={t('parts.summary', { label, items: items.map(([name, value]) => `${name} ${format(value, column.unit)}`).join(', ') })}
        announce={current ? spoken(stateName(current.code), tip(current)) : ''}>
        <div className={cn('flex items-center justify-center', beside ? 'gap-6' : 'flex-col gap-4')}>
          {width > 0 && (
            <div dir="ltr" className="relative shrink-0" style={{ width: size, height: size * (INDIA_SIZE.height / INDIA_SIZE.width) }}>
              <svg viewBox={`0 0 ${INDIA_SIZE.width} ${INDIA_SIZE.height}`} aria-hidden className="viz-fade block size-full overflow-visible">
                {places.map(({ code }, i) => <path key={code} d={INDIA_SHAPES[code].d} strokeLinejoin="round" {...mark(i)} />)}
                {/* Islands and cities with a figure are too small to see: a dot on top of their neighbours. */}
                {places.map(({ code, state }, i) => state && small(code) && <circle key={code} cx={INDIA_SHAPES[code].x} cy={INDIA_SHAPES[code].y} r={DOT / scale} {...mark(i)} />)}
                {current && shape && (small(current.code)
                  ? <circle cx={shape.x} cy={shape.y} r={DOT / scale} fill="none" strokeWidth={2} vectorEffect="non-scaling-stroke" className="pointer-events-none stroke-foreground" />
                  : <path d={shape.d} fill="none" strokeWidth={2} strokeLinejoin="round" vectorEffect="non-scaling-stroke" className="pointer-events-none stroke-foreground" />)}
              </svg>
              {values && states.map(({ code, value }) => {
                const { x, y, r } = INDIA_SHAPES[code];
                const text = format(value, column.unit, true);
                return value != null && r * scale * 2.6 >= text.length * 6.5 && (
                  <span key={code} aria-hidden className="pointer-events-none absolute -translate-1/2 rounded bg-grouped-surface/85 px-1 text-xs font-medium tabular-nums" style={{ left: x * scale, top: y * scale }}>{text}</span>
                );
              })}
              {current && shape && (
                // The tooltip may be wider than a small map: it has the room of the chart.
                <div className="pointer-events-none absolute inset-y-0" style={{ left: -aside, width: room }}>
                  <Tooltip x={shape.x * scale + aside} y={shape.y * scale} width={room} title={stateName(current.code)} rows={tip(current)} foot={current.state && onPick ? t('parts.pick') : undefined} />
                </div>
              )}
            </div>
          )}
          {legend && (
            <ul className={cn('grid min-w-0', beside ? 'max-w-sm flex-1' : 'w-full')}>
              {listed.map((state, i) => (
                <li key={state.code} onPointerEnter={() => marks.setActive(i)} onClick={pick && (() => pick(i))}
                  className={cn('flex min-h-7 items-center gap-2 rounded-md px-2 text-[13px] transition-colors duration-150', at === i && 'bg-muted', pick && 'cursor-pointer')}>
                  <i aria-hidden className="size-2.5 shrink-0 rounded-[3px]" style={{ background: shade(column.color, level(state.value)) }} />
                  <span className="min-w-0 flex-1 truncate" title={stateName(state.code)}>{stateName(state.code)}</span>
                  <b className="font-semibold tabular-nums">{format(state.value, column.unit, short)}</b>
                </li>
              ))}
              {listed.length < states.length && <li className="flex min-h-7 items-center px-2 text-xs text-muted-foreground">{t('map.moreStates', { count: states.length - listed.length })}</li>}
            </ul>
          )}
        </div>
      </Frame>
      <Off off={off} data={data} format={format} />
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="whitespace-nowrap">{t.rich('map.credit', {
          source: (text) => <a href={SOURCE} target="_blank" rel="noreferrer" className="underline-offset-2 hover:underline">{text}</a>,
          license: (text) => <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noreferrer" className="underline-offset-2 hover:underline">{text}</a>,
        })}</span>
        {legend && (
          <span aria-hidden className="flex items-center gap-[2px]">
            <span className="me-1">{t('plots.less')}</span>
            {[1, 2, 3, 4, 5].map((l) => <i key={l} className="size-3 rounded-[3px]" style={{ background: shade(column.color, l) }} />)}
            <span className="ms-1">{t('plots.more')}</span>
          </span>
        )}
      </div>
    </div>
  );
}
