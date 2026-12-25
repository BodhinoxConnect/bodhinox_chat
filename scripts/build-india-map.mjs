// Makes src/lib/analytics/india-map.ts, the shapes of the Map chart, from one file of DataMeet:
//   https://github.com/datameet/maps/tree/b3fbbde595310b397a55d718e0958ce249a4fa1f/States (Admin2.shp and Admin2.dbf, CC BY 4.0)
// Run it only to change the shapes: node scripts/build-india-map.mjs <folder with the two files>
// Borders are simplified once for both neighbours, so states still meet without gaps.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const CODES = {
  'Arunachal Pradesh': 'AR', Assam: 'AS', Chandigarh: 'CH', Karnataka: 'KA', Manipur: 'MN', Meghalaya: 'ML', Mizoram: 'MZ', Nagaland: 'NL', Punjab: 'PB',
  Rajasthan: 'RJ', Sikkim: 'SK', Tripura: 'TR', Uttarakhand: 'UK', Telangana: 'TS', Bihar: 'BR', Kerala: 'KL', 'Madhya Pradesh': 'MP', 'Andaman & Nicobar': 'AN',
  Gujarat: 'GJ', Lakshadweep: 'LD', Odisha: 'OD', 'Dadra and Nagar Haveli and Daman and Diu': 'DH', 'Jammu & Kashmir': 'JK', Chhattisgarh: 'CG', Delhi: 'DL',
  Goa: 'GA', Haryana: 'HR', 'Himachal Pradesh': 'HP', Jharkhand: 'JH', 'Tamil Nadu': 'TN', 'Uttar Pradesh': 'UP', 'West Bengal': 'WB', 'Andhra Pradesh': 'AP',
  Puducherry: 'PY', Maharashtra: 'MH', Ladakh: 'LA',
};
const WIDTH = 1000;
const TOLERANCE = 1.1; // of 1000: under half a pixel on a card
const dir = process.argv[2];

const dbf = readFileSync(join(dir, 'Admin2.dbf'));
const [count, head, wide] = [dbf.readUInt32LE(4), dbf.readUInt16LE(8), dbf.readUInt16LE(10)];
const shp = readFileSync(join(dir, 'Admin2.shp'));

// Equal area around the middle of India, so a state is as large on the map as it is on the ground.
const rad = Math.PI / 180, lat0 = 23 * rad, lon0 = 82.5 * rad;
const project = (lon, lat) => {
  const [l, p] = [lon * rad - lon0, lat * rad];
  const k = Math.sqrt(2 / (1 + Math.sin(lat0) * Math.sin(p) + Math.cos(lat0) * Math.cos(p) * Math.cos(l)));
  return [k * Math.cos(p) * Math.sin(l), -k * (Math.cos(lat0) * Math.sin(p) - Math.sin(lat0) * Math.cos(p) * Math.cos(l))];
};

const states = [];
for (let at = 100, i = 0; at < shp.length; at += 8 + shp.readInt32BE(at + 4) * 2, i++) {
  const p = at + 8, parts = shp.readInt32LE(p + 36), points = shp.readInt32LE(p + 40), base = p + 44 + parts * 4;
  const starts = [...Array.from({ length: parts }, (_, k) => shp.readInt32LE(p + 44 + k * 4)), points];
  const name = dbf.subarray(head + i * wide + 1, head + (i + 1) * wide).toString('utf8').trim();
  if (!CODES[name]) throw new Error(`Unknown state ${name}`);
  states.push({ code: CODES[name], rings: starts.slice(0, -1).map((from, k) => Array.from({ length: starts[k + 1] - from }, (_, n) =>
    project(shp.readDoubleLE(base + (from + n) * 16), shp.readDoubleLE(base + (from + n) * 16 + 8)))) });
}
if (states.length !== count || count !== 36) throw new Error('Expected 36 states and union territories');

const every = states.flatMap((s) => s.rings.flat());
const low = [0, 1].map((k) => every.reduce((m, p) => Math.min(m, p[k]), Infinity)), high = [0, 1].map((k) => every.reduce((m, p) => Math.max(m, p[k]), -Infinity));
const scale = WIDTH / (high[0] - low[0]);
const area = (ring) => ring.reduce((sum, [x, y], i) => { const [a, b] = ring[(i + 1) % ring.length]; return sum + x * b - a * y; }, 0) / 2;

// On a very fine grid, points that are meant to be the same are the same. Rings are open: the last point does not repeat the first.
for (const s of states) s.rings = s.rings.map((ring) => ring.map((p) => p.map((v, k) => Math.round((v - low[k]) * scale * 1e4) / 1e4)))
  .map((ring) => ring.filter((p, i) => { const q = ring[(i + 1) % ring.length]; return p[0] !== q[0] || p[1] !== q[1]; })).filter((ring) => ring.length > 2);

