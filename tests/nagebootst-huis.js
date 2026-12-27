// Een huis met batterij, per minuut nagebootst op echte prijzen. Omdat we hier alles weten, kennen we de echte
// besparing en kunnen we zien hoe dicht de berekening op tellerstanden daarbij komt.
"use strict";
const wh = (x) => Math.round(x * 1000);
module.exports = function huis({ prijzen, zon = 0, cap = 9, kw = 5, eff = 0.95, stil = false, kosten, zaad = 7 }) {
  let s = zaad; const R = () => { s |= 0; s = s + 0x6D2B79F5 | 0; let t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  const tijden = [...prijzen.keys()].sort((a, b) => a - b), dag = {}; tijden.forEach((t) => (dag[prijzen.get(t)[1]] ??= []).push(prijzen.get(t)[0]));
  for (const k in dag) { const a = dag[k].sort((x, y) => x - y); dag[k] = [a[Math.floor(a.length * 0.15)], a[Math.floor(a.length * 0.62)], 0.3 + R() * 0.9]; }
  let soc = 2, st = [10234.5, 4310.2, 1820.4, 1650.1], echt = 0;
  const standen = [[tijden[0], ...st.map(wh), Math.round(soc / cap * 100)]];
  for (const t of tijden) {
    const [p, d, uur] = prijzen.get(t), [laag, hoog, wolk] = dag[d], v = [0, 0, 0, 0], piek = R() < 0.25 ? 1.5 + R() * 2 : 0; let i0 = 0, e0 = 0;
    for (let m = 0; m < 15; m++) {
      const u = uur + ((t % 3600) / 60 + m) / 60, z = u > 7.5 && u < 17.5 ? Math.sin(Math.PI * (u - 7.5) / 10) * zon * wolk * (0.5 + R()) : 0;
      const n = 0.25 + (u > 17 && u < 22 ? 0.35 : 0) + (m < 6 ? piek : 0) - z; let b = 0;
      if (!stil) { if (p <= laag && soc < cap) b = Math.min(kw, (cap - soc) * 60 / eff); else if (p >= hoog && n > 0 && soc > 0) b = -Math.min(kw, n, soc * 60 * eff); else if (n < 0 && soc < cap) b = Math.min(kw, -n, (cap - soc) * 60 / eff); }
      soc += b > 0 ? b * eff / 60 : b / eff / 60; const g = n + b;
      if (g > 0) v[0] += g / 60; else v[1] -= g / 60; if (n > 0) i0 += n / 60; else e0 -= n / 60; if (b > 0) v[2] += b / 60; else v[3] -= b / 60;
    }
    if (kosten) echt += kosten(p, i0, e0) - kosten(p, v[0], v[1]);
    st = st.map((x, i) => x + v[i]); standen.push([t + 900, ...st.map(wh), Math.round(soc / cap * 100)]);
  }
  return { standen, echt };
};
