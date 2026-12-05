// build_europa_kaart.mjs — zet Natural Earth-landsgrenzen eenmalig om naar een kleine,
// vooraf geprojecteerde kaart van Europa voor /europa.
//
// Gebruik (eenmalig, of als de uitsnede anders moet):
//   node scripts/build_europa_kaart.mjs pad/naar/ne_50m_admin_0_countries.geojson
//
// Bron: Natural Earth 1:50m Admin 0 – Countries (publiek domein),
// https://github.com/nvkelso/natural-earth-vector/blob/master/geojson/ne_50m_admin_0_countries.geojson
//
// Output: public/data/europa-kaart.json
//   { viewBox: "0 0 W H", projectie: {...}, landen: { NL: { d: "M..Z", x, y }, ... } }
// x/y is het labelpunt (zwaartepunt van het grootste stuk land). Projectie: Lambert
// azimutaal gelijkvlakkig rond 10°O 52°N (zoals EPSG:3035), zodat Europa niet uitrekt.
// De pagina hoeft daardoor geen kaartbibliotheek te laden.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT = path.join(ROOT, 'public/data/europa-kaart.json');

// Ruwe voorselectie in graden (houdt o.a. de datumgrens van Rusland buiten de deur).
const LON_MIN = -35, LON_MAX = 60, LAT_MIN = 25, LAT_MAX = 75;
// De eigenlijke uitsnede is een rechthoek ná projectie: van Ierland/Portugal tot de
// Baltische staten en Roemenië, van Zuid-Spanje tot midden-Noorwegen.
const UITSNEDE = { west: [-11, 52], oost: [30, 50], noord: [10, 64.5], zuid: [10, 35.5] };
const LON0 = 10 * Math.PI / 180, LAT0 = 52 * Math.PI / 180;
const WIDTH = 1000;
const SIMPLIFY_PX = 0.7;   // Douglas-Peucker-tolerantie in pixels
const MIN_AREA_PX = 4;     // kleinere eilandjes vallen weg

function laea(lon, lat) {
  const lam = lon * Math.PI / 180, phi = lat * Math.PI / 180;
  const k = Math.sqrt(2 / (1 + Math.sin(LAT0) * Math.sin(phi)
    + Math.cos(LAT0) * Math.cos(phi) * Math.cos(lam - LON0)));
  const x = k * Math.cos(phi) * Math.sin(lam - LON0);
  const y = k * (Math.cos(LAT0) * Math.sin(phi) - Math.sin(LAT0) * Math.cos(phi) * Math.cos(lam - LON0));
  return [x, -y]; // SVG: y naar beneden
}

// Sutherland-Hodgman tegen de lon/lat-rechthoek.
function clipRing(ring) {
  const clip = (pts, inside, inter) => {
    const out = [];
    if (!pts.length) return out;
    let prev = pts[pts.length - 1];
    for (const cur of pts) {
      if (inside(cur)) {
        if (!inside(prev)) out.push(inter(prev, cur));
        out.push(cur);
      } else if (inside(prev)) {
        out.push(inter(prev, cur));
      }
      prev = cur;
    }
    return out;
  };
  const ix = (a, b, x) => [x, a[1] + (x - a[0]) / (b[0] - a[0]) * (b[1] - a[1])];
  const iy = (a, b, y) => [a[0] + (y - a[1]) / (b[1] - a[1]) * (b[0] - a[0]), y];
  let p = ring;
  p = clip(p, q => q[0] >= LON_MIN, (a, b) => ix(a, b, LON_MIN));
  p = clip(p, q => q[0] <= LON_MAX, (a, b) => ix(a, b, LON_MAX));
  p = clip(p, q => q[1] >= LAT_MIN, (a, b) => iy(a, b, LAT_MIN));
  p = clip(p, q => q[1] <= LAT_MAX, (a, b) => iy(a, b, LAT_MAX));
  return p;
}

// Extra punten op lange (geknipte) randen, zodat ze na projectie netjes krommen.
function densify(ring, step = 0.5) {
  const out = [];
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length];
    out.push(a);
    const n = Math.floor(Math.max(Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1])) / step);
    for (let k = 1; k < n; k++) out.push([a[0] + k / n * (b[0] - a[0]), a[1] + k / n * (b[1] - a[1])]);
  }
  return out;
}

function douglasPeucker(points, tol) {
  if (points.length < 3) return points;
  const keep = new Array(points.length).fill(false);
  keep[0] = keep[points.length - 1] = true;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [s, e] = stack.pop();
    const [ax, ay] = points[s], [bx, by] = points[e];
    const dx = bx - ax, dy = by - ay, norm = Math.hypot(dx, dy) || 1e-9;
    let best = 0, idx = -1;
    for (let i = s + 1; i < e; i++) {
      const [px, py] = points[i];
      const d = Math.abs(dy * px - dx * py + bx * ay - by * ax) / norm;
      if (d > best) { best = d; idx = i; }
    }
    if (best > tol && idx > 0) { keep[idx] = true; stack.push([s, idx], [idx, e]); }
  }
  return points.filter((_, i) => keep[i]);
}