// A border is cut where a third neighbour or the coast begins.
const key = (p) => `${p[0]},${p[1]}`;
const beside = new Map(), cuts = new Set();
for (const { rings } of states) for (const ring of rings) ring.forEach((p, i) => {
  const pair = [key(ring.at(i - 1)), key(ring[(i + 1) % ring.length])].sort().join(' ');
  const known = beside.get(key(p));
  if (known === undefined) beside.set(key(p), pair); else if (known !== pair) cuts.add(key(p));
});

/** Douglas-Peucker; both ends stay. */
function simple(line) {
  const keep = new Uint8Array(line.length); keep[0] = keep[line.length - 1] = 1;
  const stack = [[0, line.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = line[a], dx = line[b][0] - ax, dy = line[b][1] - ay, long = dx * dx + dy * dy;
    let far = 0, most = TOLERANCE;
    for (let i = a + 1; i < b; i++) {
      const [x, y] = line[i], t = long ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / long)) : 0;
      const d = Math.hypot(x - ax - t * dx, y - ay - t * dy);
      if (d > most) [far, most] = [i, d];
    }
    if (far) { keep[far] = 1; stack.push([a, far], [far, b]); }
  }
  return line.filter((_, i) => keep[i]);
}
/** The same result from either side of a border. */
const border = (line) => {
  const [a, b] = [line, [...line].reverse()].map((l) => l.map(key).join(' '));
  return a <= b ? simple(line) : simple([...line].reverse()).reverse();
};
function shrink(ring) {
  let from = ring.findIndex((p) => cuts.has(key(p)));
  if (from < 0) from = ring.reduce((best, p, i) => (key(p) < key(ring[best]) ? i : best), 0);
  const turned = [...ring.slice(from), ...ring.slice(0, from), ring[from]];
  const out = [];
  for (let i = 1, start = 0; i < turned.length; i++) if (i === turned.length - 1 || cuts.has(key(turned[i]))) { out.push(...border(turned.slice(start, i + 1)).slice(0, -1)); start = i; }
  return out;
}

const inside = (ring, x, y) => ring.reduce((odd, [ax, ay], i) => { const [bx, by] = ring.at(i - 1); return (ay > y) !== (by > y) && x < ((bx - ax) * (y - ay)) / (by - ay) + ax ? !odd : odd; }, false);
const edge = (ring, x, y) => Math.min(...ring.map(([ax, ay], i) => {
  const [bx, by] = ring.at(i - 1), dx = bx - ax, dy = by - ay, t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(x - ax - t * dx, y - ay - t * dy);
}));

const n = (v) => String(Math.round(v));
const lines = states.map(({ code, rings }) => {
  const sizes = rings.map((ring) => Math.abs(area(ring)));
  const main = rings[sizes.indexOf(Math.max(...sizes))];
  const drawn = rings.filter((ring, i) => ring === main || sizes[i] > 6).map((ring) => { const short = shrink(ring); return short.length > 2 ? short : ring === main ? ring : null; }).filter(Boolean);
  const d = drawn.map((ring) => {
    const points = ring.map((p) => p.map(Math.round)).filter((p, i, all) => !i || p[0] !== all[i - 1][0] || p[1] !== all[i - 1][1]);
    return `M${points[0].join(' ')}l${points.slice(1).map((p, i) => `${n(p[0] - points[i][0])} ${n(p[1] - points[i][1])}`).join(' ')}z`.replace(/ -/g, '-');
  }).join('');
  // The middle of the widest part, for the label and the tooltip; r is how much room there is around it.
  const shape = drawn.find((ring) => Math.abs(area(ring)) === Math.max(...drawn.map((r) => Math.abs(area(r)))));
  const [xs, ys] = [0, 1].map((k) => shape.map((p) => p[k]));
  let best = { x: xs[0], y: ys[0], r: 0 };
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  for (let a = 0; a <= 40; a++) for (let b = 0; b <= 40; b++) {
    const x = x0 + ((x1 - x0) * a) / 40, y = y0 + ((y1 - y0) * b) / 40;
    if (inside(shape, x, y)) { const r = edge(shape, x, y); if (r > best.r) best = { x, y, r }; }
  }
  return `  ${code}: { x: ${n(best.x)}, y: ${n(best.y)}, r: ${n(best.r)}, d: '${d}' },`;
}).sort();

writeFileSync('src/lib/analytics/india-map.ts', `// Made by scripts/build-india-map.mjs. Do not edit by hand.
// State and union territory boundaries: DataMeet India community (https://github.com/datameet/maps), CC BY 4.0,
// https://creativecommons.org/licenses/by/4.0/. Changed: projected and simplified. See docs/licenses/datameet-maps.md.

export const INDIA_SIZE = { width: ${WIDTH}, height: ${Math.ceil((high[1] - low[1]) * scale)} };

/** Each shape, the middle of its widest part and the room around that point. */
export const INDIA_SHAPES = {
${lines.join('\n')}
} as const satisfies Record<string, { x: number; y: number; r: number; d: string }>;
`);
