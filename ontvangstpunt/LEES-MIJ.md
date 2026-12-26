# Ontvangstpunt voor meterstanden

Hoort bij `/batterij-besparing`. Een Cloudflare Worker met een D1-database. Hij bewaart tellerstanden per koppeling en geeft ze terug aan wie de geheime sleutel heeft. Vercel krijgt hier geen verzoeken van.

| Bestand | Wat |
|---|---|
| `worker.mjs` | Het ontvangstpunt zelf |
| `schema.sql` | De 2 tabellen |
| `wrangler.toml` | Instellingen: opruimen elke nacht, rem op misbruik, geen logboek |
| `lokaal.mjs` | Ontvangstpunt en site op je eigen computer |
| `start-test.mjs` | Hetzelfde, plus een Home Assistant met een nagebootste meter en batterij |

Tests: `node --test tests/ontvangstpunt.test.js tests/batterij-besparing.test.js tests/batterij-koppelen.test.js`

## Live

Draait sinds 26 december 2026 op https://batterij.ontvangstpunt.workers.dev, met de database in de EU. Een wijziging plaatsen: `npx wrangler deploy` in deze map.

## Opnieuw opzetten

1. In deze map: `npx wrangler login` (opent de browser).
2. `npx wrangler d1 create batterij --jurisdiction eu`. De EU-instelling kan alleen bij het aanmaken. Zet het `database_id` in `wrangler.toml`.
3. `npx wrangler d1 execute batterij --remote --file schema.sql`
4. `npx wrangler deploy`. Dit geeft het adres `https://batterij.<naam>.workers.dev`.
5. Zet dat adres op 3 plekken: `ADRES` in `public/batterij-besparing.js`, `connect-src` in `vercel.json` en `BATTERY_URL` in `const.py` van `stroomvoorspeller-ha`.
6. Eerst de site live, dan versie 0.4.0 van de integratie uitbrengen.

Alles uitzetten: `ADRES` leegmaken en de worker verwijderen in het dashboard van Cloudflare.