function areaCentroid(pts) {
  let a = 0, cx = 0, cy = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x0, y0] = pts[i], [x1, y1] = pts[(i + 1) % pts.length];
    const c = x0 * y1 - x1 * y0;
    a += c; cx += (x0 + x1) * c; cy += (y0 + y1) * c;
  }
  a *= 0.5;
  if (Math.abs(a) < 1e-12) return [0, pts[0][0], pts[0][1]];
  return [Math.abs(a), cx / (6 * a), cy / (6 * a)];
}

function iso2(p) {
  for (const k of ['ISO_A2_EH', 'ISO_A2', 'WB_A2']) {
    if (p[k] && p[k] !== '-99') return p[k];
  }
  if (p.ADMIN === 'Kosovo') return 'XK';
  return null;
}

const src = process.argv[2];
if (!src) {
  console.error('Gebruik: node scripts/build_europa_kaart.mjs ne_50m_admin_0_countries.geojson');
  process.exit(1);
}
const data = JSON.parse(fs.readFileSync(src, 'utf8'));

const raw = {};
for (const f of data.features) {
  const code = iso2(f.properties);
  if (!code || !f.geometry) continue;
  const g = f.geometry;
  const polys = g.type === 'MultiPolygon' ? g.coordinates : [g.coordinates];
  for (const poly of polys) {
    const ring = clipRing(poly[0].map(([x, y]) => [x, y])); // alleen buitenring
    if (ring.length < 3) continue;
    (raw[code] ||= []).push(densify(ring).map(([x, y]) => laea(x, y)));
  }
}

const minx = laea(...UITSNEDE.west)[0], maxx = laea(...UITSNEDE.oost)[0];
const miny = laea(...UITSNEDE.noord)[1], maxy = laea(...UITSNEDE.zuid)[1];
const scale = WIDTH / (maxx - minx);
const height = (maxy - miny) * scale;

// Sutherland-Hodgman tegen de pixelrechthoek 0..WIDTH x 0..height.
function clipPx(ring) {
  const clip = (pts, inside, inter) => {
    const out = [];
    if (!pts.length) return out;
    let prev = pts[pts.length - 1];
    for (const cur of pts) {
      if (inside(cur)) { if (!inside(prev)) out.push(inter(prev, cur)); out.push(cur); }
      else if (inside(prev)) out.push(inter(prev, cur));
      prev = cur;
    }
    return out;
  };
  const ix = (a, b, x) => [x, a[1] + (x - a[0]) / (b[0] - a[0]) * (b[1] - a[1])];
  const iy = (a, b, y) => [a[0] + (y - a[1]) / (b[1] - a[1]) * (b[0] - a[0]), y];
  let p = ring;
  p = clip(p, (q) => q[0] >= 0, (a, b) => ix(a, b, 0));
  p = clip(p, (q) => q[0] <= WIDTH, (a, b) => ix(a, b, WIDTH));
  p = clip(p, (q) => q[1] >= 0, (a, b) => iy(a, b, 0));
  p = clip(p, (q) => q[1] <= height, (a, b) => iy(a, b, height));
  return p;
}

const landen = {};
for (const code of Object.keys(raw).sort()) {
  const parts = [];
  let best = [0, 0, 0];
  for (const r of raw[code]) {
    let pts = clipPx(r.map(([x, y]) => [(x - minx) * scale, (y - miny) * scale]));
    if (pts.length < 3) continue;
    // Ring als open lijn vereenvoudigen: begin == eind zou elke afstand 0 maken.
    const [fx, fy] = pts[0], [lx, ly] = pts[pts.length - 1];
    if (fx === lx && fy === ly) pts = pts.slice(0, -1);
    pts = douglasPeucker(pts, SIMPLIFY_PX);
    if (pts.length < 3) continue;
    const ac = areaCentroid(pts);
    if (ac[0] < MIN_AREA_PX) continue;
    if (ac[0] > best[0]) best = ac;
    parts.push('M' + pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join('L') + 'Z');
  }
  if (parts.length) landen[code] = { d: parts.join(''), x: +best[1].toFixed(1), y: +best[2].toFixed(1) };
}

const out = {
  bron: 'Natural Earth 1:50m (publiek domein)',
  viewBox: `0 0 ${WIDTH} ${Math.round(height)}`,
  projectie: { type: 'laea', lon0: 10, lat0: 52, minx, miny, scale },
  landen,
};
fs.writeFileSync(OUTPUT, JSON.stringify(out));
console.log(`${Object.keys(landen).length} landen, ${(fs.statSync(OUTPUT).size / 1024).toFixed(0)} KB -> ${OUTPUT}`);
