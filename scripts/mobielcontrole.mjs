// Opent pagina's als telefoon in een echte (onzichtbare) Chrome en meldt wat daar niet goed werkt:
// zijwaarts schuiven, te kleine knoppen of letters, invoervelden waarop een iPhone inzoomt, te weinig
// contrast, en velden of knoppen zonder naam voor een schermlezer.
// Gebruik: node scripts/mobielcontrole.mjs [kern|alle|/pad,/pad] [breedte=360] [--foto=map] [--donker] [--snelheid]
// --snelheid meet de laadtijd op een trage telefoon (4x tragere processor, 4G van 1,6 Mbit/s).
import fs from "fs"; import path from "path"; import http from "http"; import os from "os"; import zlib from "zlib";
import { spawn } from "child_process"; import { fileURLToPath } from "url";

const arg = process.argv.slice(2), opt = Object.fromEntries(arg.filter((a) => a.startsWith("--")).map((a) => a.slice(2).split("=")));
const [welk = "kern", br = "360"] = arg.filter((a) => !a.startsWith("--"));
const breedte = +br, poort = +process.env.POORT || 8850, dp = poort + 1000;
const PUB = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const TYPE = { ".html": "text/html;charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".webp": "image/webp", ".jpg": "image/jpeg" };
const gz = {};
http.createServer((q, r) => {
  const u = decodeURIComponent(q.url.split("?")[0]);
  if (/^\/(api|_vercel)/.test(u)) { r.statusCode = 204; return r.end(); }
  const f = [u, u + ".html", u + "/index.html"].map((x) => path.join(PUB, x)).find((x) => fs.existsSync(x) && fs.statSync(x).isFile());
  if (!f) { r.statusCode = 404; return r.end("x"); }
  const t = TYPE[path.extname(f)] || "application/octet-stream"; r.setHeader("content-type", t);
  if (!/html|java|css|json|svg/.test(t)) return r.end(fs.readFileSync(f));
  r.setHeader("content-encoding", "gzip"); r.end(gz[f] ??= zlib.gzipSync(fs.readFileSync(f)));
}).listen(poort, "127.0.0.1");

const lijst = (d, b = "") => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? lijst(path.join(d, e.name), b + "/" + e.name) : e.name.endsWith(".html") ? [(b + "/" + e.name).replace(/index\.html$/, "").replace(/\.html$/, "")] : []);
let pag = welk.startsWith("/") ? welk.split(",") : lijst(PUB).filter((p) => !/^\/(uit|beheer|embed|404)/.test(p) && (!p.startsWith("/historisch/") || /20(26|25-05)$/.test(p)));
if (welk === "kern") pag = pag.filter((p) => !/^\/kennisbank\/./.test(p) && !p.startsWith("/historisch/"));

