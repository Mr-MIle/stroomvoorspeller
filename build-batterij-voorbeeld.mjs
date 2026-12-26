// Maakt public/data/batterij-besparing-voorbeeld.json: een nagebootst huis met zonnepanelen en een batterij van 9 kWh,
// op de echte kwartierprijzen van oktober 2026. Eenmalig: node build-batterij-voorbeeld.mjs
import fs from "node:fs"; import { createRequire } from "node:module"; import { codeer } from "./ontvangstpunt/worker.mjs";
const eis = createRequire(import.meta.url), huis = eis("./tests/nagebootst-huis.js"), M = eis("./public/batterij-besparing-model.js");
const lees = (f) => JSON.parse(fs.readFileSync(new URL("./public/data/" + f, import.meta.url))).prices, m = "2026-10";
const { standen } = huis({ prijzen: M.vulMetUurprijs(lees(`archief/${m}.json`), M.prijsTabel(lees(`archief15/${m}.json`))), zon: 1.5 });
const dagen = []; for (let i = 0; i < standen.length; i += 96) dagen.push(codeer(standen.slice(i, i + 96)));
fs.writeFileSync(new URL("./public/data/batterij-besparing-voorbeeld.json", import.meta.url), `{"laatst":null,"dagen":[${dagen.join(",")}]}\n`);
