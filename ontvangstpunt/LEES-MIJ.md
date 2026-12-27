# Ontvangstpunt voor meterstanden

Hoort bij `/batterij-besparing`. Een Cloudflare Worker met een D1-database. Hij bewaart tellerstanden per koppeling en geeft ze terug aan wie de geheime sleutel heeft. Vercel krijgt hier geen verzoeken van.

| Bestand | Wat |
|---|---|
| `worker.mjs` | Het ontvangstpunt zelf |
| `delen.mjs` | Het openbare overzicht voor `/batterijen-van-anderen`: alleen wie ja zei, vanaf 10 batterijen, een week vertraagd |
| `schema.sql` | De tabellen |
| `wrangler.toml` | Instellingen: opruimen elke nacht, rem op misbruik, geen logboek |
| `lokaal.mjs` | Ontvangstpunt en site op je eigen computer |
| `start-test.mjs` | Hetzelfde, plus een Home Assistant met een nagebootste meter en batterij |

Tests: `node --test tests/ontvangstpunt.test.js tests/delen.test.js tests/batterij-besparing.test.js tests/batterij-koppelen.test.js`

## Live

Draait sinds 26 december 2026 op https://batterij.ontvangstpunt.workers.dev, met de database in de EU. Een wijziging plaatsen: `npx wrangler deploy` in deze map. Is `schema.sql` veranderd, voer dan eerst stap 3 hieronder uit; bestaande tabellen blijven staan.

Hoeveel koppelingen en delers zijn er? Dat staat op `/beheer/statistieken`, in de tegel "Gekoppelde batterijen". Die leest `GET /v1/aantal`: openbaar, alleen aantallen.

Eenmalig op 26 december 2026: `npx wrangler d1 execute batterij --remote --command "ALTER TABLE sleutels ADD COLUMN via TEXT"`. Bij een nieuwe database staat die kolom al in `schema.sql`.

Voor de instelling van de batterij, eenmalig vóór `npx wrangler deploy`: `npx wrangler d1 execute batterij --remote --command "ALTER TABLE delen ADD COLUMN stand TEXT"`.

## Opnieuw opzetten

1. In deze map: `npx wrangler login` (opent de browser).
2. `npx wrangler d1 create batterij --jurisdiction eu`. De EU-instelling kan alleen bij het aanmaken. Zet het `database_id` in `wrangler.toml`.
3. `npx wrangler d1 execute batterij --remote --file schema.sql`
4. `npx wrangler deploy`. Dit geeft het adres `https://batterij.<naam>.workers.dev`.
5. Zet dat adres op 4 plekken: `ADRES` in `public/batterij-besparing.js` en `public/batterijen-van-anderen.js`, `connect-src` in `vercel.json` en `BATTERY_URL` in `const.py` van `stroomvoorspeller-ha`.
6. Eerst de site live, dan versie 0.4.0 van de integratie uitbrengen.

Alles uitzetten: `ADRES` leegmaken en de worker verwijderen in het dashboard van Cloudflare.
