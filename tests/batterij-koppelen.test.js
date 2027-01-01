// De koppelpagina: adres en CSP horen bij elkaar, en het Homey-script doet het in een nagebootste Homey.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs"), path = require("path"), vm = require("vm");
const { PUB, ROOT } = require("./hulp.js");
const lees = (f) => fs.readFileSync(path.join(PUB, f), "utf8"), html = lees("batterij-besparing.html"), js = lees("batterij-besparing.js");

test("adres van het ontvangstpunt staat ook in de CSP", () => {
  const adres = /var ADRES = "([^"]*)";/.exec(js)[1], csp = JSON.parse(fs.readFileSync(path.join(ROOT, "vercel.json"), "utf8")).headers[0].headers.find((h) => h.key === "Content-Security-Policy").value;
  assert.equal(/var ADRES = "([^"]*)";/.exec(lees("batterijen-van-anderen.js"))[1], adres);
  if (adres) { assert.match(adres, /^https:\/\/[a-z0-9.-]+$/); assert.ok(/connect-src([^;]*)/.exec(csp)[1].split(" ").includes(adres), adres + " ontbreekt in connect-src"); }
});
test("geen statistieken op de pagina met de geheime link", () => {
  assert.ok(!/insights|goatcounter|cloudflareinsights\.com|tel\.js/i.test(html.replace(/<!--[\s\S]*?-->/g, "")));
});
test("elk id dat het script gebruikt bestaat op de pagina", () => {
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  for (const m of js.matchAll(/\$\("([\w-]+)"\)/g)) assert.ok(ids.has(m[1]), m[1]);
});

test("een code uit een link wordt nooit vanzelf bewaard", () => {
  const kop = /<script>([\s\S]*?)<\/script>/.exec(html)[1], A = "sv1_" + "a".repeat(43), B = "sv1_" + "b".repeat(43);
  const open = (hash, staat) => {
    const w = { gezet: [], adres: null };
    const opslag = staat === "stuk" ? { getItem() { throw new Error("dicht"); } } : { getItem: () => staat, setItem: (k, v) => w.gezet.push(v) };
    vm.runInNewContext(kop, { window: w, location: { hash, pathname: "/batterij-besparing" }, localStorage: opslag, history: { replaceState: (a, b, c) => { w.adres = c; } } });
    return w;
  };
  for (const staat of [null, B, "stuk"]) {
    const w = open("#k=" + A, staat);
    assert.equal(w.svAndereLink, A); assert.deepEqual(w.gezet, []); assert.equal(w.adres, "/batterij-besparing");
  }
  assert.equal(open("#k=" + A, A).svAndereLink, undefined);   // je eigen link: gewoon door
  assert.equal(open("#resultaat", null).adres, null);
});

test("delen staat nergens vooraf aangevinkt", () => {
  const keus = html.match(/<input type="radio" name="delen"[^>]*>/g);
  assert.equal(keus.length, 2); for (const k of keus) assert.ok(!/checked/.test(k));
  assert.ok(!/id="akkoord"[^>]*checked/.test(html));
});

const sjabloon = /id="homeySjabloon">([\s\S]*?)<\/script>/.exec(html)[1].replace("__SLEUTEL__", "sv1_x").replace("__ADRES__", "https://o");
async function homey(apparaten, aanpassen = (s) => s, status = 200) {
  const uit = { log: [] };
  const ctx = vm.createContext({ log: (x) => uit.log.push(x), Homey: { devices: { getDevices: async () => apparaten } }, fetch: async (u, o) => { uit.u = u; uit.o = o; return { ok: status === 200, status }; } });
  await vm.runInContext(`(async()=>{${aanpassen(sjabloon)}})()`, ctx); return uit;
}
const app = (name, w) => ({ id: name, name, capabilities: Object.keys(w), capabilitiesObj: Object.fromEntries(Object.entries(w).map(([k, value]) => [k, { value }])) });
const P1 = app("P1", { "meter_power.imported": 100.5, "meter_power.exported": 20 }), BAT = app("Accu", { "meter_power.charged": 5, "meter_power.discharged": 4, measure_battery: 60 });

test("Homey: vindt meter en batterij en stuurt één regel", async () => {
  const r = await homey({ a: P1, b: BAT, c: app("Lamp", { onoff: true }), d: app("Stekker", { meter_power: 3 }) });
  assert.equal(r.u, "https://o/v1/standen"); assert.equal(r.o.headers.Authorization, "Bearer sv1_x");
  const { keur } = await import("../ontvangstpunt/worker.mjs"), nu = Math.floor(Date.now() / 1000);
  assert.deepEqual(keur(JSON.parse(r.o.body), nu)[0].slice(1), [100500, 20000, 5000, 4000, 60]);
});
test("Homey: dal en normaal opgeteld, duidelijke fouten bij twijfel", async () => {
  const twee = app("HW", { "meter_power.consumed.t1": 1, "meter_power.consumed.t2": 2, "meter_power.produced.t1": 3, "meter_power.produced.t2": 4 });
  assert.deepEqual(JSON.parse((await homey({ a: twee, b: BAT })).o.body).standen[0].slice(1), [3, 7, 5, 4, 60]);
  await assert.rejects(homey({ a: P1 }), /Geen batterij gevonden/);
  await assert.rejects(homey({ a: P1, b: BAT, c: { ...BAT, id: "2", name: "Accu 2" } }), /Meer dan één batterij.*Accu, Accu 2/);
  assert.match((await homey({ a: P1, b: BAT, c: { ...BAT, id: "2", name: "Accu 2" } }, (s) => s.replace("BATTERIJ = ''", "BATTERIJ = 'Accu 2'"))).log[0], /Accu 2/);
  await assert.rejects(homey({ a: P1, b: BAT }, undefined, 401), /koppelcode bestaat niet meer/);
});
