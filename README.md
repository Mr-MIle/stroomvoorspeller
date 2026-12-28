# stroomvoorspeller.nl

Onafhankelijke Nederlandse site met de day-ahead stroomprijzen van vandaag en
morgen, plus een eigen voorspelling voor de dagen daarna. Hobbyproject van één
persoon. De code staat hier open, zodat je kunt nagaan hoe de cijfers op de site
tot stand komen.

Wat er in deze repo zit:

- `scripts/`: ophalen van de prijzen (ENTSO-E), het voorspelmodel (`model_v5.py`,
  een mix van een lineair weermodel en LightGBM-beslisbomen), de backtests en het
  maken van pagina's en feeds.
- `public/`: de statische site, met de kennisbank.
- `public/data/`: de JSON-feeds voor de site, de widget en de Home
  Assistant-koppelingen (`ha.json`, `ha-v2.json`, `ha-kwartier.json`) en voor het stroomdisplay (`display-v1.json`).
- `public/blueprints/`: Home Assistant-blueprints.
- `api/`: een paar kleine serverless functies op Vercel (klikteller,
  pushmeldingen, gebruiksstatistiek).
- `.github/workflows/`: alle automatisering (prijzen elke 3 uur, voorspelling,
  sitemap, posts op X).

Uitleg over het model staat op https://stroomvoorspeller.nl/over/voorspelling,
de gemeten nauwkeurigheid op https://stroomvoorspeller.nl/over/performance.

## Hoe werkt het?

```
+---------------------+        +-----------------+        +-----------+
|  GitHub Actions     |  cron  |  fetch_prices.py|  JSON  |  /public  |
|  (elke 3 uur)       +------->+  (Python)        +------>+  data/    |
+---------------------+        +-----------------+        +-----+-----+
                                                                |
                                                                v
                                                      +---------+----------+
                                                      |  Vercel CDN        |
                                                      |  stroomvoorspeller |
                                                      +--------------------+
```

- Data komt van [ENTSO-E Transparency Platform](https://transparency.entsoe.eu).
- De website is volledig statisch (HTML + CSS + JS), gehost door Vercel.
- GitHub Actions draait elke 3 uur het update-script en commit nieuwe data terug.

## Lokaal draaien

```bash
# 1. Voorbeelddata genereren (zonder API-key)
python3 scripts/fetch_prices.py

# 2. Met echte ENTSO-E data
ENTSOE_TOKEN="xxx" python3 scripts/fetch_prices.py

# 3. Lokaal serveren
cd public && python3 -m http.server 8080
# open http://localhost:8080
```

## Vercel deploy

1. Importeer deze repo in Vercel.
2. Framework preset: **Other**.
3. Output directory: `public` (staat al in `vercel.json`).
4. Deploy. Klaar.

## GitHub secret instellen

Settings → Secrets and variables → Actions → New repository secret:

- Naam: `ENTSOE_TOKEN`
- Waarde: jouw ENTSO-E Web API security token

## Disclaimer

Geen financieel of energieadvies. Prijzen en voorspellingen kunnen afwijken.
Beslissingen over je energiecontract neem je zelf.

## Licentie

De code valt onder de MIT-licentie, met drie uitzonderingen: de rekentools
(batterij, dynamisch contract, salderen, bespaarplan), de teksten van de site en
het logo. Daarop blijven alle rechten voorbehouden. De precieze lijst staat in
[LICENSE](LICENSE).