// Draait in de pagina zelf.
const meet = () => {
  const uit = { breder: [], klein: [], letters: [], zoom: [], contrast: [], naam: [], overig: [] }, W = innerWidth;
  const wie = (e) => { const t = (e.innerText || e.value || e.getAttribute("aria-label") || "").trim().replace(/\s+/g, " ").slice(0, 28); return e.tagName.toLowerCase() + (e.id ? "#" + e.id : e.classList[0] ? "." + e.classList[0] : "") + (t ? ` "${t}"` : ""); };
  const ziet = (e) => { const s = getComputedStyle(e), r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && +s.opacity > 0.05 && !e.closest("[aria-hidden=true],[inert]") && (!e.checkVisibility || e.checkVisibility()); };
  const alle = [...document.body.querySelectorAll("*")].filter(ziet);
  const schuift = (e) => { for (let p = e.parentElement; p && p !== document.body; p = p.parentElement) if (/auto|scroll|hidden|clip/.test(getComputedStyle(p).overflowX)) return true; return false; };
  if (document.documentElement.scrollWidth > W) for (const e of alle) { const r = e.getBoundingClientRect(); if (r.right > W + 1 && !schuift(e) && getComputedStyle(e).position !== "fixed") uit.breder.push(`${wie(e)} ${Math.round(r.right - W)}px te breed`); }
  // Knoppen en links: 24px is de ondergrens van WCAG 2.2 (AA). Links midden in een zin tellen niet mee.
  for (const e of document.querySelectorAll("a[href],button,select,summary,input:not([type=hidden]),[role=button],[role=tab],[role=switch]")) {
    if (!ziet(e)) continue; let r = e.getBoundingClientRect();
    if (/^(checkbox|radio)$/.test(e.type) && e.labels?.[0]) { const l = e.labels[0].getBoundingClientRect(); if (l.height > r.height) r = l; }
    const s = getComputedStyle(e);
    if (e.tagName === "A" && s.display.startsWith("inline") && e.parentElement && (e.parentElement.innerText || "").trim().length > (e.innerText || "").trim().length + 12) continue;
    if (r.height < 24 || r.width < 24) uit.klein.push(`${wie(e)} ${Math.round(r.width)}x${Math.round(r.height)}`);
    else if (r.height < 36 && e.tagName !== "A") uit.overig.push(`krap: ${wie(e)} ${Math.round(r.width)}x${Math.round(r.height)}`);
  }
  for (const e of document.querySelectorAll("input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=range]),select,textarea")) if (ziet(e)) {
    if (parseFloat(getComputedStyle(e).fontSize) < 16) uit.zoom.push(`${wie(e)} ${getComputedStyle(e).fontSize}`);
    if (e.type === "number" && !e.inputMode) uit.overig.push(`geen inputmode: ${wie(e)}`);
  }
  // Letters en contrast, per element met eigen tekst.
  const kleur = (c) => { const m = c.match(/[\d.]+/g).map(Number); return /^color\(srgb/.test(c) ? [m[0] * 255, m[1] * 255, m[2] * 255, m[3] ?? 1] : [m[0], m[1], m[2], m[3] ?? 1]; };
  const lum = (c) => { const f = c.slice(0, 3).map((x) => { x /= 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * f[0] + 0.7152 * f[1] + 0.0722 * f[2]; };
  const over = (a, b) => [0, 1, 2].map((i) => a[i] * a[3] + b[i] * (1 - a[3])).concat(1);
  for (const e of alle) {
    if (![...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim().length > 1)) continue;
    const s = getComputedStyle(e), px = parseFloat(s.fontSize), svg = e.namespaceURI.includes("svg");
    const echt = svg ? px * (e.ownerSVGElement?.getScreenCTM()?.a || 1) : px;
    if (echt < 11) uit.letters.push(`${wie(e)} ${echt.toFixed(1)}px`);
    if (svg || e.closest("button[disabled],[aria-disabled=true]")) continue;
    const lagen = []; let foto = false;
    for (let p = e; p; p = p.parentElement) { const q = getComputedStyle(p); if (q.backgroundImage !== "none") { foto = true; break; } const c = kleur(q.backgroundColor); if (c[3] > 0) { lagen.push(c); if (c[3] === 1) break; } }
    if (foto) continue;
    let ag = [255, 255, 255, 1]; for (const l of lagen.reverse()) ag = over(l, ag);
    const a = lum(over(kleur(s.color), ag)), b = lum(ag), ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    const nodig = px >= 24 || (px >= 18.66 && +s.fontWeight >= 700) ? 3 : 4.5;
    if (ratio < nodig - 0.05) uit.contrast.push(`${wie(e)} ${ratio.toFixed(1)} (nodig ${nodig})`);
  }
  const heeftNaam = (e) => (e.innerText || "").trim() || e.getAttribute("aria-label") || e.getAttribute("title") || e.getAttribute("aria-labelledby") || e.querySelector("img[alt]:not([alt='']),svg title,svg[aria-label]") || e.value && e.tagName === "BUTTON";
  for (const e of document.querySelectorAll("a[href],button,[role=button]")) if (ziet(e) && !heeftNaam(e)) uit.naam.push(`zonder naam: ${e.outerHTML.slice(0, 70)}`);
  for (const e of document.querySelectorAll("input:not([type=hidden]),select,textarea")) if (ziet(e) && !e.labels?.length && !e.getAttribute("aria-label") && !e.getAttribute("aria-labelledby")) uit.naam.push(`veld zonder label: ${wie(e)}`);
  for (const e of document.querySelectorAll("img:not([alt])")) uit.naam.push(`afbeelding zonder alt: ${e.src.slice(-40)}`);
  const ids = {}; for (const e of document.querySelectorAll("[id]")) ids[e.id] = (ids[e.id] || 0) + 1;
  for (const [k, n] of Object.entries(ids)) if (n > 1) uit.overig.push(`id dubbel: ${k}`);
  const h = [...document.querySelectorAll("h1,h2,h3,h4")].filter(ziet).map((e) => +e.tagName[1]); if (h.filter((x) => x === 1).length !== 1) uit.overig.push(`${h.filter((x) => x === 1).length} h1-koppen`);
  uit.hoogte = Math.round(document.documentElement.scrollHeight / innerHeight * 10) / 10;
  return uit;
};

const ch = [process.env.CHROME || "", "/usr/bin/google-chrome", "C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(fs.existsSync);
if (!ch) { console.log("Chrome niet gevonden; zet CHROME op het pad."); process.exit(2); }
const c = spawn(ch, ["--headless=new", "--disable-gpu", "--no-first-run", "--lang=nl", `--remote-debugging-port=${dp}`, "--no-sandbox", "--hide-scrollbars", `--user-data-dir=${fs.mkdtempSync(path.join(os.tmpdir(), "mobiel-"))}`, "about:blank"], { stdio: "ignore" });
const w = (ms) => new Promise((r) => setTimeout(r, ms));
for (let i = 0, ok; i < 50 && !ok; i++) { await w(200); ok = await fetch(`http://127.0.0.1:${dp}/json/version`).catch(() => 0); }
const uit = {};
async function tab() {
  const t = await fetch(`http://127.0.0.1:${dp}/json/new?about:blank`, { method: "PUT" }).then((r) => r.json()), ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r)); let id = 0, laad, bytes = 0, n = 0; const wacht = {};
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id) wacht[m.id]?.(m.result); else if (m.method === "Page.loadEventFired") laad?.(); else if (m.method === "Network.loadingFinished") { bytes += m.params.encodedDataLength; n++; } };
  const s = (method, params = {}) => new Promise((r) => { wacht[++id] = r; setTimeout(r, 25000); ws.send(JSON.stringify({ id, method, params })); });
  await Promise.all([s("Page.enable"), s("Network.enable"), s("Network.setCacheDisabled", { cacheDisabled: true }), s("Network.setBlockedURLs", { urls: ["*cloudflareinsights*", "*googletagmanager*"] }), s("Emulation.setTimezoneOverride", { timezoneId: "Europe/Amsterdam" }),
    s("Emulation.setDeviceMetricsOverride", { width: breedte, height: 740, deviceScaleFactor: 2, mobile: true }), s("Emulation.setTouchEmulationEnabled", { enabled: true }),
    s("Page.addScriptToEvaluateOnNewDocument", { source: "try{delete Navigator.prototype.serviceWorker}catch(e){};window.__m={lcp:0,cls:0,lang:0};new PerformanceObserver(l=>{for(const e of l.getEntries()){__m.lcp=e.startTime;__m.el=(e.element?.id||e.element?.className||e.element?.tagName||'')+''}}).observe({type:'largest-contentful-paint',buffered:true});new PerformanceObserver(l=>{for(const e of l.getEntries())if(!e.hadRecentInput){__m.cls+=e.value;(__m.wie??=[]).push(e.value.toFixed(3)+' '+[...e.sources].sort((a,b)=>Math.abs(b.currentRect.top-b.previousRect.top)-Math.abs(a.currentRect.top-a.previousRect.top)).slice(0,3).map(s=>(s.node?.id||s.node?.className||s.node?.nodeName)+' '+Math.round(s.previousRect.top)+'/'+Math.round(s.previousRect.height)+'>'+Math.round(s.currentRect.top)+'/'+Math.round(s.currentRect.height)).join('+'))}}).observe({type:'layout-shift',buffered:true});new PerformanceObserver(l=>{for(const e of l.getEntries())__m.lang+=Math.max(0,e.duration-50)}).observe({type:'longtask',buffered:true})" })]);
  if ("snelheid" in opt) await Promise.all([s("Emulation.setCPUThrottlingRate", { rate: 4 }), s("Network.emulateNetworkConditions", { offline: false, latency: 150, downloadThroughput: 1.6e6 / 8, uploadThroughput: 750e3 / 8 })]);
  if ("donker" in opt) await s("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
  const js = async (f) => (await s("Runtime.evaluate", { returnByValue: true, awaitPromise: true, expression: f }))?.result?.value;
  while (pag.length) {
    const p = pag.shift(); bytes = n = 0; const l = new Promise((r) => (laad = r));
    await s("Page.navigate", { url: `http://127.0.0.1:${poort}${p || "/"}` }); await Promise.race([l, w(20000)]);
    await w("snelheid" in opt ? 2500 : /^\/(kennisbank|over|historisch)\/./.test(p) ? 400 : 1500);
    if ("snelheid" in opt) uit[p] = { ...(await js("({...__m,fcp:performance.getEntriesByName('first-contentful-paint')[0]?.startTime})")), kb: Math.round(bytes / 1024), n };
    else uit[p] = await js(`(${meet})()`);
    if (!uit[p]) { delete uit[p]; console.log(`${p || "/"}: geen antwoord van de pagina`); continue; }
    if (process.env.STAP) console.error(p || "/", JSON.stringify(uit[p]).slice(0, 200));
    if (opt.foto) { fs.mkdirSync(opt.foto, { recursive: true }); const f = await s("Page.captureScreenshot", { format: "png" }); fs.writeFileSync(path.join(opt.foto, (p.replace(/\//g, "_") || "_") + ".png"), Buffer.from(f.data, "base64")); }
  }
  ws.close();
}
await Promise.all(Array.from({ length: "snelheid" in opt ? 1 : 4 }, tab)); c.kill();
if (opt.json) fs.writeFileSync(opt.json, JSON.stringify(uit));
let mis = 0;
if ("snelheid" in opt) for (const [p, x] of Object.entries(uit)) console.log(`${(p || "/").padEnd(40)} eerste beeld ${(x.fcp / 1000).toFixed(1)}s, grootste ${(x.lcp / 1000).toFixed(1)}s (${x.el.slice(0, 24)}), verspringt ${x.cls.toFixed(3)}, vast ${Math.round(x.lang)}ms, ${x.kb} kB in ${x.n}${x.cls > 0.05 ? "\n      " + x.wie.slice(0, 5).join(" | ") : ""}`);
else for (const [p, x] of Object.entries(uit)) {
  const r = Object.entries({ breder: "schuift zijwaarts", klein: "te klein om te tikken", letters: "te kleine letters", zoom: "iPhone zoomt in", contrast: "te weinig contrast", naam: "schermlezer" }).filter(([k]) => x[k].length);
  if (r.length) { mis++; console.log(`${p || "/"}\n` + r.map(([k, t]) => `   ${t} (${x[k].length}): ${[...new Set(x[k])].slice(0, 4).join(" · ")}`).join("\n")); }
}
if (!("snelheid" in opt)) console.log(`${Object.keys(uit).length} pagina's op ${breedte} px bekeken, ${mis} met een punt.`);
process.exit(mis ? 1 : 0);
